mod config;
mod git;

use std::hash::{BuildHasher, RandomState};
use std::io::{self, Read};
use std::process::ExitCode;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use clap::{Parser, Subcommand};
use config::Config;
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, RequestBuilder, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::{Instant, MissedTickBehavior, interval_at, sleep, timeout, timeout_at};
use tokio_tungstenite::{connect_async, tungstenite};
use tungstenite::client::IntoClientRequest;
use tungstenite::http::{HeaderMap, HeaderValue, header::AUTHORIZATION};
use tungstenite::{Error as WsError, Message};
use url::Url;

const INSTALL_APP_URL: &str = "https://github.com/apps/gh-lookout/installations/new";

/// Wait for GitHub Actions from the command line.
#[derive(Parser)]
#[command(name = "gh lookout", version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Sign in to Lookout.
    Login {
        #[arg(long)]
        url: Option<String>,
        #[arg(long)]
        with_token: bool,
        #[arg(long)]
        label: Option<String>,
    },
    /// Wait until the CI of a commit finishes (defaults to Git origin and HEAD).
    Wait {
        #[arg(value_name = "OWNER/REPO_OR_SHA")]
        target: Option<String>,
        #[arg(value_name = "SHA")]
        sha: Option<String>,
        #[arg(long, default_value_t = 1800, value_parser = clap::value_parser!(u64).range(1..=7200))]
        timeout: u64,
        #[arg(long)]
        json: bool,
    },
    /// Show the CI of recent commits, or of one commit.
    Status {
        #[arg(value_name = "OWNER/REPO")]
        repo: Option<String>,
        sha: Option<String>,
        /// Show the CI of HEAD in the current repository's GitHub origin.
        #[arg(long, conflicts_with_all = ["repo", "sha"])]
        head: bool,
        #[arg(long)]
        json: bool,
    },
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(err) if err.use_stderr() => {
            let _ = err.print();
            return ExitCode::from(4);
        }
        Err(err) => err.exit(),
    };
    match run(cli.command).await {
        Ok(code) => ExitCode::from(code),
        Err(err) => {
            eprintln!("gh lookout: {err:#}");
            ExitCode::from(4)
        }
    }
}

fn is_hex_sha(value: &str) -> bool {
    (7..=40).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn sanitize_terminal(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if matches!(ch, '\n' | '\r' | '\t') {
            out.push(' ');
        } else if !ch.is_control() {
            out.push(ch);
        }
    }
    out
}

fn format_http_error(status: u16, reason: Option<&str>, raw_body: &str) -> String {
    let cleaned = sanitize_terminal(raw_body.trim());
    let status_label = match reason {
        Some(text) if !text.is_empty() => format!("{status} {text}"),
        _ => status.to_string(),
    };
    let lower = cleaned.to_ascii_lowercase();
    let hint = if status == 401 {
        Some("run `gh lookout login` or check GH_LOOKOUT_TOKEN")
    } else if status == 403 && (lower.contains("github app") || lower.contains("install")) {
        Some("install the GitHub App at https://github.com/apps/gh-lookout/installations/new")
    } else if status == 403 && lower.contains("sign in with github again") {
        Some("sign in again in your browser or run `gh lookout login`")
    } else {
        let _ = INSTALL_APP_URL;
        None
    };
    match hint {
        Some(hint) if cleaned.is_empty() => {
            format!("Lookout returned HTTP {status_label} ({hint})")
        }
        Some(hint) => format!("Lookout returned HTTP {status_label}: {cleaned} ({hint})"),
        None => format!("Lookout returned HTTP {status_label}: {cleaned}"),
    }
}

fn parse_retry_after(headers: &HeaderMap) -> Option<Duration> {
    let value = headers.get("retry-after")?.to_str().ok()?.trim();
    let secs = value.parse::<u64>().ok()?;
    Some(Duration::from_secs(secs.clamp(1, 300)))
}

async fn run(command: Command) -> Result<u8> {
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("gh-lookout/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(30))
        .build()?;
    match command {
        Command::Login {
            url,
            with_token,
            label,
        } => {
            let config = Config::load_for_login()?;
            let url = config.url(url)?;
            let (token, login) = if with_token {
                let mut input = String::new();
                io::stdin().read_to_string(&mut input)?;
                let token = input.trim().to_owned();
                let account_url = url.join("/account")?;
                ensure!(
                    !token.is_empty(),
                    "expected a CLI token on standard input; create one at {account_url}"
                );
                let user: Identity =
                    response(client.get(url.join("/api/cli/whoami")?).bearer_auth(&token)).await?;
                (token, user.login)
            } else {
                device_login(&client, &url, label).await?
            };
            Config {
                url: Some(url.to_string()),
                token: Some(token),
            }
            .save()?;
            eprintln!("Signed in as {}.", sanitize_terminal(&login));
            Ok(0)
        }
        Command::Wait {
            target,
            sha,
            timeout,
            json,
        } => {
            let config = Config::load()?;
            let (repo, sha) = match (target, sha) {
                (Some(repo), Some(sha)) => (repo, sha),
                (Some(single), None) if is_hex_sha(&single) => (git::repo()?, single),
                (Some(single), None) => {
                    bail!(
                        "expected `OWNER/REPO SHA` or a 7-40 digit hex `SHA`, got `{}`",
                        sanitize_terminal(&single)
                    )
                }
                (None, None) => git::head()?,
                (None, Some(_)) => unreachable!(),
            };
            let commit = wait(
                &client,
                config.url(None)?,
                config.token()?,
                &repo,
                &sha,
                timeout,
            )
            .await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&commit)?);
            } else {
                print_commit(&commit);
            }
            match commit["outcome"].as_str() {
                Some("succeeded") => Ok(0),
                Some("failed") => Ok(1),
                Some("pending" | "timeout") => Ok(2),
                Some("no_ci") => Ok(3),
                Some("action_required") => Ok(5),
                _ => bail!("unexpected wait outcome"),
            }
        }
        Command::Status {
            repo,
            sha,
            head,
            json,
        } => {
            let config = Config::load()?;
            let (repo, sha) = if head {
                let (repo, sha) = git::head()?;
                (Some(repo), Some(sha))
            } else {
                (repo, sha)
            };
            let query: Vec<_> = [("repo", repo), ("sha", sha)]
                .into_iter()
                .filter_map(|(key, value)| value.map(|value| (key, value)))
                .collect();
            let status: Status = response(
                client
                    .get(config.url(None)?.join("/api/status")?)
                    .query(&query)
                    .bearer_auth(config.token()?),
            )
            .await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&status.commits)?);
            } else if status.commits.is_empty() {
                eprintln!(
                    "No cached commits found. Run `gh lookout wait` to start watching a commit."
                );
            } else {
                for commit in &status.commits {
                    print_commit(commit);
                }
            }
            Ok(0)
        }
    }
}

#[derive(Deserialize)]
struct Identity {
    login: String,
}

#[derive(Deserialize)]
struct Status {
    commits: Vec<Value>,
}

#[derive(Deserialize)]
struct DeviceCode {
    device_code: String,
    user_code: String,
    verification_uri: String,
    #[serde(default)]
    verification_uri_complete: Option<String>,
    expires_in: u64,
    interval: u64,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum DeviceStatus {
    Pending,
    Approved { token: String, login: String },
    Expired,
}

async fn response<T: serde::de::DeserializeOwned>(request: RequestBuilder) -> Result<T> {
    let response = request.send().await.context("connecting to Lookout")?;
    let status = response.status();
    if !status.is_success() {
        let message = response.text().await.unwrap_or_default();
        bail!(
            "{}",
            format_http_error(status.as_u16(), status.canonical_reason(), &message)
        );
    }
    response.json().await.context("invalid Lookout response")
}

fn default_label() -> String {
    std::env::var("HOSTNAME")
        .ok()
        .or_else(|| std::env::var("COMPUTERNAME").ok())
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .or_else(|| {
            std::process::Command::new("hostname")
                .output()
                .ok()
                .filter(|output| output.status.success())
                .and_then(|output| String::from_utf8(output.stdout).ok())
        })
        .map(|value| sanitize_terminal(value.trim()))
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(80).collect())
        .unwrap_or_else(|| "CLI".into())
}

async fn device_login(
    client: &Client,
    url: &Url,
    label: Option<String>,
) -> Result<(String, String)> {
    let code: DeviceCode = response(
        client
            .post(url.join("/api/cli/login/start")?)
            .json(&json!({ "label": label.unwrap_or_else(default_label) })),
    )
    .await?;
    let user_code = sanitize_terminal(&code.user_code);
    if let Some(complete) = code
        .verification_uri_complete
        .as_deref()
        .map(str::trim)
        .filter(|uri| !uri.is_empty())
    {
        eprintln!(
            "Open {} to approve code {user_code}.",
            sanitize_terminal(complete)
        );
    } else {
        eprintln!(
            "Open {} and enter {user_code}.",
            sanitize_terminal(&code.verification_uri)
        );
    }
    let deadline = Instant::now() + Duration::from_secs(code.expires_in);
    let base_interval = Duration::from_secs(code.interval.max(1));
    let poll = url.join("/api/cli/login/poll")?;
    timeout_at(deadline, async {
        let mut next_sleep = base_interval;
        loop {
            sleep(next_sleep).await;
            next_sleep = base_interval;
            let sent = match client
                .post(poll.clone())
                .json(&json!({ "device_code": code.device_code }))
                .send()
                .await
            {
                Ok(resp) => resp,
                Err(_) => continue,
            };
            let status = sent.status();
            if status.is_server_error()
                || matches!(
                    status,
                    StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS
                )
            {
                if status == StatusCode::TOO_MANY_REQUESTS
                    && let Some(wait_for) = parse_retry_after(sent.headers())
                {
                    next_sleep = wait_for.max(base_interval);
                }
                continue;
            }
            if !status.is_success() {
                let message = sent.text().await.unwrap_or_default();
                bail!(
                    "{}",
                    format_http_error(status.as_u16(), status.canonical_reason(), &message)
                );
            }
            match sent
                .json::<DeviceStatus>()
                .await
                .context("invalid Lookout response")?
            {
                DeviceStatus::Pending => {}
                DeviceStatus::Approved { token, login } => return Ok((token, login)),
                DeviceStatus::Expired => bail!("login code expired"),
            }
        }
    })
    .await
    .context("login code expired")?
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WaitMessage {
    Waiting {
        #[serde(default)]
        since: Option<u64>,
    },
    Result {
        commit: Value,
    },
    Error {
        message: String,
    },
    #[serde(other)]
    Unknown,
}

fn ping_cadence() -> Duration {
    std::env::var("GH_LOOKOUT_PING_MS")
        .ok()
        .and_then(|raw| raw.parse::<u64>().ok())
        .filter(|ms| *ms >= 50)
        .map_or(Duration::from_secs(30), Duration::from_millis)
}

async fn fetch_timeout_fallback(
    client: &Client,
    base_url: &Url,
    token: &str,
    repo: &str,
    sha: &str,
) -> Option<Value> {
    let status_url = base_url.join("/api/status").ok()?;
    let resp = timeout(
        Duration::from_secs(2),
        client
            .get(status_url)
            .query(&[("repo", repo), ("sha", sha)])
            .bearer_auth(token)
            .send(),
    )
    .await
    .ok()?
    .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let parsed = timeout(Duration::from_secs(2), resp.json::<Status>())
        .await
        .ok()?
        .ok()?;
    let mut commit = parsed.commits.into_iter().next()?;
    if let Some(obj) = commit.as_object_mut() {
        obj.insert("outcome".into(), Value::String("timeout".into()));
    }
    Some(commit)
}

async fn wait(
    client: &Client,
    base_url: Url,
    token: String,
    repo: &str,
    sha: &str,
    seconds: u64,
) -> Result<Value> {
    let mut url = base_url.join("/ws/wait")?;
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme)
        .map_err(|()| anyhow::anyhow!("invalid WebSocket URL"))?;
    let mut authorization = HeaderValue::from_str(&format!("Bearer {token}"))?;
    authorization.set_sensitive(true);
    let mut since: Option<String> = None;
    let mut saw_server = false;
    let deadline = Instant::now() + Duration::from_secs(seconds);
    let cadence = ping_cadence();
    let mut backoff = Duration::from_secs(1);
    let jitter = RandomState::new();
    let mut retry = 0_u64;
    let outcome: Option<Result<Value>> = loop {
        let now = Instant::now();
        if now >= deadline {
            break None;
        }
        let remaining_dur = deadline.saturating_duration_since(now);
        let remaining = (remaining_dur.as_nanos().div_ceil(1_000_000_000)).max(1);
        {
            let mut pairs = url.query_pairs_mut();
            pairs
                .clear()
                .append_pair("repo", repo)
                .append_pair("sha", sha);
            if let Some(since) = &since {
                pairs.append_pair("since", since);
            }
            pairs.append_pair("timeout", &remaining.to_string());
        }
        let mut request = url.as_str().into_client_request()?;
        request
            .headers_mut()
            .insert(AUTHORIZATION, authorization.clone());
        let connect_limit = remaining_dur.min(Duration::from_secs(10));
        let mut retry_override: Option<Duration> = None;
        match timeout(connect_limit, connect_async(request)).await {
            Ok(Ok((mut socket, _))) => {
                saw_server = true;
                let connected_at = Instant::now();
                let mut awaiting_pong = false;
                let mut ping = interval_at(connected_at + cadence, cadence);
                ping.set_missed_tick_behavior(MissedTickBehavior::Skip);
                // Give the server a 2-second grace margin past `deadline` so its own timeout result (carrying runs) arrives first.
                let socket_deadline = deadline + Duration::from_secs(2);
                match timeout_at(socket_deadline, async {
                    loop {
                        tokio::select! {
                            _ = ping.tick() => {
                                if awaiting_pong || socket.send(Message::Text("ping".into())).await.is_err() {
                                    break Ok(None);
                                }
                                awaiting_pong = true;
                            }
                            message = socket.next() => match message {
                                Some(Ok(Message::Text(text))) if text == "pong" => {
                                    awaiting_pong = false;
                                    backoff = Duration::from_secs(1);
                                }
                                Some(Ok(Message::Ping(_))) => {
                                    let _ = socket.flush().await;
                                }
                                Some(Ok(Message::Text(text))) => {
                                    match serde_json::from_str(&text).context("invalid Lookout WebSocket message") {
                                        Ok(WaitMessage::Waiting { since: server_since }) => {
                                            backoff = Duration::from_secs(1);
                                            if let Some(value) = server_since {
                                                since = Some(value.to_string());
                                            }
                                        }
                                        Ok(WaitMessage::Result { commit }) => break Ok(Some(commit)),
                                        Ok(WaitMessage::Error { message }) => {
                                            break Err(anyhow::anyhow!("{}", sanitize_terminal(&message)));
                                        }
                                        Ok(WaitMessage::Unknown) => {}
                                        Err(err) => break Err(err),
                                    }
                                }
                                Some(Ok(Message::Close(_)) | Err(_)) | None => break Ok(None),
                                _ => {}
                            }
                        }
                    }
                })
                .await
                {
                    Ok(Ok(Some(commit))) => break Some(Ok(commit)),
                    Ok(Err(err)) => break Some(Err(err)),
                    Ok(Ok(None)) => {}
                    Err(_) => break None,
                }
            }
            Ok(Err(WsError::Http(response))) => {
                let status = response.status();
                if status.as_u16() == 429 {
                    retry_override = parse_retry_after(response.headers());
                } else if !status.is_server_error() && status.as_u16() != 408 {
                    let body = response
                        .body()
                        .as_deref()
                        .map(String::from_utf8_lossy)
                        .unwrap_or_default();
                    break Some(Err(anyhow::anyhow!(
                        "{}",
                        format_http_error(status.as_u16(), status.canonical_reason(), &body)
                    )));
                }
            }
            Err(_)
            | Ok(Err(
                WsError::Io(_)
                | WsError::ConnectionClosed
                | WsError::Protocol(tungstenite::error::ProtocolError::HandshakeIncomplete),
            )) => {}
            Ok(Err(err)) => {
                break Some(Err(
                    anyhow::Error::new(err).context("connecting to Lookout WebSocket")
                ));
            }
        }
        let now = Instant::now();
        if now >= deadline {
            break None;
        }
        let sleep_dur = if let Some(wait_for) = retry_override {
            wait_for
        } else {
            let extra_ms = jitter.hash_one(retry) % 251;
            let current = backoff + Duration::from_millis(extra_ms);
            backoff = (backoff * 2).min(Duration::from_secs(5));
            retry += 1;
            current
        };
        if timeout_at(deadline, sleep(sleep_dur)).await.is_err() {
            break None;
        }
    };
    match outcome {
        Some(result) => result,
        None => {
            if saw_server
                && let Some(commit) =
                    fetch_timeout_fallback(client, &base_url, &token, repo, sha).await
            {
                return Ok(commit);
            }
            Ok(
                json!({ "repo": repo, "sha": sha, "outcome": "timeout", "updated_at": 0, "runs": [] }),
            )
        }
    }
}

fn print_commit(commit: &Value) {
    let text = |key: &str| sanitize_terminal(commit[key].as_str().unwrap_or_default());
    let sha: String = text("sha").chars().take(7).collect();
    let outcome = match commit["outcome"].as_str().unwrap_or_default() {
        "succeeded" => "success".to_owned(),
        "failed" => "failure".to_owned(),
        "no_ci" => "no CI".to_owned(),
        "action_required" => "action required".to_owned(),
        other => sanitize_terminal(other),
    };
    println!("{} {sha} {outcome}", text("repo"));
    if let Some(runs) = commit["runs"].as_array() {
        for run in runs {
            let workflow = sanitize_terminal(run["workflow"].as_str().unwrap_or_default());
            let state = sanitize_terminal(
                run["conclusion"]
                    .as_str()
                    .or_else(|| run["status"].as_str())
                    .unwrap_or_default(),
            );
            let html_url = sanitize_terminal(run["html_url"].as_str().unwrap_or_default());
            println!("  {workflow} {state} {html_url}");
        }
    }
    if let Some(notice) = commit["notice"].as_str() {
        println!("  {}", sanitize_terminal(notice));
    }
}
