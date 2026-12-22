![gh-lookout](docs/assets/banner.png)

# gh-lookout

`gh run watch` polls GitHub for a workflow run and its jobs every 3 seconds ([source](https://github.com/cli/cli/blob/v2.105.0/pkg/cmd/run/watch/watch.go#L231-L241)): **2,400 REST API requests per hour** for each waiting agent. Three agents waiting concurrently make **7,200 requests per hour**, exceeding GitHub's [5,000-request hourly limit](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) and causing every `gh` command on your account to fail until the hour resets.

Run one command inside your Git checkout after pushing:

```sh
gh lookout wait
```

The hosted Cloudflare Workers and Durable Objects relay at [gh-lookout.conao3.com](https://gh-lookout.conao3.com) receives GitHub `workflow_run` webhooks once (or shares one conditional `ETag` poll per commit for external public repositories), evaluates the commit verdict with a Lean 4 verified model, and wakes every waiting terminal over WebSocket the moment CI settles:

```text
# Before: 2,400 REST requests/hour per agent (7,200/hour across 3 concurrent agents)
$ gh run watch
gh: API rate limit exceeded for user ID ... (HTTP 403)

# After: 0 GitHub API requests from your machine, woken over WebSocket
$ git push
$ gh lookout wait
conao3/gh-lookout f5c4255 success
  CI success https://github.com/conao3/gh-lookout/actions/runs/46111336090
  Release success https://github.com/conao3/gh-lookout/actions/runs/46111652418
$ echo $?
0
```

![gh-lookout landing page](docs/assets/web-home.png)

*Landing page at [gh-lookout.conao3.com](https://gh-lookout.conao3.com) (sample data, light theme).*

## Get started

```sh
gh extension install conao3/gh-lookout
gh lookout login
gh lookout wait
```

For the standalone binary, run `cargo install gh-lookout` and invoke `gh-lookout` in place of `gh lookout`.

| Repository | GitHub App | Delivery and access check |
| --- | --- | --- |
| Public (external OSS) | Optional | Shared singleflight `ETag` (`304 Not Modified`) polling per commit; stops when all waiting terminals disconnect |
| Public or private | [Install `gh-lookout`](https://github.com/apps/gh-lookout/installations/new) | Event-driven `workflow_run` webhooks; private repositories require verified GitHub read access |

## Commands

- `gh lookout login [--url URL] [--label NAME] [--with-token]` starts a device sign-in flow and prints a direct verification URL and confirmation code. Pass `--with-token` to read a CLI token from standard input.
- `gh lookout wait [[OWNER/REPO] SHA] [--timeout 1800] [--json]` waits over WebSocket until all workflow runs on the commit settle and exits with the commit's verdict. Accepts a full 40-character SHA or a 7 to 40 hex-character prefix. Run `gh lookout wait` inside a Git checkout to resolve `origin` and `HEAD` automatically, or `gh lookout wait <SHA>` to resolve `origin` for a specific commit.
- `gh lookout status [OWNER/REPO [SHA]] [--head] [--json]` prints recent cached commits across your watched owners, a specific repository or commit, or the current Git checkout (`--head`). `status` reads cached relay state and always exits `0` when the query succeeds; use `wait` to watch a commit and exit on its verdict.

| `wait` exit code | Result |
| --- | --- |
| `0` | Succeeded |
| `1` | Failed |
| `2` | Timed out or pending |
| `3` | No CI |
| `4` | Error |
| `5` | Action required (workflow approval needed) |

## Account and quota

![gh-lookout account page](docs/assets/web-account.png)

*Account dashboard at [gh-lookout.conao3.com/account](https://gh-lookout.conao3.com/account) (sample `octocat` data, light theme).*

Each GitHub account receives immediate results for the first 500 completed runs per week (resetting Monday at 00:00 UTC). Additional results arrive 10 minutes after completion until the weekly reset. [GitHub Sponsors](https://github.com/sponsors/conao3) receive immediate delivery at every volume.

Sign in at [gh-lookout.conao3.com/account](https://gh-lookout.conao3.com/account) to check weekly usage, issue or revoke up to 20 hashed named CLI tokens, or disconnect your GitHub authorization.

## Configuration

The CLI connects to [gh-lookout.conao3.com](https://gh-lookout.conao3.com) by default and stores `url` and `token` in `~/.config/gh-lookout/config.toml` (or `$XDG_CONFIG_HOME/gh-lookout/config.toml`) with mode `0600`. Non-empty `GH_LOOKOUT_URL` and `GH_LOOKOUT_TOKEN` environment variables override the saved values.

## Name

The name comes from the lookout in a ship's crow's nest, watching the horizon and calling out when something arrives.

## Development

```sh
nix develop --command make check
nix develop --command make audit
nix build
```

`make check` verifies formatting, Rust lints and tests, Lean 4 proof hygiene, generated TypeScript synchronization, Relay checks and tests, and the Worker deployment bundle. `make audit` runs theorem mutation testing on the Lean verdict model (see [AGENTS.md](AGENTS.md) for architecture and theorem details).

After editing `lean/Lookout/Model.lean`, regenerate the TypeScript module used by the Worker:

```sh
nix develop --command sh -c 'lake -d lean build --wfail && \
  lake -d lean env leanfran --lang typescript module generate \
    --module-name Lookout.Model --output-file relay/src/_lean/Lookout/Model.ts'
```

## Release

From `master`, run `gh workflow run release.yml --ref master -f version_bump=patch` to publish the crate and attach the extension binaries to the GitHub Release.
