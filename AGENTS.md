# AGENTS.md

## Commands

- Check everything: `nix develop --command make check` (rustfmt and nixfmt check, clippy, Lean build, the six `leankeel` proof hygiene rules in `lean/leankeel.toml` for `lean/`, generated TypeScript drift check, `cargo test`, `relay/` Vite+ check and tests, and `wrangler deploy --dry-run` Worker bundle validation).
- Audit the theorems: `nix develop --command make audit`, run after a change to `lean/Lookout/Model.lean`.
- Format: `nix develop --command make format`.
- Build the CLI package: `nix build`.
- Deploy the hosted Worker: `gh workflow run deploy.yml --ref master`.
- Release CLI binaries: `gh workflow run release.yml --ref master -f version_bump=patch` (publishes to crates.io and attaches the extension binaries to the GitHub Release).

## Layout

- `lean/Lookout/Model.lean`: standalone Lean 4 verdict model and theorems. Compiled to `relay/src/_lean/Lookout/Model.ts` via `lake -d lean env leanfran --lang typescript module generate --module-name Lookout.Model --output-file relay/src/_lean/Lookout/Model.ts`. Commit generated files after changing the model.
- `audit/Audit/Model.lean`: runs `#assay` on `latest`, `verdict`, and `passedConclusion` using `lean-leanassay` at `da091b2d76c449ecb2894de1e7f9650c5a2edb0f`. `make audit` runs `lake -d audit build --wfail` with `assay.failOnHole` and a 60-second per-mutant timeout (36 mutants total: 5/5 killed in `latest`, 23/23 killed in `verdict`, 4/8 killed and 4/8 equivalent in `passedConclusion`, 0 holes, 0 timeouts). The sampler favors repeated run IDs and attempt numbers to exercise retry ordering and pending runs.
- `relay/wrangler.jsonc`: Cloudflare Worker configuration, SQLite Durable Object bindings and migrations (`Owner`, `User`, `Sponsors`), and Workers observability settings.
- `relay/src/index.ts`: Cloudflare Worker entry point (`POST /github`, `POST /sponsors`, `GET /ws/wait`, `GET /api/status`, `GET /api/cli/whoami`, CLI device auth `POST /api/cli/login/start`, `POST /api/cli/login/poll`, `GET /cli/verify`, `POST /cli/verify`, discovery routes `GET /robots.txt`, `GET /sitemap.xml`, `GET /llms.txt`, and Web UI `GET /`, `GET /account`, `GET /signin`, `GET /setup`, `GET /callback`, `POST /signout`, `POST /account/tokens/create`, `POST /account/tokens/revoke`, `POST /account/tokens/revoke-all`, `POST /account/disconnect`).
- `relay/src/owner.ts`: `Owner` Durable Object (WebSocket Hibernation wait, 14-day run state, GitHub App installation cache, shared `ETag` 304 polling with `15s -> 30s -> 60s` backoff and multi-user rate-limit fallback for external public repos, chunked storage pruning, and CLI device auth codes under `"__cli_auth"`).
- `relay/src/user.ts`: `User` Durable Object (GitHub OAuth tokens and refresh, 24-hour private repo read-access cache, weekly quota accounting, and up to 20 hashed named CLI tokens).
- `relay/src/core.ts`: `Sponsors` Durable Object core (24-hour TTL sponsorship cache and GraphQL fallback) and Durable Object storage interfaces.
- `relay/src/github.ts`: GitHub REST, GraphQL, and OAuth client (`X-GitHub-Api-Version: 2022-11-28`, cached RS256 App JWT signing, cached installation tokens, rate-limit vs. permission error classification, and bounded `Link`-header pagination).
- `relay/src/lib.ts`: Zod webhook schemas, constant-time HMAC SHA-256 signing and verification, SHA-256 CLI token hashing, `waitQuery` validation and `since` clamping, and ISO week calculation.
- `relay/src/session.ts`: stateless HMAC-signed browser session cookies, cookie parsers, and same-origin POST verification.
- `relay/src/html.ts`: auto-escaping `Html` template tag, Content-Security-Policy and security headers, and static asset response helpers.
- `relay/src/assets.ts`: content-hashed stylesheet, clipboard script, bundled icon/OG/avatar assets, and inline SVG brand mark.
- `relay/src/seo.ts`: `robots.txt`, `sitemap.xml`, and `llms.txt` discovery documents.
- `relay/src/views/home.ts` and `relay/src/views/account.ts`: HTML views for the public landing page and authenticated account, one-time token secret, CLI verification, and error pages.
- `relay/test/`: Worker and Durable Object test suites (`relay.test.ts`, `github.test.ts`, `web-and-sponsors.test.ts`, `model-pbt.test.ts`, `workerd.test.ts`, and `seo.test.ts`).
- `src/main.rs`, `src/config.rs`, and `src/git.rs`: Rust CLI (`login`, `wait`, `status`), atomic `0600` config persistence, terminal control-character sanitization, and local Git `HEAD` and `origin` repository resolution.
- `tests/cli.rs`: CLI integration tests against a local mock HTTP and WebSocket server.

## Lean and TypeScript

Lean owns the commit verdict decisions; TypeScript owns Worker I/O and Durable Object state.

| Function | Property | Theorems |
|---|---|---|
| `latest` | keeps, for every run id, an attempt at least as new as every attempt of that id, and keeps only such attempts | `latest_complete`, `latest_sound` |
| `verdict` | success, failure, approval-needed, no CI, and pending happen exactly when their conditions hold; a running attempt keeps the commit pending | `verdict_succeeded_iff`, `verdict_failed_iff`, `verdict_actionRequired_iff`, `verdict_noCi_iff`, `verdict_pending_iff`, `verdict_pending_of_running` |
| `passedConclusion` | the passing conclusions are `success`, `skipped` and `neutral` | `passedConclusion_iff` |
