<p align="center">
  <img src="docs/assets/banner.png" alt="gh-lookout: receive GitHub webhooks once and wake the agents waiting for CI" width="880">
</p>

<p align="center"><strong>Receive GitHub webhooks once and wake the agents waiting for CI</strong></p>

<p align="center">
  <a href="https://github.com/conao3/gh-lookout/releases/latest"><img src="https://img.shields.io/github/v/release/conao3/gh-lookout" alt="Latest release"></a>
  <a href="https://github.com/conao3/gh-lookout/actions/workflows/ci.yml"><img src="https://github.com/conao3/gh-lookout/actions/workflows/ci.yml/badge.svg?branch=master" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/conao3/gh-lookout" alt="License: Apache-2.0"></a>
  <a href="Cargo.toml"><img src="https://img.shields.io/badge/Rust-2024_edition-orange" alt="Rust 2024 edition"></a>
  <a href="lean-toolchain"><img src="https://img.shields.io/badge/Lean-v4.35.0-blue" alt="Lean v4.35.0"></a>
  <a href="https://github.com/conao3/gh-lookout/stargazers"><img src="https://img.shields.io/github/stars/conao3/gh-lookout?style=flat" alt="GitHub stars"></a>
</p>

<p align="center">
  <a href="#install">Install</a> |
  <a href="#set-up">Set up</a> |
  <a href="#hosted-relay">Hosted relay</a> |
  <a href="#configuration">Configuration</a> |
  <a href="#usage">Usage</a> |
  <a href="#development">Development</a> |
  <a href="https://github.com/conao3/gh-lookout/releases">Releases</a>
</p>

# gh-lookout

Agents that wait for CI with `gh run watch` use up your GitHub API limit. `gh run watch` fetches the run and its jobs every 3 seconds ([source](https://github.com/cli/cli/blob/v2.105.0/pkg/cmd/run/watch/watch.go#L231-L241)), which is 2,400 requests an hour for each waiting agent. Three agents waiting at once pass the [5,000-an-hour limit](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), and then every `gh` command fails until the hour resets.

gh-lookout lets GitHub tell you instead. One daemon (`gh lookout serve`) receives the `workflow_run` webhooks of a GitHub App, keeps the CI state of each commit, and runs the commands you configure. Agents wait on the daemon with `gh lookout wait`, so waiting makes no GitHub API requests.

The daemon calls the GitHub API on startup (to fetch workflow runs that finished while it was stopped) and as an automatic fallback when `gh lookout wait` targets a repository without the GitHub App installed (for example, an external OSS repository). Fallback polling runs at most one poller per `(repo, sha)` across all waiting clients, uses `ETag` / `If-None-Match` (`304 Not Modified`) with exponential backoff (`15s → 30s → 60s`), and stops as soon as all waiters finish or disconnect. Repositories under webhook-managed owners (configured via `github.webhook_owners` or learned from received webhooks) continue waiting on webhooks without polling.

The `gh-` prefix makes it a GitHub CLI extension, and `lookout` names the watcher that receives webhooks once and wakes waiting agents, so commands read as `gh lookout serve` and `gh lookout wait`.

## Install

gh-lookout is a [GitHub CLI](https://cli.github.com/) extension.

```sh
gh extension install conao3/gh-lookout
```

With Nix:

```sh
nix run github:conao3/gh-lookout -- --help
```

## Set up

1. Create a GitHub App (Settings → Developer settings → GitHub Apps → New GitHub App):
   - Webhook URL: the public URL of the daemon, ending in `/github` (for example `https://<machine>.<tailnet>.ts.net:10000/github` with Tailscale Funnel).
   - Webhook secret: a random string; save it to a file readable only by you.
   - Repository permissions: Actions (read-only), Metadata (read-only).
   - Subscribe to events: Workflow run.
2. Install the App on the accounts and organizations whose repositories you want to watch.
3. Write `~/.config/gh-lookout/config.toml` (see below) and run `gh lookout serve`.
4. Make the daemon reachable from GitHub. With Tailscale Funnel: `tailscale funnel --https=10000 --bg http://127.0.0.1:8765`.

## Hosted relay

Instead of creating your own GitHub App, you can use the relay at <https://lookout.conao3.com>. GitHub sends each workflow webhook once, and the relay forwards it with a signed `POST /relay` to subscribed members who have repository read access.

1. Install the [gh-lookout GitHub App](https://github.com/apps/gh-lookout/installations/new) on the repositories to watch.
2. Run `gh lookout serve` and make it reachable over HTTPS (for example `tailscale funnel --https=10000 --bg http://127.0.0.1:8765`).
3. Sign in at <https://lookout.conao3.com/account>, save `https://<host>/relay` as your daemon endpoint, and save the secret shown once. The same secret signs deliveries for all your subscriptions:

   ```toml
   [relay]
   secret_file = "/home/you/.config/gh-lookout/relay-secret"
   ```

4. Restart the daemon and press "Send a test delivery". Once your daemon answers, subscribe to the installations you want to follow.

The account page shows this week's count, whether deliveries are delayed, your last 50 deliveries, and whether your daemon answered. All subscriptions under your GitHub account share 500 completed runs a week without delay; after that, deliveries arrive 10 minutes late until the week ends (Monday 00:00 UTC). [Sponsors](https://github.com/sponsors/conao3) are never delayed.

## Configuration

```toml
[server]
listen = "127.0.0.1:8765"                      # where GitHub's webhooks arrive (POST /github)
# socket = "$XDG_RUNTIME_DIR/gh-lookout.sock"  # where `wait` and `status` connect
# database = "~/.local/state/gh-lookout/state.sqlite3"
# api_listen = "127.0.0.1:8768"               # answer `wait` and `status` over HTTP for other hosts

[github]
webhook_secret_file = "/run/secrets/gh-lookout-webhook-secret"
# token_command = ["gh", "auth", "token"]      # token for startup catch-up and external fallback polling
# webhook_owners = ["conao3", "sancode-org"]   # owners that receive webhooks (also learned automatically from deliveries)

[wait]
# settle_seconds = 30   # a commit is done when no run started for this long after the last one finished
# no_ci_seconds = 120   # a commit with no run at all after this long has no CI

[poll]
# enabled = true                # fall back to polling for repos without webhook coverage
# initial_interval_seconds = 15 # initial interval before exponential backoff
# max_interval_seconds = 60     # maximum backoff interval

[[hook]]
when = { event = "commit_completed" }
run = ["agmsg", "send", "{repo} {sha_short} {conclusion} {url}"]

[[hook]]
when = { event = "run_completed", conclusion = ["failure", "timed_out"], repo = "conao3/*" }
run = ["notify-send", "{repo}: {workflow} failed", "{url}"]
```

A hook runs its command, without a shell, when its `when` matches:

| Key | Matches |
|---|---|
| `event` | `run_completed` (one workflow run finished) or `commit_completed` (every workflow run of a commit finished) |
| `repo` | `owner/repo`, `owner/*` or `*` |
| `branch`, `workflow` | exact name |
| `conclusion` | any of the listed conclusions; an empty list matches all |

gh-lookout replaces `{event}`, `{repo}`, `{sha}`, `{sha_short}`, `{branch}`, `{workflow}`, `{conclusion}` and `{url}` in the command with their values, and puts the same values in the environment as `LOOKOUT_EVENT`, `LOOKOUT_REPO` and so on. For `commit_completed`, `{conclusion}` is `success` or `failure`, and `{workflow}` and `{url}` are those of a failed run, if any.

### Other hosts

Run the daemon on one host and set `api_listen` there. Make that address reachable from your other hosts only (for example `tailscale serve --https=8768 --bg http://127.0.0.1:8768`, which serves the tailnet), and point the other hosts' `config.toml` at it:

```toml
[client]
url = "https://<machine>.<tailnet>.ts.net:8768"
```

`gh lookout wait` and `gh lookout status` on those hosts then ask that daemon. The HTTP API has no authentication of its own; keep it off the public internet.

## Usage

```sh
gh lookout wait conao3/gh-lookout "$(git rev-parse HEAD)"
gh lookout status
gh lookout status conao3/gh-lookout
```

`gh lookout wait` exits with 0 when every workflow run of the commit succeeded, 1 when one failed, 2 on timeout (`--timeout`, 1800 seconds by default), 3 when the commit has no CI, 4 on error, and 5 when a workflow run is waiting for maintainer approval (`action_required`). `--json` prints the runs as JSON.

## Development

`src/model.rs` holds the decisions (which attempts of a run count, when a commit's CI is finished, whether a hook matches) as Lean code with proofs, and [leanfran](https://github.com/conao3/lean-leanfran) turns that code into Rust. `audit/` checks with [leanassay](https://github.com/conao3/lean-leanassay) that the theorems reject broken versions of these functions; run `make audit` after changing them.

```sh
nix develop --command make check
nix develop --command make audit
```

## Release

`gh workflow run release.yml --ref master -f version_bump=patch` bumps the version, tags it, builds `gh-lookout-linux-amd64`, `gh-lookout-linux-arm64` and `gh-lookout-darwin-arm64`, and attaches them to a GitHub Release, which `gh extension install conao3/gh-lookout` downloads.

## License

Apache-2.0
