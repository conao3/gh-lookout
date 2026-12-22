use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use tempfile::TempDir;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::{Message, accept_hdr};
use url::Url;

const TOKEN: &str = "mock-lookout-token";
const REPO: &str = "example/project";
const SHA: &str = "abcdef0";

fn listen() -> (TcpListener, String) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    (listener, url)
}

fn command(dir: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_gh-lookout"));
    command
        .env("XDG_CONFIG_HOME", dir)
        .env_remove("GH_LOOKOUT_URL")
        .env_remove("GH_LOOKOUT_TOKEN")
        .env("NO_PROXY", "127.0.0.1");
    command
}

fn authenticated(dir: &Path, url: &str) -> Command {
    let mut command = command(dir);
    command
        .env("GH_LOOKOUT_URL", url)
        .env("GH_LOOKOUT_TOKEN", TOKEN);
    command
}

fn read_request(stream: &mut TcpStream) -> (String, Vec<String>, String) {
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let mut reader = BufReader::new(stream);
    let mut first = String::new();
    reader.read_line(&mut first).unwrap();
    let mut headers = Vec::new();
    let mut length = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        if line.trim().is_empty() {
            break;
        }
        if let Some((key, value)) = line.split_once(':')
            && key.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().unwrap();
        }
        headers.push(line.trim().to_owned());
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    (first, headers, String::from_utf8(body).unwrap())
}

fn reply(stream: &mut TcpStream, status: &str, body: Value) {
    let body = body.to_string();
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
}

fn token_login(dir: &Path, url: &str, token: &str) -> Output {
    let mut child = command(dir)
        .args(["login", "--url", url, "--with-token"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(child.stdin.take().unwrap(), "{token}").unwrap();
    child.wait_with_output().unwrap()
}

fn assert_auth(headers: &[String]) {
    assert!(headers.iter().any(|item| {
        item.split_once(':').is_some_and(|(key, value)| {
            key.eq_ignore_ascii_case("authorization") && value.trim() == format!("Bearer {TOKEN}")
        })
    }));
}

fn assert_config(dir: &Path, url: &str) {
    let path = dir.join("gh-lookout/config.toml");
    let config: toml::Value = toml::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(config["token"].as_str(), Some(TOKEN));
    assert_eq!(config["url"].as_str(), Some(format!("{url}/").as_str()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(
            path.parent()
                .unwrap()
                .metadata()
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
    }
}

#[test]
fn login_validates_token_before_saving_and_status_reads_saved_credentials() {
    let dir = TempDir::new().unwrap();
    let (listener, url) = listen();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let (line, headers, _) = read_request(&mut stream);
        assert!(line.starts_with("GET /api/cli/whoami "));
        assert_auth(&headers);
        reply(
            &mut stream,
            "200 OK",
            json!({ "login": "octocat", "user_id": 12 }),
        );
        let (mut stream, _) = listener.accept().unwrap();
        let (line, headers, _) = read_request(&mut stream);
        assert!(line.starts_with("GET /api/status?repo=example%2Fproject&sha=abcdef0 "));
        assert_auth(&headers);
        reply(
            &mut stream,
            "200 OK",
            json!({ "commits": [{ "repo": REPO, "sha": SHA, "outcome": "pending" }] }),
        );
    });
    let login = token_login(dir.path(), &url, TOKEN);
    assert!(login.status.success(), "{:?}", login);
    assert_config(dir.path(), &url);
    let status = command(dir.path())
        .args(["status", REPO, SHA, "--json"])
        .output()
        .unwrap();
    server.join().unwrap();
    assert!(status.status.success());
    let result: Value = serde_json::from_slice(&status.stdout).unwrap();
    assert_eq!(result[0]["outcome"], "pending");
}

#[test]
fn device_login_waits_for_approval_and_saves_the_returned_token() {
    let dir = TempDir::new().unwrap();
    let (listener, url) = listen();
    let uri = format!("{url}/cli/verify");
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let (line, _, body) = read_request(&mut stream);
        assert!(line.starts_with("POST /api/cli/login/start "));
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({"label": "Remote terminal"})
        );
        reply(
            &mut stream,
            "200 OK",
            json!({
                "device_code": "device", "user_code": "1234-ABCD", "verification_uri": uri,
                "expires_in": 10, "interval": 1,
            }),
        );
        for answer in [
            json!({"status": "pending"}),
            json!({"status": "approved", "token": TOKEN, "login": "octocat"}),
        ] {
            let (mut stream, _) = listener.accept().unwrap();
            let (line, _, body) = read_request(&mut stream);
            assert!(line.starts_with("POST /api/cli/login/poll "));
            assert_eq!(
                serde_json::from_str::<Value>(&body).unwrap(),
                json!({"device_code": "device"})
            );
            reply(&mut stream, "200 OK", answer);
        }
    });
    let login = command(dir.path())
        .args(["login", "--url", &url, "--label", "Remote terminal"])
        .output()
        .unwrap();
    server.join().unwrap();
    assert!(login.status.success(), "{:?}", login);
    let stderr = String::from_utf8(login.stderr).unwrap();
    assert!(stderr.contains("1234-ABCD"));
    assert!(stderr.contains("octocat"));
    assert_config(dir.path(), &url);
}

#[test]
fn login_rejection_preserves_config_and_status_uses_environment_overrides() {
    let dir = TempDir::new().unwrap();
    let config = dir.path().join("gh-lookout/config.toml");
    std::fs::create_dir(config.parent().unwrap()).unwrap();
    let before = "url = 'https://unused.invalid'\ntoken = 'old-token'\n";
    std::fs::write(&config, before).unwrap();
    let (listener, url) = listen();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        assert!(
            read_request(&mut stream)
                .0
                .starts_with("GET /api/cli/whoami ")
        );
        reply(
            &mut stream,
            "401 Unauthorized",
            json!({ "message": "bad token" }),
        );
        let (mut stream, _) = listener.accept().unwrap();
        let (line, headers, _) = read_request(&mut stream);
        assert!(line.starts_with("GET /api/status "));
        assert_auth(&headers);
        reply(&mut stream, "200 OK", json!({ "commits": [] }));
    });
    let login = token_login(dir.path(), &url, "bad token");
    assert_eq!(login.status.code(), Some(4));
    assert!(String::from_utf8_lossy(&login.stderr).contains("401"));
    assert_eq!(std::fs::read_to_string(config).unwrap(), before);
    assert!(
        authenticated(dir.path(), &url)
            .arg("status")
            .output()
            .unwrap()
            .status
            .success()
    );
    server.join().unwrap();
}

fn ws_result(outcome: &str) -> Message {
    Message::Text(json!({
        "type": "result",
        "commit": { "repo": REPO, "sha": SHA, "outcome": outcome,
            "runs": [{ "workflow": "CI", "status": "completed", "conclusion": "success", "html_url": "https://example.org" }],
            "notice": "Quota notice" }
    }).to_string().into())
}

#[test]
#[allow(clippy::result_large_err)] // Tungstenite fixes the callback error type.
fn wait_reports_every_outcome_with_the_documented_exit_code() {
    let dir = TempDir::new().unwrap();
    let (listener, url) = listen();
    let cases = [
        ("succeeded", 0),
        ("failed", 1),
        ("pending", 2),
        ("timeout", 2),
        ("no_ci", 3),
        ("action_required", 5),
    ];
    let server = thread::spawn(move || {
        for (outcome, _) in cases {
            let (stream, _) = listener.accept().unwrap();
            let mut socket = accept_hdr(stream, |request: &Request, response: Response| {
                assert_eq!(
                    request.headers()["authorization"],
                    format!("Bearer {TOKEN}")
                );
                assert_eq!(request.uri().path(), "/ws/wait");
                Ok(response)
            })
            .unwrap();
            socket.send(ws_result(outcome)).unwrap();
            socket.close(None).unwrap();
        }
    });
    for (outcome, code) in cases {
        let output = authenticated(dir.path(), &url)
            .args(["wait", REPO, SHA, "--json"])
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(code), "{:?}", output);
        let commit: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(commit["outcome"], outcome);
        assert_eq!(commit["notice"], "Quota notice");
    }
    server.join().unwrap();
}

#[test]
#[allow(clippy::result_large_err)] // Tungstenite fixes the callback error type.
fn wait_reconnects_with_the_same_since_and_remaining_timeout() {
    let dir = TempDir::new().unwrap();
    let (listener, url) = listen();
    let server = thread::spawn(move || {
        let mut queries = vec![];
        for attempt in 0..5 {
            let (stream, _) = listener.accept().unwrap();
            let mut socket = accept_hdr(stream, |request: &Request, response: Response| {
                let url = Url::parse(&format!("http://localhost{}", request.uri())).unwrap();
                queries.push(
                    url.query_pairs()
                        .into_owned()
                        .collect::<std::collections::HashMap<_, _>>(),
                );
                Ok(response)
            })
            .unwrap();
            match attempt {
                0 | 1 => {
                    // Disconnect before sending `waiting`: backoff doubles (1s -> 2s) and `since` stays omitted.
                }
                2 | 3 => {
                    // Receiving `waiting` records server `since` and resets backoff to 1s.
                    socket
                        .send(Message::Text(
                            r#"{"type":"waiting","since":1796040000}"#.into(),
                        ))
                        .unwrap();
                }
                _ => {
                    socket.send(ws_result("succeeded")).unwrap();
                }
            }
            socket.close(None).unwrap();
        }
        assert!(!queries[0].contains_key("since"));
        assert!(!queries[1].contains_key("since"));
        assert!(!queries[2].contains_key("since"));
        assert_eq!(
            queries[3].get("since").map(String::as_str),
            Some("1796040000")
        );
        assert_eq!(
            queries[4].get("since").map(String::as_str),
            Some("1796040000")
        );
        let remaining = |attempt: usize| queries[attempt]["timeout"].parse::<u64>().unwrap();
        assert!(remaining(0) > remaining(1));
        assert!(remaining(1) >= remaining(2) + 2);
        assert!(remaining(2) > remaining(3));
        assert!(remaining(3) > remaining(4));
        assert!(remaining(2) - remaining(3) <= 2);
    });
    let output = authenticated(dir.path(), &url)
        .args(["wait", REPO, SHA, "--timeout", "25"])
        .output()
        .unwrap();
    server.join().unwrap();
    assert!(output.status.success());
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(text.contains("CI success"));
    assert!(text.contains("Quota notice"));
}

#[test]
fn wait_rejects_auth_failures_and_times_out_on_transient_connection_errors() {
    let dir = TempDir::new().unwrap();
    let (listener, url) = listen();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        assert!(read_request(&mut stream).0.starts_with("GET /ws/wait?"));
        reply(
            &mut stream,
            "403 Forbidden",
            json!("Repository access denied"),
        );
    });
    let denied = authenticated(dir.path(), &url)
        .args(["wait", REPO, SHA, "--timeout", "3"])
        .output()
        .unwrap();
    server.join().unwrap();
    assert_eq!(denied.status.code(), Some(4));
    assert!(String::from_utf8_lossy(&denied.stderr).contains("403"));

    let output = authenticated(dir.path(), &url)
        .args(["wait", REPO, SHA, "--timeout", "1", "--json"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        json!({ "repo": REPO, "sha": SHA, "outcome": "timeout", "updated_at": 0, "runs": [] })
    );

    let no_login = command(dir.path()).arg("status").output().unwrap();
    assert_eq!(no_login.status.code(), Some(4));
    assert!(String::from_utf8_lossy(&no_login.stderr).contains("gh lookout login"));
}

fn git(dir: &Path, args: &[&str]) -> String {
    let result = Command::new("git")
        .current_dir(dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .args(args)
        .output()
        .unwrap();
    assert!(result.status.success(), "{args:?}: {result:?}");
    String::from_utf8(result.stdout).unwrap().trim_end().into()
}

#[test]
#[allow(clippy::result_large_err)] // Tungstenite fixes the callback error type.
fn wait_and_status_head_infer_the_github_origin_and_detached_head() {
    let dir = TempDir::new().unwrap();
    git(dir.path(), &["init", "--object-format=sha1"]);
    git(
        dir.path(),
        &[
            "remote",
            "add",
            "origin",
            "git@github.com:example/project.git",
        ],
    );
    git(
        dir.path(),
        &[
            "-c",
            "user.name=Lookout",
            "-c",
            "user.email=test@example.org",
            "commit",
            "--allow-empty",
            "-m",
            "test",
        ],
    );
    git(dir.path(), &["checkout", "--detach"]);
    let sha = git(dir.path(), &["rev-parse", "HEAD"]);
    let subdir = dir.path().join("subdir");
    std::fs::create_dir(&subdir).unwrap();
    let (listener, url) = listen();
    let server = thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        let mut socket = accept_hdr(stream, |request: &Request, response: Response| {
            let url = Url::parse(&format!("http://localhost{}", request.uri())).unwrap();
            let query = url
                .query_pairs()
                .collect::<std::collections::HashMap<_, _>>();
            assert_eq!(query["repo"], REPO);
            assert_eq!(query["sha"], sha);
            Ok(response)
        })
        .unwrap();
        socket.send(ws_result("succeeded")).unwrap();
        let (mut stream, _) = listener.accept().unwrap();
        let (line, _, _) = read_request(&mut stream);
        assert!(line.starts_with(&format!(
            "GET /api/status?repo=example%2Fproject&sha={sha} "
        )));
        reply(&mut stream, "200 OK", json!({ "commits": [] }));
        let (mut stream, _) = listener.accept().unwrap();
        assert!(read_request(&mut stream).0.starts_with("GET /api/status "));
        reply(&mut stream, "200 OK", json!({ "commits": [] }));
    });
    for args in [
        &["wait", "--timeout", "3"][..],
        &["status", "--head"],
        &["status"],
    ] {
        let output = authenticated(dir.path(), &url)
            .current_dir(&subdir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{args:?}: {output:?}");
    }
    server.join().unwrap();
}

#[test]
fn wait_requires_an_explicit_pair_or_a_github_checkout() {
    let dir = TempDir::new().unwrap();
    let output = command(dir.path()).args(["wait", REPO]).output().unwrap();
    assert_eq!(output.status.code(), Some(4));
    let output = command(dir.path())
        .current_dir(dir.path())
        .arg("wait")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(4));
    assert!(String::from_utf8_lossy(&output.stderr).contains("pass OWNER/REPO SHA"));
    let output = command(dir.path())
        .args(["status", "--head", REPO])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(4));
}

#[test]
fn device_login_displays_complete_uri_and_recovers_from_transient_poll_errors() {
    let dir = TempDir::new().unwrap();
    let (listener, url) = listen();
    let uri = format!("{url}/cli/verify");
    let complete = format!("{url}/cli/verify?code=5678-EF90");
    let expected_complete = complete.clone();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let (line, _, _) = read_request(&mut stream);
        assert!(line.starts_with("POST /api/cli/login/start "));
        reply(
            &mut stream,
            "200 OK",
            json!({
                "device_code": "dev2",
                "user_code": "5678-EF90",
                "verification_uri": uri,
                "verification_uri_complete": complete,
                "expires_in": 15,
                "interval": 1,
            }),
        );
        // 1st poll: 503 Service Unavailable
        let (mut stream, _) = listener.accept().unwrap();
        assert!(
            read_request(&mut stream)
                .0
                .starts_with("POST /api/cli/login/poll ")
        );
        reply(
            &mut stream,
            "503 Service Unavailable",
            json!({ "error": "temporary" }),
        );
        // 2nd poll: 429 Too Many Requests
        let (mut stream, _) = listener.accept().unwrap();
        assert!(
            read_request(&mut stream)
                .0
                .starts_with("POST /api/cli/login/poll ")
        );
        write!(
            stream,
            "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        // 3rd poll: Approved
        let (mut stream, _) = listener.accept().unwrap();
        assert!(
            read_request(&mut stream)
                .0
                .starts_with("POST /api/cli/login/poll ")
        );
        reply(
            &mut stream,
            "200 OK",
            json!({ "status": "approved", "token": TOKEN, "login": "octocat\u{1b}[31m" }),
        );
    });
    let login = command(dir.path())
        .args(["login", "--url", &url])
        .output()
        .unwrap();
    server.join().unwrap();
    assert!(login.status.success(), "{:?}", login);
    let stderr = String::from_utf8(login.stderr).unwrap();
    assert!(stderr.contains(&expected_complete), "stderr: {stderr}");
    assert!(stderr.contains("5678-EF90"), "stderr: {stderr}");
    assert!(
        !stderr.chars().any(|c| c != '\n' && c.is_control()),
        "stderr had control chars: {stderr:?}"
    );
}

#[test]
#[allow(clippy::result_large_err)]
fn wait_tolerates_unknown_ws_messages_honors_retry_after_and_reconnects_on_ping_timeout() {
    let dir = TempDir::new().unwrap();
    let (listener, url) = listen();
    let server = thread::spawn(move || {
        // 1st attempt: 429 with Retry-After: 2
        let (mut stream, _) = listener.accept().unwrap();
        assert!(read_request(&mut stream).0.starts_with("GET /ws/wait?"));
        let at_429 = std::time::Instant::now();
        write!(
            stream,
            "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 2\r\nContent-Length: 12\r\nConnection: close\r\n\r\nrate limited"
        )
        .unwrap();
        drop(stream);

        // 2nd attempt: verify >= 1.8s elapsed from Retry-After: 2, send unknown message + waiting, then ignore ping!
        let (stream, _) = listener.accept().unwrap();
        assert!(
            at_429.elapsed() >= Duration::from_millis(1800),
            "reconnected too early: {:?}",
            at_429.elapsed()
        );
        let mut socket = accept_hdr(stream, |_req: &Request, resp: Response| Ok(resp)).unwrap();
        socket
            .send(Message::Text(r#"{"type":"progress","percent":50}"#.into()))
            .unwrap();
        socket
            .send(Message::Text(
                r#"{"type":"waiting","since":1796040000}"#.into(),
            ))
            .unwrap();
        socket.send(Message::Ping(vec![1, 2, 3].into())).unwrap();
        // Read frames until client sends two pings (or closes due to unanswered ping) without sending "pong".
        let mut saw_pong_frame = false;
        let mut saw_text_ping = false;
        while let Ok(msg) = socket.read() {
            match msg {
                Message::Pong(payload) if payload.as_ref() == [1, 2, 3] => saw_pong_frame = true,
                Message::Text(text) if text == "ping" => {
                    saw_text_ping = true;
                    // Intentionally do NOT reply "pong" so client detects dead peer on next cadence tick.
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        assert!(saw_pong_frame, "client did not flush Pong frame");
        assert!(saw_text_ping, "client did not send application ping");

        // 3rd attempt: client automatically reconnected after ping timeout!
        let (stream, _) = listener.accept().unwrap();
        let mut socket = accept_hdr(stream, |req: &Request, resp: Response| {
            let parsed = Url::parse(&format!("http://localhost{}", req.uri())).unwrap();
            let q: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
            assert_eq!(q.get("since").map(String::as_str), Some("1796040000"));
            Ok(resp)
        })
        .unwrap();
        socket.send(ws_result("succeeded")).unwrap();
        let _ = socket.close(None);
    });

    let output = authenticated(dir.path(), &url)
        .env("GH_LOOKOUT_PING_MS", "150")
        .args(["wait", REPO, SHA, "--timeout", "15"])
        .output()
        .unwrap();
    server.join().unwrap();
    assert!(output.status.success(), "{:?}", output);
}

#[test]
#[allow(clippy::result_large_err)]
fn sanitize_output_corrupt_config_recovery_single_sha_wait_diagnostics_and_timeout_runs() {
    let dir = TempDir::new().unwrap();
    // 1. Corrupt config.toml is recovered by `login --with-token` and empty stdin shows /account URL.
    let cfg_path = dir.path().join("gh-lookout/config.toml");
    std::fs::create_dir_all(cfg_path.parent().unwrap()).unwrap();
    std::fs::write(&cfg_path, "corrupt = = [not valid toml").unwrap();

    let (listener, url) = listen();
    let empty_login = command(dir.path())
        .args(["login", "--url", &url, "--with-token"])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(empty_login.status.code(), Some(4));
    assert!(
        String::from_utf8_lossy(&empty_login.stderr).contains(&format!("{url}/account")),
        "stderr: {}",
        String::from_utf8_lossy(&empty_login.stderr)
    );

    let server = thread::spawn(move || {
        // Login whoami succeeds, repairing corrupt config.toml.
        let (mut stream, _) = listener.accept().unwrap();
        assert!(
            read_request(&mut stream)
                .0
                .starts_with("GET /api/cli/whoami ")
        );
        reply(
            &mut stream,
            "200 OK",
            json!({ "login": "octocat", "user_id": 12 }),
        );

        // Empty `status` (with empty GH_LOOKOUT_URL="") falls back to saved URL.
        let (mut stream, _) = listener.accept().unwrap();
        assert!(read_request(&mut stream).0.starts_with("GET /api/status "));
        reply(&mut stream, "200 OK", json!({ "commits": [] }));

        // Control-character workflow name in `status` vs `status --json`.
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().unwrap();
            assert!(read_request(&mut stream).0.starts_with("GET /api/status "));
            reply(
                &mut stream,
                "200 OK",
                json!({
                    "commits": [{
                        "repo": REPO,
                        "sha": SHA,
                        "outcome": "succeeded",
                        "runs": [{
                            "workflow": "CI\u{1b}[31m\r\nForged",
                            "status": "completed",
                            "conclusion": "success",
                            "html_url": "https://example.org/\u{1b}]52;c;evil\u{7}"
                        }]
                    }]
                }),
            );
        }

        // 403 App not installed diagnostic + 401 diagnostic.
        let (mut stream, _) = listener.accept().unwrap();
        assert!(read_request(&mut stream).0.starts_with("GET /ws/wait?"));
        write!(
            stream,
            "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 52\r\nConnection: close\r\n\r\nInstall the GitHub App to wait on a private repository"
        )
        .unwrap();
        drop(stream);

        let (mut stream, _) = listener.accept().unwrap();
        assert!(read_request(&mut stream).0.starts_with("GET /api/status "));
        write!(
            stream,
            "HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nContent-Length: 17\r\nConnection: close\r\n\r\nInvalid CLI token"
        )
        .unwrap();
        drop(stream);

        // Single-argument `wait <SHA>` in git@ssh.github.com checkout + timeout preserving `runs` via /api/status fallback!
        let (stream, _) = listener.accept().unwrap();
        let mut socket = accept_hdr(stream, |req: &Request, resp: Response| {
            let parsed = Url::parse(&format!("http://localhost{}", req.uri())).unwrap();
            let q: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
            assert_eq!(q.get("repo").map(String::as_str), Some(REPO));
            assert_eq!(q.get("sha").map(String::as_str), Some("1234567"));
            Ok(resp)
        })
        .unwrap();
        socket
            .send(Message::Text(
                r#"{"type":"waiting","since":1796040000}"#.into(),
            ))
            .unwrap();
        // Hold socket open past client's 1s + 2s grace without sending result, then serve /api/status fallback!
        thread::sleep(Duration::from_millis(3200));
        drop(socket);

        let (mut stream, _) = listener.accept().unwrap();
        let (line, _, _) = read_request(&mut stream);
        assert!(line.starts_with("GET /api/status?repo=example%2Fproject&sha=1234567 "));
        reply(
            &mut stream,
            "200 OK",
            json!({
                "commits": [{
                    "repo": REPO,
                    "sha": "1234567",
                    "outcome": "pending",
                    "updated_at": 1796040005,
                    "runs": [{
                        "workflow": "Build",
                        "status": "in_progress",
                        "conclusion": null,
                        "html_url": "https://github.com/example/project/actions/runs/99"
                    }]
                }]
            }),
        );
    });

    let repaired = token_login(dir.path(), &url, TOKEN);
    assert!(repaired.status.success(), "{:?}", repaired);
    assert_config(dir.path(), &url);

    // Empty GH_LOOKOUT_URL="" is ignored, and empty status outputs nothing on stdout + guidance on stderr.
    let empty_status = command(dir.path())
        .env("GH_LOOKOUT_URL", "")
        .arg("status")
        .output()
        .unwrap();
    assert!(empty_status.status.success());
    assert!(empty_status.stdout.is_empty());
    assert!(String::from_utf8_lossy(&empty_status.stderr).contains("gh lookout wait"));

    // Terminal output strips control characters while --json keeps raw string values.
    let text_status = command(dir.path()).arg("status").output().unwrap();
    let stdout_text = String::from_utf8(text_status.stdout).unwrap();
    assert!(!stdout_text.contains('\u{1b}'));
    assert!(!stdout_text.contains('\u{7}'));
    assert!(!stdout_text.contains('\r'));
    assert_eq!(
        stdout_text.lines().count(),
        2,
        "forged newline was not sanitized: {stdout_text:?}"
    );

    let json_status = command(dir.path())
        .args(["status", "--json"])
        .output()
        .unwrap();
    let json_parsed: Value = serde_json::from_slice(&json_status.stdout).unwrap();
    assert_eq!(
        json_parsed[0]["runs"][0]["workflow"],
        "CI\u{1b}[31m\r\nForged"
    );

    // 403 App-missing diagnostic includes installation URL; 401 includes login / GH_LOOKOUT_TOKEN hint.
    let app_missing = command(dir.path())
        .args(["wait", REPO, SHA, "--timeout", "3"])
        .output()
        .unwrap();
    assert_eq!(app_missing.status.code(), Some(4));
    assert!(
        String::from_utf8_lossy(&app_missing.stderr)
            .contains("https://github.com/apps/gh-lookout/installations/new")
    );

    let unauthorized = command(dir.path())
        .env("GH_LOOKOUT_TOKEN", "revoked")
        .arg("status")
        .output()
        .unwrap();
    assert_eq!(unauthorized.status.code(), Some(4));
    let unauth_err = String::from_utf8_lossy(&unauthorized.stderr);
    assert!(unauth_err.contains("gh lookout login") && unauth_err.contains("GH_LOOKOUT_TOKEN"));

    // Single `<SHA>` argument inside a git@ssh.github.com checkout + timeout preserving `runs`.
    let repo_dir = TempDir::new().unwrap();
    git(repo_dir.path(), &["init", "--object-format=sha1"]);
    git(
        repo_dir.path(),
        &[
            "remote",
            "add",
            "origin",
            "git@ssh.github.com:example/project.git",
        ],
    );
    let timed_out = command(dir.path())
        .current_dir(repo_dir.path())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .args(["wait", "1234567", "--timeout", "1", "--json"])
        .output()
        .unwrap();
    server.join().unwrap();
    assert_eq!(timed_out.status.code(), Some(2));
    let timed_out_json: Value = serde_json::from_slice(&timed_out.stdout).unwrap();
    assert_eq!(timed_out_json["outcome"], "timeout");
    assert_eq!(timed_out_json["runs"].as_array().unwrap().len(), 1);
    assert_eq!(timed_out_json["runs"][0]["workflow"], "Build");
}
