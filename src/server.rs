use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response as HttpResponse};
use axum::routing::{get, post};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use crate::engine::{CommitState, Engine, Outcome, now};
use crate::store::RunRecord;
use crate::{github, signature};

pub struct Secrets {
    pub github: Vec<u8>,
    pub relay: Option<Vec<u8>>,
}

#[derive(Clone)]
struct AppState {
    engine: Arc<Engine>,
    secrets: Arc<Secrets>,
}

/// A run forwarded by the relay.
#[derive(Debug, Serialize, Deserialize)]
pub struct RelayDelivery {
    pub delivery: String,
    pub run: RunRecord,
    #[serde(default)]
    pub delayed: bool,
    #[serde(default)]
    pub notice: Option<String>,
}

pub fn router(engine: Arc<Engine>, secrets: Arc<Secrets>) -> Router {
    Router::new()
        .route("/github", post(github_webhook))
        .route("/relay", post(relay_webhook))
        .with_state(AppState { engine, secrets })
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

async fn github_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let Some(sig) = header(&headers, "x-hub-signature-256") else {
        return StatusCode::UNAUTHORIZED;
    };
    if !signature::verify(&state.secrets.github, &body, sig) {
        return StatusCode::UNAUTHORIZED;
    }
    let delivery = header(&headers, "x-github-delivery")
        .unwrap_or_default()
        .to_string();
    match state.engine.store.first_delivery(&delivery, now()) {
        Ok(true) => {}
        Ok(false) => return StatusCode::ACCEPTED,
        Err(err) => {
            tracing::error!("recording the delivery failed: {err:#}");
            return StatusCode::INTERNAL_SERVER_ERROR;
        }
    }
    if header(&headers, "x-github-event") != Some("workflow_run") {
        return StatusCode::ACCEPTED;
    }
    match github::parse_workflow_run(&body) {
        Ok(run) => {
            if let Err(err) = state.engine.record_webhook_repo(&run.repo) {
                tracing::error!("recording the webhook owner failed: {err:#}");
                return StatusCode::INTERNAL_SERVER_ERROR;
            }
            let engine = Arc::clone(&state.engine);
            tokio::spawn(async move {
                if let Err(err) = engine.ingest(run).await {
                    tracing::error!("ingesting a run failed: {err:#}");
                }
            });
            StatusCode::ACCEPTED
        }
        Err(err) => {
            tracing::warn!("{err:#}");
            StatusCode::BAD_REQUEST
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PingAnswer {
    pub version: String,
}

async fn relay_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> HttpResponse {
    let Some(secret) = state.secrets.relay.as_deref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(sig) = header(&headers, "x-lookout-signature-256") else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !signature::verify(secret, &body, sig) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if header(&headers, "x-lookout-event") == Some("ping") {
        tracing::info!("answered a test delivery from the relay");
        return axum::Json(PingAnswer {
            version: env!("CARGO_PKG_VERSION").to_string(),
        })
        .into_response();
    }
    relay_run(state, &body).into_response()
}

fn relay_run(state: AppState, body: &[u8]) -> StatusCode {
    let Ok(delivery) = serde_json::from_slice::<RelayDelivery>(body) else {
        return StatusCode::BAD_REQUEST;
    };
    match state.engine.store.first_delivery(&delivery.delivery, now()) {
        Ok(true) => {}
        Ok(false) => return StatusCode::ACCEPTED,
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR,
    }
    if let Some(notice) = delivery.notice {
        let mut slot = state.engine.notice.lock().unwrap();
        if slot.is_none() {
            tracing::warn!("{notice}");
        }
        *slot = Some(notice);
    }
    if let Err(err) = state.engine.record_webhook_repo(&delivery.run.repo) {
        tracing::error!("recording the webhook owner failed: {err:#}");
        return StatusCode::INTERNAL_SERVER_ERROR;
    }
    tracing::info!(
        delivery = %delivery.delivery,
        repo = %delivery.run.repo,
        status = %delivery.run.status,
        delayed = delivery.delayed,
        "received a run from the relay"
    );
    let engine = Arc::clone(&state.engine);
    tokio::spawn(async move {
        if let Err(err) = engine.ingest(delivery.run).await {
            tracing::error!("ingesting a relayed run failed: {err:#}");
        }
    });
    StatusCode::ACCEPTED
}

/// Longest wait a single HTTP request may hold; clients repeat requests to wait longer.
pub const HTTP_WAIT_LIMIT: u64 = 60;

#[derive(Debug, Deserialize)]
struct WaitQuery {
    repo: String,
    sha: String,
    #[serde(default)]
    timeout: u64,
    since: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct StatusQuery {
    repo: Option<String>,
    sha: Option<String>,
}

/// `GET /api/wait` and `GET /api/status`, answering the same as the local socket.
pub fn api_router(engine: Arc<Engine>) -> Router {
    Router::new()
        .route("/api/wait", get(api_wait))
        .route("/api/status", get(api_status))
        .with_state(engine)
}

async fn api_wait(
    State(engine): State<Arc<Engine>>,
    Query(q): Query<WaitQuery>,
) -> axum::Json<Response> {
    let timeout = q.timeout.min(HTTP_WAIT_LIMIT);
    axum::Json(
        handle(
            &engine,
            Request::Wait {
                repo: q.repo,
                sha: q.sha,
                timeout,
                since: q.since,
            },
        )
        .await,
    )
}

async fn api_status(
    State(engine): State<Arc<Engine>>,
    Query(q): Query<StatusQuery>,
) -> axum::Json<Response> {
    axum::Json(
        handle(
            &engine,
            Request::Status {
                repo: q.repo,
                sha: q.sha,
            },
        )
        .await,
    )
}

/// A request sent by `gh lookout wait` and `gh lookout status` over the local socket.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
pub enum Request {
    Wait {
        repo: String,
        sha: String,
        timeout: u64,
        #[serde(default)]
        since: Option<u64>,
    },
    Status {
        repo: Option<String>,
        sha: Option<String>,
    },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Response {
    Commit(CommitState),
    Commits(Vec<CommitState>),
    Error(String),
}

pub async fn serve_socket(engine: Arc<Engine>, path: &Path) -> Result<()> {
    if path.exists() {
        std::fs::remove_file(path).with_context(|| format!("removing {}", path.display()))?;
    }
    let listener =
        UnixListener::bind(path).with_context(|| format!("binding {}", path.display()))?;
    loop {
        let (stream, _) = listener.accept().await?;
        let engine = Arc::clone(&engine);
        tokio::spawn(async move {
            if let Err(err) = answer(engine, stream).await {
                tracing::warn!("a socket client failed: {err:#}");
            }
        });
    }
}

async fn answer(engine: Arc<Engine>, stream: UnixStream) -> Result<()> {
    let (read, mut write) = stream.into_split();
    let mut reader = BufReader::new(read);
    let mut line = String::new();
    reader.read_line(&mut line).await?;
    let response = match serde_json::from_str::<Request>(&line) {
        Ok(request) => tokio::select! {
            response = handle(&engine, request) => response,
            _ = wait_eof(&mut reader) => return Ok(()),
        },
        Err(err) => Response::Error(format!("bad request: {err}")),
    };
    let mut text = serde_json::to_string(&response)?;
    text.push('\n');
    write.write_all(text.as_bytes()).await?;
    Ok(())
}

async fn wait_eof<R: tokio::io::AsyncRead + Unpin>(reader: &mut R) {
    use tokio::io::AsyncReadExt;
    let mut buf = [0u8; 16];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
    }
}

pub async fn handle(engine: &Arc<Engine>, request: Request) -> Response {
    match request {
        Request::Wait {
            repo,
            sha,
            timeout,
            since,
        } => match wait(engine, &repo, &sha, timeout, since).await {
            Ok(state) => Response::Commit(state),
            Err(err) => Response::Error(format!("{err:#}")),
        },
        Request::Status { repo, sha } => {
            let result = (|| -> Result<Vec<CommitState>> {
                let pairs = match (repo, sha) {
                    (Some(repo), Some(sha)) => vec![(repo, sha)],
                    (repo, _) => engine.store.recent_commits(repo.as_deref(), 20)?,
                };
                pairs
                    .into_iter()
                    .map(|(repo, sha)| engine.commit_state(&repo, &sha, 0, now()))
                    .collect()
            })();
            match result {
                Ok(states) => Response::Commits(states),
                Err(err) => Response::Error(format!("{err:#}")),
            }
        }
    }
}

async fn wait(
    engine: &Arc<Engine>,
    repo: &str,
    sha: &str,
    timeout: u64,
    since: Option<u64>,
) -> Result<CommitState> {
    anyhow::ensure!(sha.len() >= 7, "the commit must have at least 7 characters");
    let start = since.map_or_else(now, |since| since.min(now()));
    let deadline = now() + timeout;
    let mut checked_workflows = false;
    let mut refreshed_action_required = false;
    let mut poll_guard = None;
    loop {
        let notified = engine.changed.notified();
        let is_webhook = engine.is_webhook_repo(repo)?;
        let state = engine.commit_state(repo, sha, start, now())?;
        if state.outcome == Outcome::ActionRequired
            && !is_webhook
            && !refreshed_action_required
            && poll_guard.is_none()
        {
            refreshed_action_required = true;
            engine.refresh_external_once(repo, sha).await;
            continue;
        }
        if state.outcome != Outcome::Pending {
            return Ok(state);
        }
        if state.runs.is_empty() && !checked_workflows {
            checked_workflows = true;
            if engine.repo_has_no_ci(repo).await {
                return Ok(CommitState {
                    outcome: Outcome::NoCi,
                    ..state
                });
            }
        }
        if !is_webhook && poll_guard.is_none() {
            poll_guard = engine.ensure_polling(repo, sha);
        }
        if now() >= deadline {
            return Ok(CommitState {
                outcome: Outcome::Timeout,
                ..state
            });
        }
        let _ = tokio::time::timeout(Duration::from_secs(1), notified).await;
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::config::WaitConfig;
    use crate::engine::{WorkflowCheckFuture, WorkflowProbe};
    use crate::poll::{
        PollFuture, PollResponse, PollSchedule, Poller, ResolveShaFuture, RunFetcher,
    };
    use crate::store::Store;

    struct StaticProbe(Result<bool, &'static str>);

    impl WorkflowProbe for StaticProbe {
        fn has_active_workflows<'a>(&'a self, _repo: &'a str) -> WorkflowCheckFuture<'a> {
            let result = self.0.map_err(|msg| anyhow::anyhow!(msg));
            Box::pin(async move { result })
        }
    }

    struct ScriptedFetcher {
        calls: AtomicUsize,
        seen_etags: Mutex<Vec<Option<String>>>,
        seen_shas: Mutex<Vec<String>>,
        resolved_sha: Option<String>,
        responses: Mutex<VecDeque<Result<PollResponse, &'static str>>>,
    }

    impl ScriptedFetcher {
        fn new(responses: Vec<Result<PollResponse, &'static str>>) -> Arc<Self> {
            Arc::new(Self {
                calls: AtomicUsize::new(0),
                seen_etags: Mutex::new(Vec::new()),
                seen_shas: Mutex::new(Vec::new()),
                resolved_sha: None,
                responses: Mutex::new(responses.into()),
            })
        }

        fn with_resolved_sha(
            resolved_sha: &str,
            responses: Vec<Result<PollResponse, &'static str>>,
        ) -> Arc<Self> {
            Arc::new(Self {
                calls: AtomicUsize::new(0),
                seen_etags: Mutex::new(Vec::new()),
                seen_shas: Mutex::new(Vec::new()),
                resolved_sha: Some(resolved_sha.into()),
                responses: Mutex::new(responses.into()),
            })
        }

        fn call_count(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }
    }

    impl RunFetcher for ScriptedFetcher {
        fn resolve_sha<'a>(&'a self, _repo: &'a str, _sha: &'a str) -> ResolveShaFuture<'a> {
            let resolved = self.resolved_sha.clone();
            Box::pin(async move { Ok(resolved) })
        }

        fn fetch_runs<'a>(
            &'a self,
            _repo: &'a str,
            head_sha: &'a str,
            etag: Option<&'a str>,
        ) -> PollFuture<'a> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.seen_shas.lock().unwrap().push(head_sha.to_string());
            self.seen_etags
                .lock()
                .unwrap()
                .push(etag.map(str::to_string));
            let next = self
                .responses
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(Ok(PollResponse::NotModified));
            Box::pin(async move { next.map_err(|msg| anyhow::anyhow!(msg)) })
        }
    }

    fn ext_run(
        repo: &str,
        sha: &str,
        status: &str,
        conclusion: Option<&str>,
        updated_at: u64,
    ) -> RunRecord {
        RunRecord {
            repo: repo.into(),
            run_id: 42,
            run_attempt: 1,
            head_sha: sha.into(),
            head_branch: "main".into(),
            workflow: "CI".into(),
            event: "pull_request".into(),
            status: status.into(),
            conclusion: conclusion.map(Into::into),
            html_url: format!("https://github.com/{repo}/actions/runs/42"),
            updated_at,
        }
    }

    fn engine_with_probe(probe: StaticProbe) -> Arc<Engine> {
        Engine::with_workflow_probe(
            Store::in_memory().unwrap(),
            Vec::new(),
            WaitConfig {
                settle_seconds: 30,
                no_ci_seconds: 120,
            },
            Some(Arc::new(probe)),
        )
    }

    #[tokio::test]
    async fn wait_returns_no_ci_immediately_when_repo_has_no_active_workflows() {
        let engine = engine_with_probe(StaticProbe(Ok(false)));
        let state = wait(&engine, "conao3/idea", "41a20a58", 10, None)
            .await
            .unwrap();
        assert_eq!(state.outcome, Outcome::NoCi);
    }

    #[tokio::test]
    async fn wait_keeps_waiting_when_repo_has_active_workflows() {
        let engine = engine_with_probe(StaticProbe(Ok(true)));
        let state = wait(&engine, "conao3/gh-lookout", "a43adc3", 0, None)
            .await
            .unwrap();
        assert_eq!(state.outcome, Outcome::Timeout);
    }

    #[tokio::test]
    async fn wait_falls_back_when_workflow_probe_errors() {
        let engine = engine_with_probe(StaticProbe(Err("api down")));
        let state = wait(&engine, "conao3/idea", "41a20a58", 0, None)
            .await
            .unwrap();
        assert_eq!(state.outcome, Outcome::Timeout);
    }

    #[tokio::test]
    async fn wait_does_not_poll_webhook_owner_configured_or_recorded() {
        let fetcher = ScriptedFetcher::new(vec![]);
        let poller = Poller::new(
            Arc::clone(&fetcher) as Arc<dyn RunFetcher>,
            PollSchedule::new(Duration::from_millis(10), Duration::from_millis(40)),
        );
        let engine = Engine::with_options(
            Store::in_memory().unwrap(),
            Vec::new(),
            WaitConfig {
                settle_seconds: 0,
                no_ci_seconds: 120,
            },
            Some(Arc::new(StaticProbe(Ok(true)))),
            vec!["conao3".into()],
            Some(Arc::clone(&poller)),
        );
        engine.record_webhook_repo("sancode-org/repo").unwrap();

        let state = wait(
            &engine,
            "conao3/gh-lookout",
            "0123456789abcdef0123456789abcdef01234567",
            0,
            None,
        )
        .await
        .unwrap();
        assert_eq!(state.outcome, Outcome::Timeout);

        let state = wait(
            &engine,
            "sancode-org/another",
            "0123456789abcdef0123456789abcdef01234567",
            0,
            None,
        )
        .await
        .unwrap();
        assert_eq!(state.outcome, Outcome::Timeout);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(fetcher.call_count(), 0);
        assert_eq!(poller.active_count(), 0);
    }

    #[tokio::test]
    async fn wait_polls_external_repo_with_etag_304_until_completion() {
        let repo = "clojure-lsp/clojure-lsp";
        let sha = "2ecf241d0fdca9adb31923d02902da636c560f1d";
        let fetcher = ScriptedFetcher::new(vec![
            Ok(PollResponse::Runs {
                runs: vec![ext_run(repo, sha, "in_progress", None, 10)],
                etag: Some("W/\"e1\"".into()),
            }),
            Ok(PollResponse::NotModified),
            Ok(PollResponse::Runs {
                runs: vec![ext_run(repo, sha, "completed", Some("success"), 20)],
                etag: Some("W/\"e2\"".into()),
            }),
        ]);
        let poller = Poller::new(
            Arc::clone(&fetcher) as Arc<dyn RunFetcher>,
            PollSchedule::new(Duration::from_millis(20), Duration::from_millis(40)),
        );
        let engine = Engine::with_options(
            Store::in_memory().unwrap(),
            Vec::new(),
            WaitConfig {
                settle_seconds: 0,
                no_ci_seconds: 120,
            },
            Some(Arc::new(StaticProbe(Ok(true)))),
            vec!["conao3".into()],
            Some(Arc::clone(&poller)),
        );

        let state = wait(&engine, repo, sha, 5, None).await.unwrap();
        assert_eq!(state.outcome, Outcome::Succeeded);
        assert_eq!(state.runs.len(), 1);
        assert_eq!(poller.active_count(), 0);
        assert_eq!(fetcher.call_count(), 3);
        assert_eq!(
            *fetcher.seen_etags.lock().unwrap(),
            vec![None, Some("W/\"e1\"".into()), Some("W/\"e1\"".into())]
        );
    }

    #[tokio::test]
    async fn wait_singleflight_aggregates_concurrent_waiters_and_stops_on_disconnect() {
        let repo = "clojure-lsp/clojure-lsp";
        let sha = "2ecf241d0fdca9adb31923d02902da636c560f1d";
        let fetcher = ScriptedFetcher::new(vec![Ok(PollResponse::Runs {
            runs: vec![ext_run(repo, sha, "in_progress", None, 10)],
            etag: Some("W/\"e1\"".into()),
        })]);
        let poller = Poller::new(
            Arc::clone(&fetcher) as Arc<dyn RunFetcher>,
            PollSchedule::new(Duration::from_millis(30), Duration::from_millis(30)),
        );
        let engine = Engine::with_options(
            Store::in_memory().unwrap(),
            Vec::new(),
            WaitConfig {
                settle_seconds: 0,
                no_ci_seconds: 120,
            },
            Some(Arc::new(StaticProbe(Ok(true)))),
            vec![],
            Some(Arc::clone(&poller)),
        );

        let e1 = Arc::clone(&engine);
        let e2 = Arc::clone(&engine);
        let e3 = Arc::clone(&engine);
        let h1 = tokio::spawn(async move { wait(&e1, repo, sha, 30, None).await });
        let h2 = tokio::spawn(async move { wait(&e2, repo, sha, 30, None).await });
        let h3 = tokio::spawn(async move { wait(&e3, repo, sha, 30, None).await });

        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(poller.active_count(), 1);
        let calls_with_three = fetcher.call_count();
        assert!(
            calls_with_three <= 3,
            "expected singleflight polling, saw {calls_with_three} calls"
        );

        h1.abort();
        h2.abort();
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(poller.active_count(), 1);

        h3.abort();
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(poller.active_count(), 0);

        let count_after_stop = fetcher.call_count();
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(fetcher.call_count(), count_after_stop);
    }

    #[tokio::test]
    async fn wait_returns_action_required_immediately_and_refreshes_after_approval() {
        let repo = "clojure-lsp/clojure-lsp";
        let sha = "2ecf241d0fdca9adb31923d02902da636c560f1d";
        let fetcher = ScriptedFetcher::new(vec![
            Ok(PollResponse::Runs {
                runs: vec![ext_run(repo, sha, "action_required", None, 10)],
                etag: Some("W/\"blocked\"".into()),
            }),
            Ok(PollResponse::NotModified),
            Ok(PollResponse::Runs {
                runs: vec![ext_run(repo, sha, "completed", Some("success"), 20)],
                etag: Some("W/\"done\"".into()),
            }),
        ]);
        let poller = Poller::new(
            Arc::clone(&fetcher) as Arc<dyn RunFetcher>,
            PollSchedule::new(Duration::from_millis(20), Duration::from_millis(40)),
        );
        let engine = Engine::with_options(
            Store::in_memory().unwrap(),
            Vec::new(),
            WaitConfig {
                settle_seconds: 0,
                no_ci_seconds: 120,
            },
            Some(Arc::new(StaticProbe(Ok(true)))),
            vec![],
            Some(Arc::clone(&poller)),
        );

        let first = wait(&engine, repo, sha, 5, None).await.unwrap();
        assert_eq!(first.outcome, Outcome::ActionRequired);
        assert_eq!(poller.active_count(), 0);

        // Second wait while still unapproved does one conditional refresh (304) and returns immediately.
        let second = wait(&engine, repo, sha, 5, None).await.unwrap();
        assert_eq!(second.outcome, Outcome::ActionRequired);
        assert_eq!(poller.active_count(), 0);

        // Third wait after maintainer approval sees the completed run and succeeds.
        let third = wait(&engine, repo, sha, 5, None).await.unwrap();
        assert_eq!(third.outcome, Outcome::Succeeded);
        assert_eq!(poller.active_count(), 0);
        assert_eq!(
            *fetcher.seen_etags.lock().unwrap(),
            vec![
                None,
                Some("W/\"blocked\"".into()),
                Some("W/\"blocked\"".into())
            ]
        );
    }

    #[tokio::test]
    async fn wait_resolves_short_sha_when_polling_external_repo() {
        let repo = "clojure-lsp/clojure-lsp";
        let full_sha = "2ecf241d0fdca9adb31923d02902da636c560f1d";
        let fetcher = ScriptedFetcher::with_resolved_sha(
            full_sha,
            vec![Ok(PollResponse::Runs {
                runs: vec![ext_run(repo, full_sha, "completed", Some("success"), 20)],
                etag: Some("W/\"ok\"".into()),
            })],
        );
        let poller = Poller::new(
            Arc::clone(&fetcher) as Arc<dyn RunFetcher>,
            PollSchedule::new(Duration::from_millis(20), Duration::from_millis(40)),
        );
        let engine = Engine::with_options(
            Store::in_memory().unwrap(),
            Vec::new(),
            WaitConfig {
                settle_seconds: 0,
                no_ci_seconds: 120,
            },
            Some(Arc::new(StaticProbe(Ok(true)))),
            vec![],
            Some(Arc::clone(&poller)),
        );

        let state = wait(&engine, repo, "2ecf241", 5, None).await.unwrap();
        assert_eq!(state.outcome, Outcome::Succeeded);
        assert_eq!(
            *fetcher.seen_shas.lock().unwrap(),
            vec![full_sha.to_string()]
        );
    }

    #[tokio::test]
    async fn wait_external_repo_with_no_active_workflows_returns_no_ci_without_polling() {
        let fetcher = ScriptedFetcher::new(vec![]);
        let poller = Poller::new(
            Arc::clone(&fetcher) as Arc<dyn RunFetcher>,
            PollSchedule::new(Duration::from_millis(20), Duration::from_millis(40)),
        );
        let engine = Engine::with_options(
            Store::in_memory().unwrap(),
            Vec::new(),
            WaitConfig {
                settle_seconds: 0,
                no_ci_seconds: 120,
            },
            Some(Arc::new(StaticProbe(Ok(false)))),
            vec![],
            Some(Arc::clone(&poller)),
        );

        let state = wait(&engine, "other/no-ci", "2ecf241", 5, None)
            .await
            .unwrap();
        assert_eq!(state.outcome, Outcome::NoCi);
        assert_eq!(fetcher.call_count(), 0);
        assert_eq!(poller.active_count(), 0);
    }
}
