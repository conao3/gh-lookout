use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

use crate::config::{Hook, HookEvent, WaitConfig};
use crate::model::{self, Verdict};
use crate::store::{RunRecord, Store};

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Pending,
    Succeeded,
    Failed,
    NoCi,
    Timeout,
}

impl Outcome {
    pub fn exit_code(self) -> i32 {
        match self {
            Outcome::Succeeded => 0,
            Outcome::Failed => 1,
            Outcome::Timeout | Outcome::Pending => 2,
            Outcome::NoCi => 3,
        }
    }
}

impl From<Verdict> for Outcome {
    fn from(verdict: Verdict) -> Self {
        match verdict {
            Verdict::Pending => Outcome::Pending,
            Verdict::Succeeded => Outcome::Succeeded,
            Verdict::Failed => Outcome::Failed,
            Verdict::NoCi => Outcome::NoCi,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitState {
    pub repo: String,
    pub sha: String,
    pub outcome: Outcome,
    pub runs: Vec<RunRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

pub type WorkflowCheckFuture<'a> = Pin<Box<dyn Future<Output = Result<bool>> + Send + 'a>>;

pub trait WorkflowProbe: Send + Sync {
    fn has_active_workflows<'a>(&'a self, repo: &'a str) -> WorkflowCheckFuture<'a>;
}

const ACTIVE_WORKFLOW_CACHE_TTL: u64 = 60;

pub struct Engine {
    pub store: Store,
    pub hooks: Vec<Hook>,
    pub wait: WaitConfig,
    pub changed: Notify,
    pub notice: std::sync::Mutex<Option<String>>,
    workflow_probe: Option<Arc<dyn WorkflowProbe>>,
    active_workflows_cache: std::sync::Mutex<BTreeMap<String, u64>>,
}

/// The attempts that count: the highest attempt of each run id.
fn latest_runs(runs: &[RunRecord]) -> Vec<&RunRecord> {
    let mut by_id: BTreeMap<u64, &RunRecord> = BTreeMap::new();
    for run in runs {
        by_id
            .entry(run.run_id)
            .and_modify(|kept| {
                if run.run_attempt > kept.run_attempt {
                    *kept = run;
                }
            })
            .or_insert(run);
    }
    by_id.into_values().collect()
}

pub fn passed(run: &RunRecord) -> bool {
    run.conclusion
        .as_deref()
        .is_some_and(model::passed_conclusion)
}

impl Engine {
    pub fn new(store: Store, hooks: Vec<Hook>, wait: WaitConfig) -> Arc<Self> {
        Self::with_workflow_probe(store, hooks, wait, None)
    }

    pub fn with_workflow_probe(
        store: Store,
        hooks: Vec<Hook>,
        wait: WaitConfig,
        workflow_probe: Option<Arc<dyn WorkflowProbe>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            store,
            hooks,
            wait,
            changed: Notify::new(),
            notice: std::sync::Mutex::new(None),
            workflow_probe,
            active_workflows_cache: std::sync::Mutex::new(BTreeMap::new()),
        })
    }

    pub async fn repo_has_no_ci(&self, repo: &str) -> bool {
        let Some(probe) = &self.workflow_probe else {
            return false;
        };
        let current = now();
        if let Some(&checked_at) = self.active_workflows_cache.lock().unwrap().get(repo)
            && current.saturating_sub(checked_at) < ACTIVE_WORKFLOW_CACHE_TTL
        {
            return false;
        }
        match probe.has_active_workflows(repo).await {
            Ok(true) => {
                self.active_workflows_cache
                    .lock()
                    .unwrap()
                    .insert(repo.to_string(), now());
                false
            }
            Ok(false) => true,
            Err(err) => {
                tracing::warn!(%repo, "checking repository workflows failed: {err:#}");
                false
            }
        }
    }

    /// Verdict of a commit at `now` for a waiter that started at `wait_start`.
    pub fn commit_state(
        &self,
        repo: &str,
        sha: &str,
        wait_start: u64,
        now: u64,
    ) -> Result<CommitState> {
        let runs = self.store.runs_for(repo, sha)?;
        let last_event = self.store.last_event_at(repo, sha)?.unwrap_or(0);
        let model_runs = runs
            .iter()
            .map(|run| model::Run {
                id: run.run_id.into(),
                attempt: run.run_attempt.into(),
                completed: run.completed(),
                passed: passed(run),
            })
            .collect();
        let verdict = model::verdict(
            model_runs,
            now,
            wait_start,
            last_event,
            self.wait.settle_seconds,
            self.wait.no_ci_seconds,
        );
        let latest: Vec<RunRecord> = latest_runs(&runs).into_iter().cloned().collect();
        Ok(CommitState {
            repo: repo.into(),
            sha: sha.into(),
            outcome: verdict.into(),
            runs: latest,
            notice: self.notice.lock().unwrap().clone(),
        })
    }

    /// Take in one run from a webhook, the relay, or the catch-up.
    pub async fn ingest(self: &Arc<Self>, run: RunRecord) -> Result<()> {
        let received = now();
        if !self.store.upsert_run(&run, received)? {
            return Ok(());
        }
        self.store
            .set_meta("last_received_at", &received.to_string())?;
        self.changed.notify_waiters();
        if run.completed() {
            self.fire(
                HookEvent::RunCompleted,
                &run,
                run.conclusion.as_deref().unwrap_or(""),
            );
            let engine = Arc::clone(self);
            let (repo, sha) = (run.repo.clone(), run.head_sha.clone());
            let delay = self.wait.settle_seconds + 1;
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(delay)).await;
                if let Err(err) = engine.check_commit(&repo, &sha) {
                    tracing::warn!(%repo, %sha, "checking the commit failed: {err:#}");
                }
                engine.changed.notify_waiters();
            });
        }
        Ok(())
    }

    /// Run the commit_completed hooks once per outcome of a commit.
    pub fn check_commit(&self, repo: &str, sha: &str) -> Result<()> {
        let state = self.commit_state(repo, sha, 0, now())?;
        let conclusion = match state.outcome {
            Outcome::Succeeded => "success",
            Outcome::Failed => "failure",
            _ => return Ok(()),
        };
        let fingerprint = state
            .runs
            .iter()
            .map(|run| {
                format!(
                    "{}.{}:{}",
                    run.run_id,
                    run.run_attempt,
                    run.conclusion.as_deref().unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        if !self.store.announce(repo, sha, &fingerprint)? {
            return Ok(());
        }
        if let Some(first) = state
            .runs
            .iter()
            .find(|run| !passed(run))
            .or(state.runs.first())
        {
            self.fire(HookEvent::CommitCompleted, first, conclusion);
        }
        Ok(())
    }

    fn fire(&self, event: HookEvent, run: &RunRecord, conclusion: &str) {
        let ev = model::Event {
            kind: event.as_str().into(),
            repo: run.repo.clone(),
            branch: run.head_branch.clone(),
            workflow: run.workflow.clone(),
            conclusion: conclusion.into(),
        };
        for hook in &self.hooks {
            let cond = model::Cond {
                kind: hook.when.event.as_str().into(),
                repo: hook.when.repo.clone(),
                branch: hook.when.branch.clone(),
                workflow: hook.when.workflow.clone(),
                conclusions: hook.when.conclusion.clone(),
            };
            if model::cond_matches(cond, ev.clone()) {
                crate::hooks::spawn(hook, event, run, conclusion);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(id: u64, attempt: u64, status: &str, conclusion: Option<&str>) -> RunRecord {
        RunRecord {
            repo: "conao3/x".into(),
            run_id: id,
            run_attempt: attempt,
            head_sha: "0123456789abcdef".into(),
            head_branch: "master".into(),
            workflow: format!("wf{id}"),
            event: "push".into(),
            status: status.into(),
            conclusion: conclusion.map(Into::into),
            html_url: format!("https://github.com/conao3/x/actions/runs/{id}"),
            updated_at: 1,
        }
    }

    fn engine() -> Arc<Engine> {
        Engine::new(
            Store::in_memory().unwrap(),
            Vec::new(),
            WaitConfig {
                settle_seconds: 30,
                no_ci_seconds: 120,
            },
        )
    }

    fn outcome(engine: &Engine, wait_start: u64, now: u64) -> Outcome {
        engine
            .commit_state("conao3/x", "0123456", wait_start, now)
            .unwrap()
            .outcome
    }

    #[test]
    fn waits_for_every_workflow_and_the_settle_window() {
        let engine = engine();
        engine
            .store
            .upsert_run(&run(1, 1, "completed", Some("success")), 100)
            .unwrap();
        engine
            .store
            .upsert_run(&run(2, 1, "in_progress", None), 100)
            .unwrap();
        assert_eq!(outcome(&engine, 0, 1000), Outcome::Pending);
        engine
            .store
            .upsert_run(&run(2, 1, "completed", Some("skipped")), 110)
            .unwrap();
        assert_eq!(outcome(&engine, 0, 120), Outcome::Pending);
        assert_eq!(outcome(&engine, 0, 140), Outcome::Succeeded);
    }

    #[test]
    fn a_rerun_replaces_the_failed_attempt() {
        let engine = engine();
        engine
            .store
            .upsert_run(&run(1, 1, "completed", Some("failure")), 100)
            .unwrap();
        assert_eq!(outcome(&engine, 0, 200), Outcome::Failed);
        engine
            .store
            .upsert_run(&run(1, 2, "requested", None), 210)
            .unwrap();
        assert_eq!(outcome(&engine, 0, 300), Outcome::Pending);
        engine
            .store
            .upsert_run(&run(1, 2, "completed", Some("success")), 310)
            .unwrap();
        assert_eq!(outcome(&engine, 0, 400), Outcome::Succeeded);
    }

    #[test]
    fn no_runs_means_no_ci_after_the_grace_period() {
        let engine = engine();
        assert_eq!(outcome(&engine, 1000, 1100), Outcome::Pending);
        assert_eq!(outcome(&engine, 1000, 1120), Outcome::NoCi);
    }
}
