use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    #[serde(default)]
    pub server: ServerConfig,
    pub github: Option<GithubConfig>,
    pub relay: Option<RelayConfig>,
    pub client: Option<ClientConfig>,
    #[serde(default)]
    pub wait: WaitConfig,
    #[serde(default)]
    pub poll: PollConfig,
    #[serde(default, rename = "hook")]
    pub hooks: Vec<Hook>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerConfig {
    #[serde(default = "default_listen")]
    pub listen: SocketAddr,
    #[serde(default = "default_socket")]
    pub socket: PathBuf,
    #[serde(default = "default_database")]
    pub database: PathBuf,
    /// Address that answers `wait` and `status` over HTTP, for clients on other hosts.
    pub api_listen: Option<SocketAddr>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            api_listen: None,
            listen: default_listen(),
            socket: default_socket(),
            database: default_database(),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GithubConfig {
    pub webhook_secret_file: PathBuf,
    #[serde(default = "default_api_url")]
    pub api_url: String,
    #[serde(default = "default_token_command")]
    pub token_command: Vec<String>,
    #[serde(default)]
    pub webhook_owners: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClientConfig {
    /// Base URL of a daemon's `api_listen`; when set, `wait` and `status` ask it over HTTP.
    pub url: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RelayConfig {
    pub secret_file: PathBuf,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WaitConfig {
    #[serde(default = "default_settle")]
    pub settle_seconds: u64,
    #[serde(default = "default_no_ci")]
    pub no_ci_seconds: u64,
}

impl Default for WaitConfig {
    fn default() -> Self {
        Self {
            settle_seconds: default_settle(),
            no_ci_seconds: default_no_ci(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PollConfig {
    #[serde(default = "default_poll_enabled")]
    pub enabled: bool,
    #[serde(default = "default_poll_initial_interval")]
    pub initial_interval_seconds: u64,
    #[serde(default = "default_poll_max_interval")]
    pub max_interval_seconds: u64,
}

impl Default for PollConfig {
    fn default() -> Self {
        Self {
            enabled: default_poll_enabled(),
            initial_interval_seconds: default_poll_initial_interval(),
            max_interval_seconds: default_poll_max_interval(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Hook {
    pub when: When,
    pub run: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct When {
    pub event: HookEvent,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub workflow: Option<String>,
    #[serde(default)]
    pub conclusion: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookEvent {
    RunCompleted,
    CommitCompleted,
}

impl HookEvent {
    pub fn as_str(self) -> &'static str {
        match self {
            HookEvent::RunCompleted => "run_completed",
            HookEvent::CommitCompleted => "commit_completed",
        }
    }
}

fn default_listen() -> SocketAddr {
    "127.0.0.1:8765".parse().expect("valid address")
}

fn runtime_dir() -> PathBuf {
    use std::os::unix::fs::MetadataExt;
    std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            let uid = std::fs::metadata("/proc/self").ok()?.uid();
            let dir = PathBuf::from(format!("/run/user/{uid}"));
            dir.is_dir().then_some(dir)
        })
        .unwrap_or_else(std::env::temp_dir)
}

fn default_socket() -> PathBuf {
    runtime_dir().join("gh-lookout.sock")
}

fn state_dir() -> PathBuf {
    std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/state")))
        .unwrap_or_else(std::env::temp_dir)
        .join("gh-lookout")
}

fn default_database() -> PathBuf {
    state_dir().join("state.sqlite3")
}

fn default_api_url() -> String {
    "https://api.github.com".into()
}

fn default_token_command() -> Vec<String> {
    vec!["gh".into(), "auth".into(), "token".into()]
}

fn default_settle() -> u64 {
    30
}

fn default_no_ci() -> u64 {
    120
}

fn default_poll_enabled() -> bool {
    true
}

fn default_poll_initial_interval() -> u64 {
    15
}

fn default_poll_max_interval() -> u64 {
    60
}

pub fn default_path() -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
        .unwrap_or_else(|| PathBuf::from("."))
        .join("gh-lookout/config.toml")
}

pub fn load(path: &Path) -> Result<Config> {
    let text =
        std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    toml::from_str(&text).with_context(|| format!("parsing {}", path.display()))
}

pub fn read_secret(path: &Path) -> Result<Vec<u8>> {
    let text =
        std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
    let secret = text.trim_end_matches(['\n', '\r']);
    anyhow::ensure!(!secret.is_empty(), "{} is empty", path.display());
    Ok(secret.as_bytes().to_vec())
}

/// Where the client commands send their requests.
pub enum Endpoint {
    Socket(PathBuf),
    Http(String),
}

/// The endpoint for the client commands; the default socket when no configuration file exists.
pub fn client_endpoint(path: &Path) -> Endpoint {
    match load(path) {
        Ok(Config {
            client: Some(client),
            ..
        }) => Endpoint::Http(client.url.trim_end_matches('/').to_string()),
        Ok(config) => Endpoint::Socket(config.server.socket),
        Err(_) => Endpoint::Socket(default_socket()),
    }
}
