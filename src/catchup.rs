use std::sync::Arc;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::Deserialize;

use crate::engine::{Engine, WorkflowCheckFuture, WorkflowProbe};
use crate::github::WorkflowRun;
use crate::poll::{PollFuture, PollResponse, ResolveShaFuture, RunFetcher};

#[derive(Debug, Deserialize)]
struct Repo {
    full_name: String,
    pushed_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Deserialize)]
struct Runs {
    workflow_runs: Vec<WorkflowRun>,
}

#[derive(Debug, Deserialize)]
struct Workflows {
    workflows: Vec<Workflow>,
}

#[derive(Debug, Deserialize)]
struct Workflow {
    path: String,
    state: String,
}

pub fn is_repo_workflow(path: &str, state: &str) -> bool {
    state == "active" && path.starts_with(".github/workflows/")
}

pub struct Client {
    http: reqwest::Client,
    api_url: String,
    token: String,
}

impl Client {
    pub fn new(api_url: &str, token: String) -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent(concat!("gh-lookout/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(Self {
            http,
            api_url: api_url.trim_end_matches('/').to_string(),
            token,
        })
    }

    async fn get<T: for<'de> Deserialize<'de>>(&self, path: &str) -> Result<T> {
        let url = format!("{}{}", self.api_url, path);
        let response = self
            .http
            .get(&url)
            .bearer_auth(&self.token)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .await
            .with_context(|| format!("GET {url}"))?
            .error_for_status()
            .with_context(|| format!("GET {url}"))?;
        Ok(response.json().await?)
    }

    pub async fn has_active_workflows(&self, repo: &str) -> Result<bool> {
        for page in 1.. {
            let list: Workflows = self
                .get(&format!(
                    "/repos/{repo}/actions/workflows?per_page=100&page={page}"
                ))
                .await?;
            if list
                .workflows
                .iter()
                .any(|wf| is_repo_workflow(&wf.path, &wf.state))
            {
                return Ok(true);
            }
            if list.workflows.len() < 100 {
                return Ok(false);
            }
        }
        Ok(false)
    }

    pub async fn resolve_sha(&self, repo: &str, sha: &str) -> Result<Option<String>> {
        let url = format!("{}/repos/{repo}/commits/{sha}", self.api_url);
        let response = self
            .http
            .get(&url)
            .bearer_auth(&self.token)
            .header("Accept", "application/vnd.github.sha")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .await
            .with_context(|| format!("GET {url}"))?;
        if matches!(
            response.status(),
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::UNPROCESSABLE_ENTITY
        ) {
            return Ok(None);
        }
        let response = response
            .error_for_status()
            .with_context(|| format!("GET {url}"))?;
        let text = response.text().await?;
        let full = text.trim();
        if full.len() == 40 && full.bytes().all(|b| b.is_ascii_hexdigit()) {
            Ok(Some(full.to_string()))
        } else {
            Ok(None)
        }
    }

    pub async fn runs_for_sha(
        &self,
        repo: &str,
        head_sha: &str,
        etag: Option<&str>,
    ) -> Result<PollResponse> {
        let url = format!(
            "{}/repos/{repo}/actions/runs?head_sha={head_sha}&per_page=100",
            self.api_url
        );
        let mut request = self
            .http
            .get(&url)
            .bearer_auth(&self.token)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28");
        if let Some(etag) = etag {
            request = request.header(reqwest::header::IF_NONE_MATCH, etag);
        }
        let response = request.send().await.with_context(|| format!("GET {url}"))?;
        if response.status() == reqwest::StatusCode::NOT_MODIFIED {
            return Ok(PollResponse::NotModified);
        }
        let response = response
            .error_for_status()
            .with_context(|| format!("GET {url}"))?;
        let etag = response
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let list: Runs = response.json().await?;
        let runs = list
            .workflow_runs
            .into_iter()
            .map(|run| run.into_record(repo))
            .collect();
        Ok(PollResponse::Runs { runs, etag })
    }
}

pub struct GithubRunFetcher {
    api_url: String,
    token_command: Vec<String>,
    client: tokio::sync::Mutex<Option<Arc<Client>>>,
}

impl GithubRunFetcher {
    pub fn new(api_url: &str, token_command: Vec<String>) -> Self {
        Self {
            api_url: api_url.to_string(),
            token_command,
            client: tokio::sync::Mutex::new(None),
        }
    }

    async fn client(&self, refresh: bool) -> Result<Arc<Client>> {
        let mut slot = self.client.lock().await;
        if !refresh && let Some(client) = slot.as_ref() {
            return Ok(Arc::clone(client));
        }
        let api_url = self.api_url.clone();
        let command = self.token_command.clone();
        let tok = tokio::task::spawn_blocking(move || token(&command)).await??;
        let client = Arc::new(Client::new(&api_url, tok)?);
        *slot = Some(Arc::clone(&client));
        Ok(client)
    }
}

fn is_unauthorized(err: &anyhow::Error) -> bool {
    err.chain().any(|cause| {
        cause
            .downcast_ref::<reqwest::Error>()
            .and_then(reqwest::Error::status)
            == Some(reqwest::StatusCode::UNAUTHORIZED)
    })
}

impl RunFetcher for GithubRunFetcher {
    fn resolve_sha<'a>(&'a self, repo: &'a str, sha: &'a str) -> ResolveShaFuture<'a> {
        Box::pin(async move {
            let client = self.client(false).await?;
            match client.resolve_sha(repo, sha).await {
                Err(err) if is_unauthorized(&err) => {
                    let client = self.client(true).await?;
                    client.resolve_sha(repo, sha).await
                }
                other => other,
            }
        })
    }

    fn fetch_runs<'a>(
        &'a self,
        repo: &'a str,
        head_sha: &'a str,
        etag: Option<&'a str>,
    ) -> PollFuture<'a> {
        Box::pin(async move {
            let client = self.client(false).await?;
            match client.runs_for_sha(repo, head_sha, etag).await {
                Err(err) if is_unauthorized(&err) => {
                    let client = self.client(true).await?;
                    client.runs_for_sha(repo, head_sha, etag).await
                }
                other => other,
            }
        })
    }
}

pub struct GithubWorkflowProbe {
    api_url: String,
    token_command: Vec<String>,
}

impl GithubWorkflowProbe {
    pub fn new(api_url: &str, token_command: Vec<String>) -> Self {
        Self {
            api_url: api_url.to_string(),
            token_command,
        }
    }
}

impl WorkflowProbe for GithubWorkflowProbe {
    fn has_active_workflows<'a>(&'a self, repo: &'a str) -> WorkflowCheckFuture<'a> {
        Box::pin(async move {
            let api_url = self.api_url.clone();
            let command = self.token_command.clone();
            let tok = tokio::task::spawn_blocking(move || token(&command)).await??;
            let client = Client::new(&api_url, tok)?;
            client.has_active_workflows(repo).await
        })
    }
}

/// Read the token with the configured command.
pub fn token(command: &[String]) -> Result<String> {
    let (program, args) = command
        .split_first()
        .context("github.token_command is empty")?;
    let output = std::process::Command::new(program)
        .args(args)
        .output()
        .with_context(|| format!("running {program}"))?;
    anyhow::ensure!(
        output.status.success(),
        "{program} exited with {}",
        output.status
    );
    let token = String::from_utf8(output.stdout)?.trim().to_string();
    anyhow::ensure!(!token.is_empty(), "{program} printed no token");
    Ok(token)
}

/// Feed the workflow runs updated since `since` (seconds since the epoch) to the engine.
/// Return the number of runs fed.
pub async fn run(engine: &Arc<Engine>, client: &Client, since: u64) -> Result<usize> {
    let since_time = DateTime::<Utc>::from_timestamp(since as i64, 0).context("invalid time")?;
    let mut repos = Vec::new();
    'pages: for page in 1.. {
        let batch: Vec<Repo> = client
            .get(&format!(
                "/user/repos?sort=pushed&direction=desc&per_page=100&page={page}"
            ))
            .await?;
        if batch.is_empty() {
            break;
        }
        for repo in batch {
            match repo.pushed_at {
                Some(pushed) if pushed >= since_time => repos.push(repo.full_name),
                _ => break 'pages,
            }
        }
    }
    let mut fed = 0;
    for repo in repos {
        let runs: Runs = client
            .get(&format!("/repos/{repo}/actions/runs?per_page=50"))
            .await?;
        for run in runs.workflow_runs {
            if run.updated_at >= since_time {
                engine.ingest(run.into_record(&repo)).await?;
                fed += 1;
            }
        }
    }
    Ok(fed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_repo_workflows_from_dynamic_ones() {
        assert!(is_repo_workflow(".github/workflows/ci.yml", "active"));
        assert!(!is_repo_workflow(
            ".github/workflows/ci.yml",
            "disabled_manually"
        ));
        assert!(!is_repo_workflow(
            "dynamic/dependabot/dependabot-updates",
            "active"
        ));
        assert!(!is_repo_workflow(
            "dynamic/dependabot/update-graph",
            "active"
        ));
    }
}
