mod config;

use std::io::{self, Read};
use std::process::ExitCode;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail, ensure};
use clap::{Parser, Subcommand};
use config::Config;
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, RequestBuilder};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::{Instant, interval_at, sleep, timeout_at};
use tokio_tungstenite::{connect_async, tungstenite};
use tungstenite::client::IntoClientRequest;
use tungstenite::http::{HeaderValue, header::AUTHORIZATION};
use tungstenite::{Error as WsError, Message};
use url::Url;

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
    /// Wait until the CI of a commit finishes.
    Wait {
        repo: String,
        sha: String,
        #[arg(long, default_value_t = 1800, value_parser = clap::value_parser!(u64).range(1..=7200))]
        timeout: u64,
        #[arg(long)]
        json: bool,
    },
    /// Show the CI of recent commits, or of one commit.
    Status {
        repo: Option<String>,
        sha: Option<String>,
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

async fn run(command: Command) -> Result<u8> {
    let config = Config::load()?;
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
            let url = config.url(url)?;
            let (token, login) = if with_token {
                let mut input = String::new();
                io::stdin().read_to_string(&mut input)?;
                let token = input.trim().to_owned();
                ensure!(!token.is_empty(), "expected a CLI token on standard input");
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
            eprintln!("Signed in as {login}.");
            Ok(0)
        }
        Command::Wait {
            repo,
            sha,
            timeout,
            json,
        } => {
            let commit = wait(config.url(None)?, config.token()?, &repo, &sha, timeout).await?;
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
        Command::Status { repo, sha, json } => {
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
        bail!("Lookout returned HTTP {status}: {}", message.trim());
    }
    response.json().await.context("invalid Lookout response")
}

fn default_label() -> String {
    std::env::var("HOSTNAME")
        .ok()
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok())
        .map(|value| value.trim().to_owned())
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
    eprintln!(
        "Open {} and enter {}.",
        code.verification_uri, code.user_code
    );
    let deadline = Instant::now() + Duration::from_secs(code.expires_in);
    let poll = url.join("/api/cli/login/poll")?;
    timeout_at(deadline, async {
        loop {
            sleep(Duration::from_secs(code.interval.max(1))).await;
            match response(
                client
                    .post(poll.clone())
                    .json(&json!({ "device_code": code.device_code })),
            )
            .await?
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
    Waiting,
    Result { commit: Value },
    Error { message: String },
}

async fn wait(url: Url, token: String, repo: &str, sha: &str, seconds: u64) -> Result<Value> {
    let mut url = url.join("/ws/wait")?;
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme)
        .map_err(|()| anyhow::anyhow!("invalid WebSocket URL"))?;
    let mut authorization = HeaderValue::from_str(&format!("Bearer {token}"))?;
    authorization.set_sensitive(true);
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_secs()
        .to_string();
    let deadline = Instant::now() + Duration::from_secs(seconds);
    let result = timeout_at(deadline, async {
        let mut backoff = 1;
        loop {
            let remaining = (deadline.saturating_duration_since(Instant::now()).as_millis().div_ceil(1000)).max(1);
            url.query_pairs_mut().clear()
                .append_pair("repo", repo)
                .append_pair("sha", sha)
                .append_pair("since", &since)
                .append_pair("timeout", &remaining.to_string());
            let mut request = url.as_str().into_client_request()?;
            request.headers_mut().insert(AUTHORIZATION, authorization.clone());
            match connect_async(request).await {
                Ok((mut socket, _)) => {
                    backoff = 1;
                    let cadence = Duration::from_secs(30);
                    let mut ping = interval_at(Instant::now() + cadence, cadence);
                    loop {
                        tokio::select! {
                            _ = ping.tick() => {
                                if socket.send(Message::Text("ping".into())).await.is_err() {
                                    break;
                                }
                            }
                            message = socket.next() => match message {
                                Some(Ok(Message::Text(text))) if text != "pong" => {
                                    match serde_json::from_str(&text).context("invalid Lookout WebSocket message")? {
                                        WaitMessage::Waiting => {}
                                        WaitMessage::Result { commit } => return Ok(commit),
                                        WaitMessage::Error { message } => bail!("{message}"),
                                    }
                                }
                                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                                _ => {}
                            }
                        }
                    }
                }
                Err(WsError::Http(response)) if !response.status().is_server_error()
                    && response.status().as_u16() != 429 => {
                    let body = response.body().as_deref().map(String::from_utf8_lossy).unwrap_or_default();
                    bail!("Lookout returned HTTP {}: {}", response.status(), body.trim());
                }
                Err(WsError::Http(_) | WsError::Io(_) | WsError::ConnectionClosed |
                    WsError::Protocol(tungstenite::error::ProtocolError::HandshakeIncomplete)) => {}
                Err(err) => return Err(err).context("connecting to Lookout WebSocket"),
            }
            sleep(Duration::from_secs(backoff)).await;
            backoff = if backoff == 1 { 2 } else { 5 };
        }
    }).await;
    result.unwrap_or_else(|_| {
        Ok(json!({ "repo": repo, "sha": sha, "outcome": "timeout", "runs": [] }))
    })
}

fn print_commit(commit: &Value) {
    let text = |key: &str| commit[key].as_str().unwrap_or_default();
    let sha: String = text("sha").chars().take(7).collect();
    let outcome = match text("outcome") {
        "succeeded" => "success",
        "failed" => "failure",
        "no_ci" => "no CI",
        "action_required" => "action required",
        other => other,
    };
    println!("{} {sha} {outcome}", text("repo"));
    if let Some(runs) = commit["runs"].as_array() {
        for run in runs {
            println!(
                "  {} {} {}",
                run["workflow"].as_str().unwrap_or_default(),
                run["conclusion"]
                    .as_str()
                    .or_else(|| run["status"].as_str())
                    .unwrap_or_default(),
                run["html_url"].as_str().unwrap_or_default()
            );
        }
    }
    if let Some(notice) = commit["notice"].as_str() {
        println!("  {notice}");
    }
}
