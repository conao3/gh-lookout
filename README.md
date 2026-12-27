<p align="center"><img src="docs/assets/banner.png" alt="gh-lookout: Receive GitHub webhooks once and wake waiting agents over WebSocket" width="880"></p>
<p align="center"><strong>Receive GitHub webhooks once and wake waiting agents over WebSocket</strong></p>
<p align="center"><a href="https://crates.io/crates/gh-lookout"><img src="https://img.shields.io/crates/v/gh-lookout" alt="crates.io"></a> <a href="https://github.com/conao3/gh-lookout/releases/latest"><img src="https://img.shields.io/github/v/release/conao3/gh-lookout" alt="Latest release"></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/conao3/gh-lookout" alt="License: Apache-2.0"></a> <a href="https://github.com/conao3/gh-lookout/stargazers"><img src="https://img.shields.io/github/stars/conao3/gh-lookout?style=flat" alt="GitHub stars"></a></p>
<p align="center"><a href="#quick-start">Quick start</a> | <a href="#before-and-after">Before and after</a> | <a href="#commands-and-exit-codes">Commands and exit codes</a> | <a href="#license">License</a></p>
<h1>gh-lookout</h1>

`gh run watch` polls the GitHub REST API every 3 seconds, spending 2,400 requests per hour per agent; three concurrent agents burn 7,200 requests per hour and exhaust GitHub's 5,000/hour limit. `gh-lookout` connects terminals and coding agents to a Cloudflare Workers and Durable Objects relay at `https://gh-lookout.conao3.com` that receives `workflow_run` webhooks once (or shares a single conditional `ETag` poll per commit for external public repositories) and wakes every waiting client over WebSocket. Commit verdicts are evaluated by a Lean 4 verified model in `lean/Lookout/Model.lean`.

## Quick start

Install as a GitHub CLI extension or from crates.io (v0.2.3):

```bash
# GitHub CLI extension
gh extension install conao3/gh-lookout

# Or via Cargo
cargo install gh-lookout
```

Log in once, then wait for CI on the current repository and commit:

```bash
gh lookout login
gh lookout wait
```

Check the current verdict without blocking:

```bash
gh lookout status --head --json
```

## Before and after

| Metric | `gh run watch` | `gh lookout wait` |
| --- | --- | --- |
| Poll interval | Every 3 seconds per client | Event-driven WebSocket wake |
| 1 waiting agent | 2,400 GitHub API req/hr | 0 client polls (webhook once) |
| 3 concurrent agents | 7,200 GitHub API req/hr (hits 5,000/hr cap) | 0 client polls (all 3 wake from one event) |
| External public repos | Independent polling per client | Single shared conditional `ETag` poll per commit |
| Verdict logic | Ad-hoc client checks | Lean 4 verified model (`lean/Lookout/Model.lean`) |

## Commands and exit codes

### Commands

```bash
gh lookout login [--url URL] [--with-token] [--label NAME]
gh lookout wait [OWNER/REPO] [SHA] [--timeout 1800] [--json]
gh lookout status [OWNER/REPO] [SHA] [--head] [--json]
```

- `login`: authenticate with the relay (defaults to `https://gh-lookout.conao3.com`) and store credentials.
- `wait`: subscribe over WebSocket until the commit reaches a terminal CI verdict or `--timeout` seconds elapse.
- `status`: fetch the current commit verdict immediately; pass `--head` to query the default branch head or `--json` for machine-readable output.

### Exit codes (`wait`)

| Code | Verdict |
| --- | --- |
| `0` | Succeeded |
| `1` | Failed |
| `2` | Timed out or still pending |
| `3` | No CI configured for the commit |
| `4` | Client or relay error |
| `5` | Action required (for example, manual workflow approval) |

### Configuration

`gh lookout login` writes `~/.config/gh-lookout/config.toml`. You can override settings per invocation with environment variables:

```bash
export GH_LOOKOUT_URL="https://gh-lookout.conao3.com"
export GH_LOOKOUT_TOKEN="..."
```

## License

Licensed under the [Apache License 2.0](LICENSE).
