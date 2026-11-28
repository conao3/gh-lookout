use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::Deserialize;

use crate::store::RunRecord;

#[derive(Debug, Deserialize)]
pub struct WorkflowRun {
    pub id: u64,
    #[serde(default = "one")]
    pub run_attempt: u64,
    pub head_sha: String,
    pub head_branch: Option<String>,
    pub name: Option<String>,
    pub event: String,
    pub status: Option<String>,
    pub conclusion: Option<String>,
    pub html_url: String,
    pub updated_at: DateTime<Utc>,
}

fn one() -> u64 {
    1
}

#[derive(Debug, Deserialize)]
pub struct Repository {
    pub full_name: String,
}

#[derive(Debug, Deserialize)]
pub struct WorkflowRunEvent {
    pub workflow_run: WorkflowRun,
    pub repository: Repository,
}

impl WorkflowRun {
    pub fn into_record(self, repo: &str) -> RunRecord {
        RunRecord {
            repo: repo.to_string(),
            run_id: self.id,
            run_attempt: self.run_attempt,
            head_sha: self.head_sha,
            head_branch: self.head_branch.unwrap_or_default(),
            workflow: self.name.unwrap_or_default(),
            event: self.event,
            status: self.status.unwrap_or_else(|| "requested".into()),
            conclusion: self.conclusion,
            html_url: self.html_url,
            updated_at: self.updated_at.timestamp().max(0) as u64,
        }
    }
}

/// Parse the body of a `workflow_run` webhook delivery.
pub fn parse_workflow_run(body: &[u8]) -> Result<RunRecord> {
    let event: WorkflowRunEvent =
        serde_json::from_slice(body).context("parsing a workflow_run payload")?;
    let repo = event.repository.full_name.clone();
    Ok(event.workflow_run.into_record(&repo))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_fields_it_keeps() {
        let body = br#"{
          "action": "completed",
          "workflow_run": {
            "id": 30433642, "run_attempt": 2, "name": "CI", "head_branch": "master",
            "head_sha": "acb5820ced9479c074f688cc328bf03f341a511d", "event": "push",
            "status": "completed", "conclusion": "failure",
            "html_url": "https://github.com/octo-org/octo-repo/actions/runs/30433642",
            "updated_at": "2026-11-27T20:24:54Z", "display_title": "ignored"
          },
          "repository": { "full_name": "octo-org/octo-repo" },
          "installation": { "id": 1 }
        }"#;
        let run = parse_workflow_run(body).unwrap();
        assert_eq!(run.repo, "octo-org/octo-repo");
        assert_eq!(run.run_attempt, 2);
        assert_eq!(run.workflow, "CI");
        assert_eq!(run.conclusion.as_deref(), Some("failure"));
        assert_eq!(run.updated_at, 1795811094);
    }
}
