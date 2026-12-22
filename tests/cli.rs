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
        for attempt in 0..4 {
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
                0 => {
                    // Disconnect before sending `waiting`: reconnect should still omit `since`.
                }
                1 | 2 => {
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
        assert_eq!(
            queries[2].get("since").map(String::as_str),
            Some("1796040000")
        );
        assert_eq!(
            queries[3].get("since").map(String::as_str),
            Some("1796040000")
        );
        let remaining = |attempt: usize| queries[attempt]["timeout"].parse::<u64>().unwrap();
        assert!(remaining(1) > remaining(2));
        assert!(remaining(2) >= remaining(3) + 2);
    });
    let output = authenticated(dir.path(), &url)
        .args(["wait", REPO, SHA, "--timeout", "20"])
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
