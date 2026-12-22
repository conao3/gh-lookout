use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use url::Url;

const DEFAULT_URL: &str = "https://gh-lookout.conao3.com";

#[derive(Default, Deserialize, Serialize)]
pub struct Config {
    pub url: Option<String>,
    pub token: Option<String>,
}

pub fn path() -> Result<PathBuf> {
    let root = env::var_os("XDG_CONFIG_HOME")
        .filter(|path| Path::new(path).is_absolute())
        .map(PathBuf::from)
        .or_else(|| env::home_dir().map(|home| home.join(".config")))
        .context("cannot find the configuration directory")?;
    Ok(root.join("gh-lookout/config.toml"))
}

impl Config {
    pub fn load() -> Result<Self> {
        let path = path()?;
        match fs::read_to_string(&path) {
            Ok(text) => toml::from_str(&text).context("invalid gh-lookout configuration"),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(err) => Err(err).with_context(|| format!("reading {}", path.display())),
        }
    }

    pub fn load_for_login() -> Result<Self> {
        let path = path()?;
        match fs::read_to_string(&path) {
            Ok(text) => Ok(toml::from_str(&text).unwrap_or_default()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(err) => Err(err).with_context(|| format!("reading {}", path.display())),
        }
    }

    pub fn url(&self, explicit: Option<String>) -> Result<Url> {
        let value = explicit
            .filter(|value| !value.trim().is_empty())
            .or_else(|| {
                env::var("GH_LOOKOUT_URL")
                    .ok()
                    .filter(|value| !value.trim().is_empty())
            })
            .or_else(|| self.url.clone().filter(|value| !value.trim().is_empty()));
        let url =
            Url::parse(value.as_deref().unwrap_or(DEFAULT_URL)).context("invalid Lookout URL")?;
        ensure!(
            matches!(url.scheme(), "https" | "http")
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none(),
            "Lookout URL must be an HTTP or HTTPS URL without credentials"
        );
        Ok(url)
    }

    pub fn token(self) -> Result<String> {
        env::var("GH_LOOKOUT_TOKEN")
            .ok()
            .filter(|token| !token.is_empty())
            .or(self.token)
            .filter(|token| !token.is_empty())
            .context("run `gh lookout login` or set GH_LOOKOUT_TOKEN")
    }

    pub fn save(self) -> Result<()> {
        let path = path()?;
        let dir = path.parent().context("missing configuration directory")?;
        fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.as_file()
                .set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(toml::to_string(&self)?.as_bytes())?;
        file.flush()?;
        file.as_file().sync_all()?;
        file.persist(path)?;
        Ok(())
    }
}
