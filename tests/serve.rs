use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::Query;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use gh_lookout::signature;

const SECRET: &str = "test-secret";
const REPO: &str = "conao3/example";
const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

struct Daemon {
    child: Child,
    dir: PathBuf,
    port: u16,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn write_config(dir: &Path, port: u16, api_url: &str) {
    write_config_with(dir, port, api_url, "");
}

fn write_config_with(dir: &Path, port: u16, api_url: &str, server_extra: &str) {
    std::fs::write(dir.join("secret"), SECRET).unwrap();
    let config = format!(
        r#"
[server]
listen = "127.0.0.1:{port}"
socket = "{dir}/lookout.sock"
database = "{dir}/state.sqlite3"
{server_extra}

[github]
webhook_secret_file = "{dir}/secret"
api_url = "{api_url}"
token_command = ["echo", "test-token"]

[wait]
settle_seconds = 1
no_ci_seconds = 3

[[hook]]
when = {{ event = "run_completed" }}
run = ["sh", "-c", "echo run $LOOKOUT_WORKFLOW {{conclusion}} >> {dir}/hooks.log"]

[[hook]]
when = {{ event = "commit_completed", repo = "conao3/*" }}
run = ["sh", "-c", "echo commit {{repo}} {{sha_short}} {{conclusion}} >> {dir}/hooks.log"]
"#,
        dir = dir.display()
    );
    std::fs::write(dir.join("config.toml"), config).unwrap();
}

fn start(dir: &Path, port: u16) -> Daemon {
    let child = Command::new(env!("CARGO_BIN_EXE_gh-lookout"))
        .args([
            "--config",
            &dir.join("config.toml").to_string_lossy(),
            "serve",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !(dir.join("lookout.sock").exists()
        && std::net::TcpStream::connect(("127.0.0.1", port)).is_ok())
    {
        assert!(Instant::now() < deadline, "the daemon did not start");
        std::thread::sleep(Duration::from_millis(50));
    }
    Daemon {
        child,
        dir: dir.to_path_buf(),
        port,
    }
}

fn payload(status: &str, conclusion: Option<&str>, workflow: &str, id: u64) -> String {
    serde_json::json!({
        "action": status,
        "workflow_run": {
            "id": id, "run_attempt": 1, "name": workflow, "head_branch": "master", "head_sha": SHA,
            "event": "push", "status": status, "conclusion": conclusion,
            "html_url": format!("https://github.com/{REPO}/actions/runs/{id}"),
            "updated_at": "2026-11-27T20:24:54Z"
        },
        "repository": { "full_name": REPO },
        "installation": { "id": 1 }
    })
    .to_string()
}

async fn deliver(daemon: &Daemon, delivery: &str, body: &str, secret: &str) -> u16 {
    reqwest::Client::new()
        .post(format!("http://127.0.0.1:{}/github", daemon.port))
        .header("X-GitHub-Event", "workflow_run")
        .header("X-GitHub-Delivery", delivery)
        .header(
            "X-Hub-Signature-256",
            signature::sign(secret.as_bytes(), body.as_bytes()),
        )
        .body(body.to_string())
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

fn cli(daemon: &Daemon, args: &[&str]) -> (i32, String) {
    let output = Command::new(env!("CARGO_BIN_EXE_gh-lookout"))
        .args([
            "--config",
            &daemon.dir.join("config.toml").to_string_lossy(),
        ])
        .args(args)
        .output()
        .unwrap();
    (
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stdout).into_owned(),
    )
}

fn hook_log(dir: &Path) -> Vec<String> {
    std::fs::read_to_string(dir.join("hooks.log"))
        .unwrap_or_default()
        .lines()
        .map(String::from)
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn webhooks_wake_a_waiter_and_run_hooks_once() {
    let dir = tempfile::tempdir().unwrap();
    let port = free_port();
    write_config(dir.path(), port, "http://127.0.0.1:9");
    let daemon = start(dir.path(), port);

    assert_eq!(
        deliver(
            &daemon,
            "bad",
            &payload("requested", None, "CI", 1),
            "wrong"
        )
        .await,
        401
    );
    assert_eq!(
        deliver(&daemon, "d1", &payload("requested", None, "CI", 1), SECRET).await,
        202
    );
    assert_eq!(
        deliver(
            &daemon,
            "d2",
            &payload("in_progress", None, "Lint", 2),
            SECRET
        )
        .await,
        202
    );

    let waiter_dir = daemon.dir.clone();
    let waiter = std::thread::spawn(move || {
        let output = Command::new(env!("CARGO_BIN_EXE_gh-lookout"))
            .args([
                "--config",
                &waiter_dir.join("config.toml").to_string_lossy(),
            ])
            .args(["wait", REPO, &SHA[..7], "--timeout", "20"])
            .output()
            .unwrap();
        (
            output.status.code(),
            String::from_utf8_lossy(&output.stdout).into_owned(),
        )
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        deliver(
            &daemon,
            "d3",
            &payload("completed", Some("success"), "CI", 1),
            SECRET
        )
        .await,
        202
    );
    assert_eq!(
        deliver(
            &daemon,
            "d3",
            &payload("completed", Some("success"), "CI", 1),
            SECRET
        )
        .await,
        202
    );
    assert_eq!(
        deliver(
            &daemon,
            "d4",
            &payload("completed", Some("failure"), "Lint", 2),
            SECRET
        )
        .await,
        202
    );

    let (code, out) = waiter.join().unwrap();
    assert_eq!(code, Some(1), "{out}");
    assert!(out.contains("failure"), "{out}");

    tokio::time::sleep(Duration::from_millis(2500)).await;
    let mut log = hook_log(dir.path());
    log.sort();
    assert_eq!(
        log,
        vec![
            "commit conao3/example 0123456 failure".to_string(),
            "run CI success".to_string(),
            "run Lint failure".to_string(),
        ]
    );

    let (code, out) = cli(&daemon, &["wait", REPO, "fedcba9", "--timeout", "10"]);
    assert_eq!(code, 3, "{out}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_catches_up_on_runs_finished_while_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let port = free_port();
    let api = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_url = format!("http://{}", api.local_addr().unwrap());
    let app = Router::new()
        .route(
            "/user/repos",
            get(|| async {
                axum::Json(serde_json::json!([
                    { "full_name": REPO, "pushed_at": "2100-01-01T00:00:00Z" },
                    { "full_name": "conao3/old", "pushed_at": "2000-01-01T00:00:00Z" }
                ]))
            }),
        )
        .route(
            "/repos/conao3/example/actions/runs",
            get(|| async {
                axum::Json(serde_json::json!({ "workflow_runs": [
                    { "id": 7, "run_attempt": 1, "name": "CI", "head_branch": "master", "head_sha": SHA,
                      "event": "push", "status": "completed", "conclusion": "success",
                      "html_url": "https://github.com/conao3/example/actions/runs/7",
                      "updated_at": "2100-01-01T00:00:00Z" },
                    { "id": 6, "run_attempt": 1, "name": "CI", "head_branch": "master", "head_sha": "ffff",
                      "event": "push", "status": "completed", "conclusion": "success",
                      "html_url": "https://github.com/conao3/example/actions/runs/6",
                      "updated_at": "2000-01-01T00:00:00Z" }
                ]}))
            }),
        );
    tokio::spawn(async move { axum::serve(api, app).await });
    write_config(dir.path(), port, &api_url);

    let daemon = start(dir.path(), port);
    assert_eq!(
        deliver(
            &daemon,
            "d1",
            &payload("requested", None, "Other", 1),
            SECRET
        )
        .await,
        202
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(daemon);

    let daemon = start(dir.path(), port);
    let (code, out) = cli(&daemon, &["wait", REPO, SHA, "--timeout", "3"]);
    assert_eq!(
        code, 2,
        "the earlier requested run keeps the commit pending: {out}"
    );
    assert!(out.contains("actions/runs/7"), "{out}");
    assert!(!out.contains("actions/runs/6"), "{out}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_client_on_another_host_waits_over_http() {
    let dir = tempfile::tempdir().unwrap();
    let port = free_port();
    let api_port = free_port();
    write_config_with(
        dir.path(),
        port,
        "http://127.0.0.1:9",
        &format!("api_listen = \"127.0.0.1:{api_port}\""),
    );
    let daemon = start(dir.path(), port);
    let deadline = Instant::now() + Duration::from_secs(10);
    while std::net::TcpStream::connect(("127.0.0.1", api_port)).is_err() {
        assert!(Instant::now() < deadline, "the HTTP API did not start");
        std::thread::sleep(Duration::from_millis(50));
    }
    let client = dir.path().join("client.toml");
    std::fs::write(
        &client,
        format!("[client]\nurl = \"http://127.0.0.1:{api_port}/\"\n"),
    )
    .unwrap();

    assert_eq!(
        deliver(
            &daemon,
            "h1",
            &payload("completed", Some("success"), "CI", 1),
            SECRET
        )
        .await,
        202
    );
    let output = Command::new(env!("CARGO_BIN_EXE_gh-lookout"))
        .args(["--config", &client.to_string_lossy()])
        .args(["wait", REPO, SHA, "--timeout", "20"])
        .output()
        .unwrap();
    let out = String::from_utf8_lossy(&output.stdout);
    assert_eq!(output.status.code(), Some(0), "{out}");
    assert!(out.contains("success"), "{out}");

    let output = Command::new(env!("CARGO_BIN_EXE_gh-lookout"))
        .args(["--config", &client.to_string_lossy(), "status"])
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&output.stdout).contains(REPO));

    let started = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        - 10;
    let body = reqwest::get(format!(
        "http://127.0.0.1:{api_port}/api/wait?repo={REPO}&sha=fedcba9&timeout=1&since={started}"
    ))
    .await
    .unwrap()
    .text()
    .await
    .unwrap();
    assert!(body.contains("no_ci"), "{body}");
}

#[tokio::test(flavor = "multi_thread")]
async fn relayed_runs_are_taken_in_with_the_relay_secret() {
    let dir = tempfile::tempdir().unwrap();
    let port = free_port();
    std::fs::write(dir.path().join("relay-secret"), "relay-secret").unwrap();
    write_config_with(dir.path(), port, "http://127.0.0.1:9", "");
    let config = std::fs::read_to_string(dir.path().join("config.toml")).unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        format!(
            "{config}\n[relay]\nsecret_file = \"{}\"\n",
            dir.path().join("relay-secret").display()
        ),
    )
    .unwrap();
    let daemon = start(dir.path(), port);
    let body = serde_json::json!({
        "delivery": "r1",
        "run": {
            "repo": REPO, "run_id": 5, "run_attempt": 1, "head_sha": SHA, "head_branch": "master",
            "workflow": "CI", "event": "push", "status": "completed", "conclusion": "success",
            "html_url": "https://github.com/conao3/example/actions/runs/5", "updated_at": 1795811094
        },
        "delayed": true,
        "notice": "gh-lookout relay: notifications are delayed"
    })
    .to_string();
    let post = |signature: String| {
        let body = body.clone();
        async move {
            reqwest::Client::new()
                .post(format!("http://127.0.0.1:{port}/relay"))
                .header("X-Lookout-Signature-256", signature)
                .body(body)
                .send()
                .await
                .unwrap()
                .status()
                .as_u16()
        }
    };
    assert_eq!(post(signature::sign(b"wrong", body.as_bytes())).await, 401);
    assert_eq!(
        post(signature::sign(b"relay-secret", body.as_bytes())).await,
        202
    );
    let (code, out) = cli(&daemon, &["wait", REPO, SHA, "--timeout", "10"]);
    assert_eq!(code, 0, "{out}");
    assert!(out.contains("notifications are delayed"), "{out}");

    let ping = r#"{"delivery":"ping-1"}"#;
    let answer = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{port}/relay"))
        .header("X-Lookout-Event", "ping")
        .header(
            "X-Lookout-Signature-256",
            signature::sign(b"relay-secret", ping.as_bytes()),
        )
        .body(ping)
        .send()
        .await
        .unwrap();
    assert_eq!(answer.status().as_u16(), 200);
    let answer: serde_json::Value = answer.json().await.unwrap();
    assert_eq!(answer["version"], env!("CARGO_PKG_VERSION"));
    let unsigned = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{port}/relay"))
        .header("X-Lookout-Event", "ping")
        .header(
            "X-Lookout-Signature-256",
            signature::sign(b"wrong", ping.as_bytes()),
        )
        .body(ping)
        .send()
        .await
        .unwrap();
    assert_eq!(unsigned.status().as_u16(), 401);
}

#[derive(serde::Deserialize)]
struct RunsQuery {
    head_sha: Option<String>,
}

#[tokio::test(flavor = "multi_thread")]
async fn external_repo_polls_with_etag_304_over_socket_and_http_api() {
    const EXT_REPO: &str = "clojure-lsp/clojure-lsp";
    const EXT_SHA: &str = "2ecf241d0fdca9adb31923d02902da636c560f1d";

    let dir = tempfile::tempdir().unwrap();
    let port = free_port();
    let api_port = free_port();

    let ext_polls = Arc::new(AtomicUsize::new(0));
    let not_modified = Arc::new(AtomicUsize::new(0));
    let webhook_repo_polls = Arc::new(AtomicUsize::new(0));

    let ext_polls_h = Arc::clone(&ext_polls);
    let not_modified_h = Arc::clone(&not_modified);
    let webhook_repo_polls_h = Arc::clone(&webhook_repo_polls);

    let fake_api = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_url = format!("http://{}", fake_api.local_addr().unwrap());
    let app = Router::new()
        .route(
            "/repos/clojure-lsp/clojure-lsp/actions/workflows",
            get(|| async {
                axum::Json(serde_json::json!({
                    "workflows": [{ "path": ".github/workflows/ci.yml", "state": "active" }]
                }))
            }),
        )
        .route(
            "/repos/clojure-lsp/clojure-lsp/commits/{sha}",
            get(|| async { EXT_SHA }),
        )
        .route(
            "/repos/clojure-lsp/clojure-lsp/actions/runs",
            get(move |headers: HeaderMap, Query(q): Query<RunsQuery>| {
                let ext_polls = Arc::clone(&ext_polls_h);
                let not_modified = Arc::clone(&not_modified_h);
                async move {
                    assert_eq!(q.head_sha.as_deref(), Some(EXT_SHA));
                    let call = ext_polls.fetch_add(1, Ordering::SeqCst) + 1;
                    let inm = headers
                        .get("if-none-match")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_string);
                    if call == 1 {
                        let mut resp = axum::Json(serde_json::json!({
                            "workflow_runs": [{
                                "id": 9001, "run_attempt": 1, "name": "CI", "head_branch": "main",
                                "head_sha": EXT_SHA, "event": "pull_request",
                                "status": "in_progress", "conclusion": null,
                                "html_url": format!("https://github.com/{EXT_REPO}/actions/runs/9001"),
                                "updated_at": "2026-12-05T10:00:00Z"
                            }]
                        }))
                        .into_response();
                        resp.headers_mut()
                            .insert("etag", "W/\"ext-v1\"".parse().unwrap());
                        return resp;
                    }
                    assert_eq!(inm.as_deref(), Some("W/\"ext-v1\""));
                    if call == 2 {
                        not_modified.fetch_add(1, Ordering::SeqCst);
                        return StatusCode::NOT_MODIFIED.into_response();
                    }
                    let mut resp = axum::Json(serde_json::json!({
                        "workflow_runs": [{
                            "id": 9001, "run_attempt": 1, "name": "CI", "head_branch": "main",
                            "head_sha": EXT_SHA, "event": "pull_request",
                            "status": "completed", "conclusion": "success",
                            "html_url": format!("https://github.com/{EXT_REPO}/actions/runs/9001"),
                            "updated_at": "2026-12-05T10:01:00Z"
                        }]
                    }))
                    .into_response();
                    resp.headers_mut()
                        .insert("etag", "W/\"ext-v2\"".parse().unwrap());
                    resp
                }
            }),
        )
        .route(
            "/repos/conao3/example/actions/runs",
            get(move || {
                let counter = Arc::clone(&webhook_repo_polls_h);
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                    axum::Json(serde_json::json!({ "workflow_runs": [] }))
                }
            }),
        );
    tokio::spawn(async move { axum::serve(fake_api, app).await });

    write_config_with(
        dir.path(),
        port,
        &api_url,
        &format!("api_listen = \"127.0.0.1:{api_port}\""),
    );
    let config = std::fs::read_to_string(dir.path().join("config.toml")).unwrap();
    let config = config.replace(
        "token_command = [\"echo\", \"test-token\"]",
        "token_command = [\"echo\", \"test-token\"]\nwebhook_owners = [\"conao3\"]",
    );
    std::fs::write(
        dir.path().join("config.toml"),
        format!("{config}\n[poll]\ninitial_interval_seconds = 1\nmax_interval_seconds = 2\n"),
    )
    .unwrap();

    let daemon = start(dir.path(), port);
    let deadline = Instant::now() + Duration::from_secs(10);
    while std::net::TcpStream::connect(("127.0.0.1", api_port)).is_err() {
        assert!(Instant::now() < deadline, "the HTTP API did not start");
        std::thread::sleep(Duration::from_millis(50));
    }

    let client_cfg = dir.path().join("client.toml");
    std::fs::write(
        &client_cfg,
        format!("[client]\nurl = \"http://127.0.0.1:{api_port}\"\n"),
    )
    .unwrap();

    // Two concurrent waiters (Unix socket + HTTP API) share one singleflight poller.
    let socket_cfg = daemon.dir.join("config.toml");
    let http_cfg = client_cfg.clone();
    let t_socket = std::thread::spawn(move || {
        let out = Command::new(env!("CARGO_BIN_EXE_gh-lookout"))
            .args(["--config", &socket_cfg.to_string_lossy()])
            .args(["wait", EXT_REPO, &EXT_SHA[..7], "--timeout", "15"])
            .output()
            .unwrap();
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).into_owned(),
        )
    });
    let t_http = std::thread::spawn(move || {
        let out = Command::new(env!("CARGO_BIN_EXE_gh-lookout"))
            .args(["--config", &http_cfg.to_string_lossy()])
            .args(["wait", EXT_REPO, &EXT_SHA[..7], "--timeout", "15"])
            .output()
            .unwrap();
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).into_owned(),
        )
    });

    let (code_s, out_s) = t_socket.join().unwrap();
    let (code_h, out_h) = t_http.join().unwrap();
    assert_eq!(code_s, 0, "{out_s}");
    assert_eq!(code_h, 0, "{out_h}");
    assert!(out_s.contains("success"), "{out_s}");
    assert!(out_h.contains("success"), "{out_h}");
    assert!(
        not_modified.load(Ordering::SeqCst) >= 1,
        "expected ETag 304 Not Modified"
    );
    let total_ext_polls = ext_polls.load(Ordering::SeqCst);
    assert!(
        total_ext_polls <= 4,
        "expected singleflight to keep polls bounded, saw {total_ext_polls}"
    );

    // Webhook-managed owner must never trigger fallback polling on /actions/runs.
    assert_eq!(
        deliver(
            &daemon,
            "w1",
            &payload("completed", Some("success"), "CI", 11),
            SECRET
        )
        .await,
        202
    );
    let (code_w, out_w) = cli(&daemon, &["wait", REPO, SHA, "--timeout", "10"]);
    assert_eq!(code_w, 0, "{out_w}");
    assert_eq!(webhook_repo_polls.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn external_repo_action_required_exits_5_and_socket_disconnect_stops_polling() {
    const EXT_REPO: &str = "clojure-lsp/clojure-lsp";
    const BLOCKED_SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const RUNNING_SHA: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    let dir = tempfile::tempdir().unwrap();
    let port = free_port();
    let running_polls = Arc::new(AtomicUsize::new(0));
    let running_polls_h = Arc::clone(&running_polls);

    let fake_api = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_url = format!("http://{}", fake_api.local_addr().unwrap());
    let app = Router::new()
        .route(
            "/repos/clojure-lsp/clojure-lsp/actions/workflows",
            get(|| async {
                axum::Json(serde_json::json!({
                    "workflows": [{ "path": ".github/workflows/ci.yml", "state": "active" }]
                }))
            }),
        )
        .route(
            "/repos/clojure-lsp/clojure-lsp/actions/runs",
            get(move |Query(q): Query<RunsQuery>| {
                let running_polls = Arc::clone(&running_polls_h);
                async move {
                    match q.head_sha.as_deref() {
                        Some(BLOCKED_SHA) => axum::Json(serde_json::json!({
                            "workflow_runs": [{
                                "id": 7001, "run_attempt": 1, "name": "CI", "head_branch": "fork-pr",
                                "head_sha": BLOCKED_SHA, "event": "pull_request",
                                "status": "action_required", "conclusion": null,
                                "html_url": format!("https://github.com/{EXT_REPO}/actions/runs/7001"),
                                "updated_at": "2026-12-05T10:00:00Z"
                            }]
                        }))
                        .into_response(),
                        Some(RUNNING_SHA) => {
                            running_polls.fetch_add(1, Ordering::SeqCst);
                            axum::Json(serde_json::json!({
                                "workflow_runs": [{
                                    "id": 7002, "run_attempt": 1, "name": "CI", "head_branch": "fork-pr",
                                    "head_sha": RUNNING_SHA, "event": "pull_request",
                                    "status": "in_progress", "conclusion": null,
                                    "html_url": format!("https://github.com/{EXT_REPO}/actions/runs/7002"),
                                    "updated_at": "2026-12-05T10:00:00Z"
                                }]
                            }))
                            .into_response()
                        }
                        _ => Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(axum::body::Body::empty())
                            .unwrap(),
                    }
                }
            }),
        );
    tokio::spawn(async move { axum::serve(fake_api, app).await });

    write_config(dir.path(), port, &api_url);
    let config = std::fs::read_to_string(dir.path().join("config.toml")).unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        format!("{config}\n[poll]\ninitial_interval_seconds = 1\nmax_interval_seconds = 1\n"),
    )
    .unwrap();
    let daemon = start(dir.path(), port);

    let (code, out) = cli(&daemon, &["wait", EXT_REPO, BLOCKED_SHA, "--timeout", "10"]);
    assert_eq!(code, 5, "{out}");
    assert!(out.contains("action required"), "{out}");

    let (code_json, out_json) = cli(
        &daemon,
        &["wait", EXT_REPO, BLOCKED_SHA, "--timeout", "10", "--json"],
    );
    assert_eq!(code_json, 5, "{out_json}");
    assert!(out_json.contains("\"action_required\""), "{out_json}");

    // Start a waiting CLI over Unix socket, let it poll once, then kill it and verify polling stops.
    let mut child = Command::new(env!("CARGO_BIN_EXE_gh-lookout"))
        .args([
            "--config",
            &daemon.dir.join("config.toml").to_string_lossy(),
        ])
        .args(["wait", EXT_REPO, RUNNING_SHA, "--timeout", "30"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let wait_poll = Instant::now() + Duration::from_secs(5);
    while running_polls.load(Ordering::SeqCst) == 0 {
        assert!(Instant::now() < wait_poll, "poller did not start");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let _ = child.kill();
    let _ = child.wait();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let count_after_kill = running_polls.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(2200)).await;
    assert_eq!(
        running_polls.load(Ordering::SeqCst),
        count_after_kill,
        "polling must stop after the last client disconnects"
    );
}
