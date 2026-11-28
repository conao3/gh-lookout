use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

use gh_lookout::engine::{CommitState, Engine, Outcome, now};
use gh_lookout::server::{self, Request, Response, Secrets};
use gh_lookout::store::Store;
use gh_lookout::{catchup, config};

/// Receive GitHub webhooks once and wake the agents waiting for CI.
#[derive(Parser)]
#[command(name = "gh lookout", version)]
struct Cli {
    /// Configuration file.
    #[arg(long, global = true, default_value_os_t = config::default_path())]
    config: PathBuf,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Receive webhooks, run hooks and answer `wait` and `status`.
    Serve,
    /// Wait until the CI of a commit finishes.
    Wait {
        /// Repository as OWNER/REPO.
        repo: String,
        /// Commit SHA (at least 7 characters).
        sha: String,
        /// Seconds to wait before giving up.
        #[arg(long, default_value_t = 1800)]
        timeout: u64,
        /// Print the result as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show the CI of recent commits, or of one commit.
    Status {
        /// Repository as OWNER/REPO.
        repo: Option<String>,
        /// Commit SHA.
        sha: Option<String>,
        /// Print the result as JSON.
        #[arg(long)]
        json: bool,
    },
}

fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("GH_LOOKOUT_LOG")
                .unwrap_or_else(|_| "info".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    let cli = Cli::parse();
    let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
    match runtime.block_on(run(cli)) {
        Ok(code) => code,
        Err(err) => {
            eprintln!("gh lookout: {err:#}");
            ExitCode::from(4)
        }
    }
}

async fn run(cli: Cli) -> Result<ExitCode> {
    match cli.command {
        Command::Serve => serve(&cli.config).await.map(|()| ExitCode::SUCCESS),
        Command::Wait {
            repo,
            sha,
            timeout,
            json,
        } => {
            let socket = config::client_socket(&cli.config);
            match request(&socket, &Request::Wait { repo, sha, timeout }).await? {
                Response::Commit(state) => {
                    print_states(std::slice::from_ref(&state), json)?;
                    Ok(ExitCode::from(state.outcome.exit_code() as u8))
                }
                Response::Error(message) => anyhow::bail!(message),
                Response::Commits(_) => anyhow::bail!("unexpected response"),
            }
        }
        Command::Status { repo, sha, json } => {
            let socket = config::client_socket(&cli.config);
            match request(&socket, &Request::Status { repo, sha }).await? {
                Response::Commits(states) => {
                    print_states(&states, json)?;
                    Ok(ExitCode::SUCCESS)
                }
                Response::Error(message) => anyhow::bail!(message),
                Response::Commit(_) => anyhow::bail!("unexpected response"),
            }
        }
    }
}

async fn serve(path: &Path) -> Result<()> {
    let config = config::load(path)?;
    let secrets = Arc::new(Secrets {
        github: config::read_secret(&config.github.webhook_secret_file)?,
        relay: config
            .relay
            .as_ref()
            .map(|relay| config::read_secret(&relay.secret_file))
            .transpose()?,
    });
    let store = Store::open(&config.server.database)?;
    store.prune(now().saturating_sub(14 * 24 * 3600))?;
    let since = store
        .meta("last_received_at")?
        .and_then(|value| value.parse::<u64>().ok());
    let engine = Engine::new(store, config.hooks.clone(), config.wait);

    let listener = tokio::net::TcpListener::bind(config.server.listen)
        .await
        .with_context(|| format!("binding {}", config.server.listen))?;
    tracing::info!(listen = %config.server.listen, socket = %config.server.socket.display(), "serving");
    let app = server::router(Arc::clone(&engine), secrets);
    let http = tokio::spawn(async move { axum::serve(listener, app).await });
    let socket_path = config.server.socket.clone();
    let socket_engine = Arc::clone(&engine);
    let socket =
        tokio::spawn(async move { server::serve_socket(socket_engine, &socket_path).await });

    if let Some(since) = since {
        match catchup::token(&config.github.token_command)
            .and_then(|token| catchup::Client::new(&config.github.api_url, token))
        {
            Ok(client) => match catchup::run(&engine, &client, since).await {
                Ok(count) => tracing::info!(count, "caught up on the runs updated while stopped"),
                Err(err) => tracing::warn!("catching up failed: {err:#}"),
            },
            Err(err) => tracing::warn!("catching up skipped: {err:#}"),
        }
    }
    tokio::select! {
        result = http => result??,
        result = socket => result??,
    }
    Ok(())
}

async fn request(socket: &Path, request: &Request) -> Result<Response> {
    let stream = UnixStream::connect(socket).await.with_context(|| {
        format!(
            "connecting to {}; is `gh lookout serve` running?",
            socket.display()
        )
    })?;
    let (read, mut write) = stream.into_split();
    let mut line = serde_json::to_string(request)?;
    line.push('\n');
    write.write_all(line.as_bytes()).await?;
    let mut answer = String::new();
    BufReader::new(read).read_line(&mut answer).await?;
    Ok(serde_json::from_str(&answer)?)
}

fn print_states(states: &[CommitState], json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string_pretty(states)?);
        return Ok(());
    }
    for state in states {
        let outcome = match state.outcome {
            Outcome::Pending => "pending",
            Outcome::Succeeded => "success",
            Outcome::Failed => "failure",
            Outcome::NoCi => "no CI",
            Outcome::Timeout => "timeout",
        };
        println!(
            "{} {} {}",
            state.repo,
            &state.sha[..state.sha.len().min(7)],
            outcome
        );
        for run in &state.runs {
            println!(
                "  {} {} {}",
                run.workflow,
                run.conclusion.as_deref().unwrap_or(&run.status),
                run.html_url
            );
        }
        if let Some(notice) = &state.notice {
            println!("  {notice}");
        }
    }
    Ok(())
}
