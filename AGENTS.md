# AGENTS.md

## Commands

- Check everything: `nix develop --command make check` (rustfmt and nixfmt check, clippy, Lean build, the six `leankeel` proof hygiene rules in `lean/leankeel.toml` for `lean/`, generated TypeScript drift check, cargo test, and `relay/` Vite+ check and tests).
- Audit the theorems: `nix develop --command make audit`, on the developer's machine after a change to `lean/Lookout/Model.lean`.
- Format: `nix develop --command make format`.
- Build the CLI package: `nix build`.
- Deploy the hosted Worker: `gh workflow run deploy.yml --ref master`.
- Release CLI binaries: `gh workflow run release.yml --ref master -f version_bump=patch` (publishes to crates.io and attaches the extension binaries to the GitHub Release).

## Layout

- `lean/Lookout/Model.lean`: standalone Lean 4 verdict model and theorems. Compiled to `relay/src/_lean/Lookout/Model.ts` via `leanfran-typescript project generate --lake-dir lean --output-dir relay/src/_lean --modules Lookout.Model`. Commit generated files after changing the model.
- `audit/Audit/Model.lean`: runs `#assay` on `latest`, `verdict`, and `passedConclusion` using `lean-leanassay` at `da091b2d76c449ecb2894de1e7f9650c5a2edb0f`. `make audit` runs `lake -d audit build --wfail` with `assay.failOnHole` and a 60-second per-mutant timeout. The sampler favors repeated run IDs and attempt numbers to exercise retry ordering and pending runs.
- `relay/src/index.ts`: Cloudflare Worker entry point (`POST /github`, `POST /sponsors`, `GET /ws/wait`, `GET /api/status`, `GET /api/cli/whoami`, CLI device auth `/api/cli/login/*` and `/cli/verify`, and web UI `/`, `/account`, `/signin`, `/callback`).
- `relay/src/owner.ts`: `Owner` Durable Object (WebSocket Hibernation wait, 14-day run state, GitHub App installation cache, shared `ETag` 304 polling with `15s -> 30s -> 60s` backoff for external public repos, and CLI device auth codes under `"__cli_auth"`).
- `relay/src/user.ts`: `User` Durable Object (GitHub OAuth tokens + refresh, 24-hour private repo read-access cache, weekly quota, and up to 20 hashed named CLI tokens).
- `relay/src/core.ts`: `Sponsors` Durable Object core and storage interfaces.
- `relay/src/views/`: HTML views (`home.ts`, `account.ts`) and SEO routes (`seo.ts`).
- `src/main.rs` and `src/config.rs`: thin Rust CLI (`login`, `wait`, `status`) connecting to `gh-lookout.conao3.com` over HTTPS and WebSocket.
- `tests/cli.rs`: CLI integration tests against a local mock HTTP/WebSocket server.

## Lean and TypeScript

Lean owns the commit verdict decisions; TypeScript owns Worker I/O and Durable Object state.

| Function | Property | Theorems |
|---|---|---|
| `latest` | keeps, for every run id, an attempt at least as new as every attempt of that id, and keeps only such attempts | `latest_complete`, `latest_sound` |
| `verdict` | success, failure, approval-needed and no CI happen exactly when their conditions hold; a running attempt keeps the commit pending | `verdict_succeeded_iff`, `verdict_failed_iff`, `verdict_actionRequired_iff`, `verdict_noCi_iff`, `verdict_pending_of_running` |
| `passedConclusion` | the passing conclusions are `success`, `skipped` and `neutral` | `passedConclusion_iff` |
