use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use tokio::sync::watch;

use crate::config::PollConfig;
use crate::engine::Engine;
use crate::store::RunRecord;

const MAX_ETAG_CACHE: usize = 256;
const ETAG_CACHE_TTL: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PollResponse {
    NotModified,
    Runs {
        runs: Vec<RunRecord>,
        etag: Option<String>,
    },
}

pub type PollFuture<'a> = Pin<Box<dyn Future<Output = Result<PollResponse>> + Send + 'a>>;
pub type ResolveShaFuture<'a> = Pin<Box<dyn Future<Output = Result<Option<String>>> + Send + 'a>>;

pub trait RunFetcher: Send + Sync {
    fn resolve_sha<'a>(&'a self, _repo: &'a str, _sha: &'a str) -> ResolveShaFuture<'a> {
        Box::pin(async { Ok(None) })
    }

    fn fetch_runs<'a>(
        &'a self,
        repo: &'a str,
        head_sha: &'a str,
        etag: Option<&'a str>,
    ) -> PollFuture<'a>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PollSchedule {
    pub initial: Duration,
    pub max: Duration,
}

impl PollSchedule {
    pub fn new(initial: Duration, max: Duration) -> Self {
        let initial = initial.max(Duration::from_millis(1));
        let max = max.max(initial);
        Self { initial, max }
    }

    pub fn next_interval(&self, current: Duration) -> Duration {
        current.saturating_mul(2).min(self.max).max(self.initial)
    }
}

impl From<&PollConfig> for PollSchedule {
    fn from(config: &PollConfig) -> Self {
        let initial = Duration::from_secs(config.initial_interval_seconds.max(1));
        let max = Duration::from_secs(config.max_interval_seconds.max(1)).max(initial);
        Self { initial, max }
    }
}

type PollKey = (String, String);

struct ActivePoll {
    waiters: usize,
    stop: watch::Sender<bool>,
}

#[derive(Clone)]
struct CachedPoll {
    etag: Option<String>,
    full_sha: Option<String>,
    last_poll_at: Instant,
    interval: Duration,
}

struct PollerState {
    active: BTreeMap<PollKey, ActivePoll>,
    cache: BTreeMap<PollKey, CachedPoll>,
}

pub struct Poller {
    fetcher: Arc<dyn RunFetcher>,
    schedule: PollSchedule,
    state: Mutex<PollerState>,
}

pub struct PollGuard {
    poller: Arc<Poller>,
    key: PollKey,
}

impl Drop for PollGuard {
    fn drop(&mut self) {
        let mut state = self.poller.state.lock().unwrap();
        if let Some(entry) = state.active.get_mut(&self.key) {
            entry.waiters = entry.waiters.saturating_sub(1);
            if entry.waiters == 0 {
                let entry = state.active.remove(&self.key).expect("present");
                let _ = entry.stop.send(true);
            }
        }
    }
}

fn poll_key(repo: &str, sha: &str) -> PollKey {
    (repo.to_ascii_lowercase(), sha.to_ascii_lowercase())
}

fn is_full_sha(sha: &str) -> bool {
    sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Poller {
    pub fn new(fetcher: Arc<dyn RunFetcher>, schedule: PollSchedule) -> Arc<Self> {
        Arc::new(Self {
            fetcher,
            schedule,
            state: Mutex::new(PollerState {
                active: BTreeMap::new(),
                cache: BTreeMap::new(),
            }),
        })
    }

    pub fn active_count(&self) -> usize {
        self.state.lock().unwrap().active.len()
    }

    /// Ensure one polling task is running for `(repo, sha)` until all guards drop.
    pub fn subscribe(self: &Arc<Self>, engine: Arc<Engine>, repo: &str, sha: &str) -> PollGuard {
        let requested = poll_key(repo, sha);
        let (key, spawn) = {
            let mut state = self.state.lock().unwrap();
            let matching_key = state
                .active
                .keys()
                .find(|(r, s)| {
                    r == &requested.0
                        && (s.starts_with(&requested.1) || requested.1.starts_with(s.as_str()))
                })
                .cloned();
            if let Some(existing_key) = matching_key {
                let entry = state.active.get_mut(&existing_key).expect("present");
                entry.waiters += 1;
                (existing_key, None)
            } else {
                let (tx, rx) = watch::channel(false);
                state.active.insert(
                    requested.clone(),
                    ActivePoll {
                        waiters: 1,
                        stop: tx,
                    },
                );
                (requested, Some(rx))
            }
        };
        if let Some(stop_rx) = spawn {
            let poller = Arc::clone(self);
            let repo = repo.to_string();
            let sha = sha.to_string();
            let task_key = key.clone();
            tokio::spawn(async move {
                poller.poll_loop(engine, task_key, repo, sha, stop_rx).await;
            });
        }
        PollGuard {
            poller: Arc::clone(self),
            key,
        }
    }

    /// Perform one conditional poll to refresh a non-terminal state (such as `action_required`).
    pub async fn refresh_once(self: &Arc<Self>, engine: &Arc<Engine>, repo: &str, sha: &str) {
        let key = poll_key(repo, sha);
        let _ = self.poll_once(engine, &key, repo, sha).await;
    }

    async fn poll_loop(
        self: Arc<Self>,
        engine: Arc<Engine>,
        key: PollKey,
        repo: String,
        sha: String,
        mut stop_rx: watch::Receiver<bool>,
    ) {
        if let Some(delay) = self.initial_delay(&key) {
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = stop_rx.changed() => return,
            }
        }
        loop {
            if *stop_rx.borrow() || engine.is_webhook_repo(&repo).unwrap_or(false) {
                return;
            }
            let wait = self.poll_once(&engine, &key, &repo, &sha).await;
            if *stop_rx.borrow() || engine.is_webhook_repo(&repo).unwrap_or(false) {
                return;
            }
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = stop_rx.changed() => return,
            }
        }
    }

    fn initial_delay(&self, key: &PollKey) -> Option<Duration> {
        let state = self.state.lock().unwrap();
        let cached = state.cache.get(key)?;
        let elapsed = cached.last_poll_at.elapsed();
        if elapsed >= ETAG_CACHE_TTL {
            return None;
        }
        cached.interval.checked_sub(elapsed)
    }

    fn load_cached(&self, key: &PollKey) -> Option<CachedPoll> {
        let state = self.state.lock().unwrap();
        let cached = state.cache.get(key)?;
        if cached.last_poll_at.elapsed() >= ETAG_CACHE_TTL {
            return None;
        }
        Some(cached.clone())
    }

    fn save_cached(&self, key: PollKey, entry: CachedPoll) {
        let mut state = self.state.lock().unwrap();
        let now = Instant::now();
        state.cache.retain(|_, cached| {
            now.saturating_duration_since(cached.last_poll_at) < ETAG_CACHE_TTL
        });
        if !state.cache.contains_key(&key)
            && state.cache.len() >= MAX_ETAG_CACHE
            && let Some(oldest_key) = state
                .cache
                .iter()
                .min_by_key(|(_, cached)| cached.last_poll_at)
                .map(|(k, _)| k.clone())
        {
            state.cache.remove(&oldest_key);
        }
        state.cache.insert(key, entry);
    }

    async fn poll_once(
        self: &Arc<Self>,
        engine: &Arc<Engine>,
        key: &PollKey,
        repo: &str,
        sha: &str,
    ) -> Duration {
        let cached = self.load_cached(key);
        let first_poll = cached.is_none();
        let mut etag = cached.as_ref().and_then(|c| c.etag.clone());
        let mut full_sha = cached.as_ref().and_then(|c| c.full_sha.clone());
        let current_interval = cached
            .as_ref()
            .map_or(self.schedule.initial, |c| c.interval);

        if full_sha.is_none() && !is_full_sha(sha) {
            match self.fetcher.resolve_sha(repo, sha).await {
                Ok(Some(resolved)) => full_sha = Some(resolved),
                Ok(None) => {}
                Err(err) => {
                    tracing::debug!(%repo, %sha, "resolving short commit SHA failed: {err:#}");
                }
            }
        }
        let query_sha = full_sha.as_deref().unwrap_or(sha);

        let next_interval = match self
            .fetcher
            .fetch_runs(repo, query_sha, etag.as_deref())
            .await
        {
            Ok(PollResponse::NotModified) => {
                if first_poll {
                    self.schedule.initial
                } else {
                    self.schedule.next_interval(current_interval)
                }
            }
            Ok(PollResponse::Runs {
                runs,
                etag: new_etag,
            }) => {
                if new_etag.is_some() {
                    etag = new_etag;
                }
                let mut changed = false;
                for run in runs {
                    match engine.ingest(run).await {
                        Ok(updated) => changed |= updated,
                        Err(err) => {
                            tracing::warn!(%repo, %sha, "ingesting polled run failed: {err:#}");
                        }
                    }
                }
                if first_poll || changed {
                    self.schedule.initial
                } else {
                    self.schedule.next_interval(current_interval)
                }
            }
            Err(err) => {
                tracing::warn!(%repo, %sha, "polling workflow runs failed: {err:#}");
                if first_poll {
                    self.schedule.initial
                } else {
                    self.schedule.next_interval(current_interval)
                }
            }
        };

        self.save_cached(
            key.clone(),
            CachedPoll {
                etag,
                full_sha,
                last_poll_at: Instant::now(),
                interval: next_interval,
            },
        );
        next_interval
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_from_initial_to_max() {
        let schedule = PollSchedule::from(&PollConfig::default());
        assert_eq!(schedule.initial, Duration::from_secs(15));
        assert_eq!(schedule.max, Duration::from_secs(60));
        let second = schedule.next_interval(schedule.initial);
        assert_eq!(second, Duration::from_secs(30));
        let third = schedule.next_interval(second);
        assert_eq!(third, Duration::from_secs(60));
        let fourth = schedule.next_interval(third);
        assert_eq!(fourth, Duration::from_secs(60));
    }
}
