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
    let mut line = String::new();
    BufReader::new(read).read_line(&mut line).await?;
    let response = match serde_json::from_str::<Request>(&line) {
        Ok(request) => handle(&engine, request).await,
        Err(err) => Response::Error(format!("bad request: {err}")),
    };
    let mut text = serde_json::to_string(&response)?;
    text.push('\n');
    write.write_all(text.as_bytes()).await?;
    Ok(())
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
    loop {
        let notified = engine.changed.notified();
        let state = engine.commit_state(repo, sha, start, now())?;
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
    use super::*;
    use crate::config::WaitConfig;
    use crate::engine::{WorkflowCheckFuture, WorkflowProbe};
    use crate::store::Store;

    struct StaticProbe(Result<bool, &'static str>);

    impl WorkflowProbe for StaticProbe {
        fn has_active_workflows<'a>(&'a self, _repo: &'a str) -> WorkflowCheckFuture<'a> {
            let result = self.0.map_err(|msg| anyhow::anyhow!(msg));
            Box::pin(async move { result })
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
}
