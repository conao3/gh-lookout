# AGENTS.md

## Commands

- Check everything: `nix develop --command make check` (rustfmt and nixfmt check, clippy, Lean build of the generated model, generated files committed, cargo test).
- Audit the theorems: `nix develop --command make audit`, on the developer's machine after a change to `src/model.rs`.
- Format: `nix develop --command make format`.
- Build the package: `nix build`.
- Release: `gh workflow run release.yml --ref master -f version_bump=patch` (GitHub Release with the binaries `gh extension install` uses).

## Layout

- `src/model.rs`: the Lean model (`leanfran::lean!`) and its theorems. `build.rs` generates Rust from it; the generated Lean is in `lean/` and the cache in `.leanfran/`. Commit both after changing the model.
- `src/engine.rs`: takes in runs, evaluates commits with `model::verdict`, runs hooks with `model::cond_matches`.
- `src/server.rs`: `POST /github` (GitHub App webhook, `X-Hub-Signature-256`), `POST /relay` (relay, `X-Lookout-Signature-256`), the Unix socket for `wait` and `status`, and `GET /api/wait` and `GET /api/status` on `api_listen` for clients on other hosts.
- `src/catchup.rs`: the catch-up at startup (`/user/repos` sorted by push, then `/repos/{repo}/actions/runs`), active-workflow checks, and the GitHub API fetcher used by fallback polling.
- `src/poll.rs`: singleflight fallback polling (`GET /repos/{repo}/actions/runs?head_sha={sha}` with `ETag` / `If-None-Match` and exponential backoff) for repositories without webhook coverage.
- `src/store.rs`: SQLite state.
- `tests/serve.rs`: runs the binary with signed deliveries and a fake GitHub API.

## Lean and Rust

Lean owns the decisions; Rust owns I/O.

| Function | Property | Theorems |
|---|---|---|
| `latest` | keeps, for every run id, an attempt at least as new as every attempt of that id, and keeps only such attempts | `latest_complete`, `latest_sound` |
| `verdict` | success, failure, approval-needed and no CI happen exactly when their conditions hold; a running attempt keeps the commit pending | `verdict_succeeded_iff`, `verdict_failed_iff`, `verdict_actionRequired_iff`, `verdict_noCi_iff`, `verdict_pending_of_running` |
| `passedConclusion` | the passing conclusions are `success`, `skipped` and `neutral` | `passedConclusion_iff` |
| `condMatches` | a hook matches exactly when every condition holds | `condMatches_iff` |

`audit/Audit/Model.lean` runs `#assay` on the four functions; `make audit` fails on a hole. `globMatch` is covered through `condMatches_iff` and has `globMatch_star` and `globMatch_exact`.
