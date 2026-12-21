# gh-lookout

Wait for a commit's GitHub Actions result from your terminal without running a local daemon or polling GitHub from your machine.

`gh-lookout.conao3.com` receives `workflow_run` webhooks for repositories with the `gh-lookout` GitHub App installed, shares conditional `ETag` (`304 Not Modified`) polling for external public repositories without the App, and wakes every `gh lookout wait` over WebSocket.

## Get started

```sh
gh extension install conao3/gh-lookout
gh lookout login
gh lookout wait OWNER/REPO SHA
```

For the standalone CLI, run `cargo install gh-lookout` and use `gh-lookout` in place of `gh lookout` in the examples.

Install the [gh-lookout GitHub App](https://github.com/apps/gh-lookout/installations/new) for private repositories and zero-API webhook updates. Lookout verifies your GitHub read access before returning results for any private repository.

## Commands

- `gh lookout login [--url URL] [--label NAME]` starts a device sign-in flow and prints a code to approve in your browser. Pass `--with-token` to read a CLI token from standard input. Create or revoke tokens on your [account page](https://gh-lookout.conao3.com/account).
- `gh lookout wait [OWNER/REPO SHA] [--timeout 1800] [--json]` waits until all workflow runs on the commit settle and exits with the commit's verdict. Accepts a full 40-character SHA or a prefix of at least 7 hexadecimal characters. With neither argument, it uses the current Git repository's GitHub `origin` and `HEAD`.
- `gh lookout status [OWNER/REPO [SHA]] [--json]` shows recent commits across your watched owners, or the state of one repository or commit. Use `gh lookout status --head [--json]` to show the status of the current Git repository's GitHub `origin` and `HEAD`. This reads the relay's cached status; use `wait` to start watching a commit.

| `wait` exit code | Result |
| --- | --- |
| `0` | Succeeded |
| `1` | Failed |
| `2` | Timed out or pending |
| `3` | No CI |
| `4` | Error |
| `5` | Action required (workflow approval needed) |

## Configuration

The CLI connects to [gh-lookout.conao3.com](https://gh-lookout.conao3.com) by default and stores `url` and `token` in `~/.config/gh-lookout/config.toml` (or `$XDG_CONFIG_HOME/gh-lookout/config.toml`) with mode `0600`. Set `GH_LOOKOUT_URL` or `GH_LOOKOUT_TOKEN` to override the saved values.

## Quota

Each GitHub account gets immediate results for the first 500 completed runs per week (resetting Monday at 00:00 UTC). Additional results are delayed by 10 minutes. [GitHub Sponsors](https://github.com/sponsors/conao3) have no delay.

## Name

The name comes from the lookout in a ship's crow's nest, watching the horizon and calling out when something arrives.

## Development

```sh
nix develop --command make check
nix develop --command make audit
nix build
```

CI runs `make check`, which builds the Lean model and checks proof hygiene under `lean/` using `lean/leankeel.toml`. The separate `make audit` target uses `lean-leanassay` at `da091b2d76c449ecb2894de1e7f9650c5a2edb0f`. The audit reports 36 mutants, 32 killed, 4 equivalent, 0 holes, and 0 timeouts.

After editing `lean/Lookout/Model.lean`, regenerate the TypeScript module used by the Worker:

```sh
nix develop --command leanfran-typescript project generate \
  --lake-dir lean --output-dir relay/src/_lean --modules Lookout.Model
```

Preview the Worker bundle locally:

```sh
cd relay
nix develop .. --command vp install --frozen-lockfile
nix develop .. --command ./node_modules/.bin/wrangler deploy --dry-run
```

## Release

From `master`, run `gh workflow run release.yml --ref master -f version_bump=patch` to publish the crate and attach the extension binaries to the GitHub Release.
