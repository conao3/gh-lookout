use std::path::Path;
use std::sync::Mutex;

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

/// One attempt of a workflow run, with the fields gh-lookout keeps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunRecord {
    pub repo: String,
    pub run_id: u64,
    pub run_attempt: u64,
    pub head_sha: String,
    pub head_branch: String,
    pub workflow: String,
    pub event: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub html_url: String,
    /// Seconds since the Unix epoch.
    pub updated_at: u64,
}

impl RunRecord {
    pub fn completed(&self) -> bool {
        self.status == "completed"
    }
}

pub struct Store {
    conn: Mutex<Connection>,
}

const SCHEMA: &str = "
create table if not exists runs (
  repo text not null,
  run_id integer not null,
  run_attempt integer not null,
  head_sha text not null,
  head_branch text not null,
  workflow text not null,
  event text not null,
  status text not null,
  conclusion text,
  html_url text not null,
  updated_at integer not null,
  received_at integer not null,
  primary key (repo, run_id, run_attempt)
);
create index if not exists runs_sha on runs (repo, head_sha);
create table if not exists deliveries (id text primary key, received_at integer not null);
create table if not exists announced (repo text not null, head_sha text not null, fingerprint text not null, primary key (repo, head_sha));
create table if not exists meta (key text primary key, value text not null);
";

const STATUS_RANK: &str =
    "case status when 'completed' then 2 when 'in_progress' then 1 else 0 end";

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        Self::from_connection(Connection::open(path)?)
    }

    pub fn in_memory() -> Result<Self> {
        Self::from_connection(Connection::open_in_memory()?)
    }

    fn from_connection(conn: Connection) -> Result<Self> {
        conn.execute_batch("pragma journal_mode = wal;")?;
        conn.execute_batch(SCHEMA)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Record a delivery id; return false when it was seen before.
    pub fn first_delivery(&self, id: &str, now: u64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "insert or ignore into deliveries (id, received_at) values (?1, ?2)",
            params![id, now as i64],
        )?;
        Ok(changed == 1)
    }

    /// Save a run unless the stored row is at a later stage or is newer.
    /// Return true when the row changed.
    pub fn upsert_run(&self, run: &RunRecord, now: u64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            &format!(
                "insert into runs (repo, run_id, run_attempt, head_sha, head_branch, workflow, event, status, conclusion, html_url, updated_at, received_at)
                 values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 on conflict (repo, run_id, run_attempt) do update set
                   status = excluded.status, conclusion = excluded.conclusion, html_url = excluded.html_url,
                   updated_at = excluded.updated_at, received_at = excluded.received_at
                 where ({rank_new}) > ({rank_old}) or (({rank_new}) = ({rank_old}) and excluded.updated_at > runs.updated_at)",
                rank_new = STATUS_RANK.replace("status", "excluded.status"),
                rank_old = STATUS_RANK.replace("status", "runs.status"),
            ),
            params![
                run.repo,
                run.run_id as i64,
                run.run_attempt as i64,
                run.head_sha,
                run.head_branch,
                run.workflow,
                run.event,
                run.status,
                run.conclusion,
                run.html_url,
                run.updated_at as i64,
                now as i64,
            ],
        )?;
        Ok(changed == 1)
    }

    /// Runs of a commit; `sha` may be a prefix of at least 7 characters.
    pub fn runs_for(&self, repo: &str, sha: &str) -> Result<Vec<RunRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "select repo, run_id, run_attempt, head_sha, head_branch, workflow, event, status, conclusion, html_url, updated_at
             from runs where repo = ?1 and head_sha like ?2 || '%' order by workflow, run_id, run_attempt",
        )?;
        let rows = stmt.query_map(params![repo, sha], |row| {
            Ok(RunRecord {
                repo: row.get(0)?,
                run_id: row.get::<_, i64>(1)? as u64,
                run_attempt: row.get::<_, i64>(2)? as u64,
                head_sha: row.get(3)?,
                head_branch: row.get(4)?,
                workflow: row.get(5)?,
                event: row.get(6)?,
                status: row.get(7)?,
                conclusion: row.get(8)?,
                html_url: row.get(9)?,
                updated_at: row.get::<_, i64>(10)? as u64,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Latest time a run of the commit was received.
    pub fn last_event_at(&self, repo: &str, sha: &str) -> Result<Option<u64>> {
        let conn = self.conn.lock().unwrap();
        let value: Option<i64> = conn.query_row(
            "select max(received_at) from runs where repo = ?1 and head_sha like ?2 || '%'",
            params![repo, sha],
            |row| row.get(0),
        )?;
        Ok(value.map(|v| v as u64))
    }

    /// Recent commits, newest first.
    pub fn recent_commits(
        &self,
        repo: Option<&str>,
        limit: usize,
    ) -> Result<Vec<(String, String)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "select repo, head_sha from runs where (?1 is null or repo = ?1)
             group by repo, head_sha order by max(received_at) desc limit ?2",
        )?;
        let rows = stmt.query_map(params![repo, limit as i64], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Mark the outcome of a commit as announced; return false when the same outcome was announced before.
    pub fn announce(&self, repo: &str, sha: &str, fingerprint: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let old: Option<String> = conn
            .query_row(
                "select fingerprint from announced where repo = ?1 and head_sha = ?2",
                params![repo, sha],
                |row| row.get(0),
            )
            .optional()?;
        if old.as_deref() == Some(fingerprint) {
            return Ok(false);
        }
        conn.execute(
            "insert into announced (repo, head_sha, fingerprint) values (?1, ?2, ?3)
             on conflict (repo, head_sha) do update set fingerprint = excluded.fingerprint",
            params![repo, sha, fingerprint],
        )?;
        Ok(true)
    }

    pub fn meta(&self, key: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row(
                "select value from meta where key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "insert into meta (key, value) values (?1, ?2) on conflict (key) do update set value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// Delete runs completed before `before` and deliveries received before it.
    pub fn prune(&self, before: u64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "delete from runs where status = 'completed' and updated_at < ?1",
            params![before as i64],
        )?;
        conn.execute(
            "delete from deliveries where received_at < ?1",
            params![before as i64],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(status: &str, attempt: u64, updated_at: u64) -> RunRecord {
        RunRecord {
            repo: "conao3/x".into(),
            run_id: 1,
            run_attempt: attempt,
            head_sha: "abcdef0123456789".into(),
            head_branch: "master".into(),
            workflow: "CI".into(),
            event: "push".into(),
            status: status.into(),
            conclusion: (status == "completed").then(|| "success".into()),
            html_url: "https://github.com/conao3/x/actions/runs/1".into(),
            updated_at,
        }
    }

    #[test]
    fn later_stage_wins_even_when_it_arrives_first() {
        let store = Store::in_memory().unwrap();
        assert!(store.upsert_run(&run("completed", 1, 20), 1).unwrap());
        assert!(!store.upsert_run(&run("in_progress", 1, 10), 2).unwrap());
        let runs = store.runs_for("conao3/x", "abcdef0").unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "completed");
    }

    #[test]
    fn attempts_are_separate_rows() {
        let store = Store::in_memory().unwrap();
        store.upsert_run(&run("completed", 1, 20), 1).unwrap();
        store.upsert_run(&run("requested", 2, 30), 2).unwrap();
        assert_eq!(store.runs_for("conao3/x", "abcdef0").unwrap().len(), 2);
    }

    #[test]
    fn deliveries_and_announcements_are_deduplicated() {
        let store = Store::in_memory().unwrap();
        assert!(store.first_delivery("d1", 1).unwrap());
        assert!(!store.first_delivery("d1", 2).unwrap());
        assert!(store.announce("conao3/x", "abc", "success").unwrap());
        assert!(!store.announce("conao3/x", "abc", "success").unwrap());
        assert!(store.announce("conao3/x", "abc", "failure").unwrap());
    }
}
