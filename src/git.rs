use std::process::Command;

use anyhow::{Context, Result, ensure};
use url::Url;

pub fn head() -> Result<(String, String)> {
    let remote = git(&["remote", "get-url", "origin"])
        .context("could not read Git origin; run inside a Git checkout or pass OWNER/REPO SHA")?;
    let repo = github_repo(&remote)
        .context("Git origin is not a github.com repository; pass OWNER/REPO SHA")?;
    let sha = git(&["rev-parse", "--verify", "HEAD"])
        .context("could not resolve Git HEAD; pass OWNER/REPO SHA")?;
    ensure!(
        sha.len() == 40 && sha.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "Git HEAD is not a 40-digit SHA; pass OWNER/REPO SHA"
    );
    Ok((repo, sha))
}

fn git(args: &[&str]) -> Result<String> {
    let output = Command::new("git")
        .args(args)
        .output()
        .context("running git")?;
    ensure!(output.status.success(), "git {} failed", args.join(" "));
    Ok(String::from_utf8(output.stdout)?.trim_end().to_owned())
}

fn github_repo(remote: &str) -> Option<String> {
    let path = if let Ok(url) = Url::parse(remote)
        && url.has_host()
    {
        match (
            url.scheme(),
            url.host_str()?.to_ascii_lowercase().as_str(),
            url.port(),
        ) {
            ("https", "github.com", None)
            | ("ssh", "github.com", None | Some(22))
            | ("ssh", "ssh.github.com", Some(443)) => {}
            _ => return None,
        }
        if url.query().is_some() || url.fragment().is_some() {
            return None;
        }
        url.path()
            .strip_prefix('/')?
            .trim_end_matches('/')
            .to_owned()
    } else {
        let (host, path) = remote.split_once(':')?;
        let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
        if !host.eq_ignore_ascii_case("github.com") {
            return None;
        }
        path.trim_end_matches('/').to_owned()
    };
    let (owner, repo) = path.split_once('/')?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    if owner.is_empty()
        || owner.len() > 39
        || !owner
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        || matches!(repo, "" | "." | "..")
        || repo.len() > 100
        || !repo
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

#[cfg(test)]
mod tests {
    use super::github_repo;

    #[test]
    fn understands_github_origin_urls_without_exposing_credentials() {
        for remote in [
            "https://github.com/Example/Project.git",
            "https://user:password@github.com/Example/Project.git",
            "git@github.com:Example/Project.git",
            "ssh://git@GitHub.com/Example/Project.git",
            "ssh://git@ssh.github.com:443/Example/Project.git",
        ] {
            assert_eq!(github_repo(remote).as_deref(), Some("Example/Project"));
        }
        for remote in [
            "https://github.com.example.org/Example/Project.git",
            "https://github.com@example.org/Example/Project.git",
            "ssh://git@github.com:4567/Example/Project.git",
            "git@host:Example/Project.git",
            "/tmp/Example/Project.git",
            "https://github.com/Example/Project/extra.git",
            "https://github.com/Example/Project.git?foo=bar",
        ] {
            assert_eq!(github_repo(remote), None);
        }
    }
}
