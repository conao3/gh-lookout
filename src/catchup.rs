use std::sync::Arc;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::Deserialize;

use crate::engine::{Engine, WorkflowCheckFuture, WorkflowProbe};
use crate::github::WorkflowRun;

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
