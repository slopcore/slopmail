# AGENTS.md

Instructions for coding agents working in this repo. For project history, status, verified platform facts
and open items, read `docs/superpowers/HANDOFF.md`; the spec in `docs/superpowers/specs/` is binding.

## What this is

slopmail: self-hosted personal email on the owner's own Cloudflare account, one install per domain.
`npx slopmail <domain>` installs, upgrades, exports or removes an install. Published on npm as `slopmail`.

| Package | What |
|---|---|
| `packages/worker` | Cloudflare Worker: API (Hono), inbound email, D1 + R2, over-the-air updates (`src/update/`) |
| `packages/web` | Vue 3 PWA served as the Worker's static assets |
| `packages/scheduler` | One account-wide cron Worker that ticks every install |
| `packages/cli` | The published `slopmail` package: the CLI plus the built payload of the other three |

## Commands

```sh
npm ci
npm run dev                       # run the web app locally with sample mail (docs/local-dev.md)
npm test                          # every package + scripts/release tests (what CI runs)
npm test -w packages/web          # one package
npm run typecheck -w packages/web # each package has typecheck
npm run e2e -w packages/web       # Playwright against wrangler dev (slow; not in CI)
npm run build                     # builds the CLI package and its payload
```

Run the tests (and typecheck for the package you changed) before committing.

## Commit messages decide releases

**Every push to `main` can publish a new version to npm.** `.github/workflows/publish.yml` waits until `main`
has had no pushes for an hour (so PRs merged close together make one release), runs the tests, then `scripts/release/next-version.mjs` reads the commits since the last `v*` tag and takes the largest bump:

| Commit | Release |
|---|---|
| `feat:` / `feat(scope):` | minor |
| `fix:`, `perf:`, `refactor:`, `revert:`, or a message with no conventional prefix | patch |
| `type!:` or a `BREAKING CHANGE:` line in the body | major (minor while the version is 0.x) |
| `docs:`, `test:`, `ci:`, `chore:`, `style:`, `build:`, `release:` | none |
| merge commits | ignored |
| a `Release-As: X.Y.Z` line in the body | exactly that version, if it's higher (used for 1.0.0) |

So:
- Use Conventional Commits, with a scope where it helps (`feat(web): …`, `fix(cli): …`).
- Changes that shouldn't ship (docs, tests, CI, tooling) must use a no-release type.
- When a release is due, the workflow bumps `packages/cli/package.json` and `package-lock.json`, commits
  `release: X.Y.Z` as github-actions[bot], tags `vX.Y.Z`, pushes both to `main` and runs `npm publish`.
  **`git pull` before starting work**: main may have a bot release commit you don't have.
- Never bump the version, create `v*` tags or run `npm publish` by hand; the workflow owns that.
- Publishing uses npm trusted publishing (GitHub OIDC, no token, no 2FA code). npmjs.com trusts
  `slopcore/slopmail` + the workflow filename, so **keep the file named `publish.yml`**.
- npm shows a `0.0.0-stage` placeholder as `latest` for a few minutes after each publish while it
  processes the package. That's normal.
- Only push to `main` when the owner asks: a push there can publish a public release.

## Dependencies (supply chain)

See `docs/supply-chain.md`. In short: `.npmrc` sets `min-release-age=7`, `save-exact=true` and
`ignore-scripts=true`; don't turn these off. The build writes `packages/cli/npm-shrinkwrap.json` so
`npx slopmail` installs exactly the locked tree. Prefer bundling a CLI dependency (esbuild) over adding it to
`dependencies`. GitHub Actions are pinned to commit hashes. Be wary of adding new dependencies at all.

## Versions and over-the-air updates

- The version source of truth is `packages/cli/package.json`. The CLI deploys it as `SLOPMAIL_VERSION`;
  the web bundle bakes it in as `__APP_VERSION__`.
- Installs check npm for `slopmail@latest` (the Worker caches it 6 h, 30 min after an error) and can
  update themselves from the web app.
- If a release needs anything only the CLI can set up (new bindings, secrets, routes), bump `OTA_SCHEMA`
  in **both** `packages/cli/scripts/ota-manifest.mjs` and `packages/worker/src/update/ota.ts` (a test
  checks they match). Older installs then tell the user to run the CLI instead of updating in place.
- D1 migrations live in `packages/worker/migrations/` and are applied by both the CLI and OTA updates.

## Agent connector (`packages/worker/src/agents`)

- An MCP server at `/mcp` with its own OAuth sign-in (`/oauth/*`, `/.well-known/*`); the owner approves agents at `/authorize` in the web app. Agents' tokens work only on `/mcp`, and web sessions never do.
- Tools call slopmail's own API routes in-process (`agentApi()` in `src/api/app.ts`), so behaviour stays the same as the web app's. Don't add settings, auth, update or empty-trash routes there.
- Paths the Worker must answer before the web assets are in `run_worker_first`, in both `packages/cli/src/deploy-settings.json` and `packages/worker/wrangler.jsonc`.

## Web app conventions (`packages/web`)

- Colours are CSS tokens in `src/styles/tokens.css` using `light-dark()`. Don't hard-code colours; the
  theme (System/Light/Dark, `src/theme.ts`, saved per device in `localStorage` as `slopmail.theme`) works
  by setting `color-scheme` on `<html>`. Email bodies stay light on purpose (`EmailFrame.vue`).
- One layout breakpoint: `min-width: 900px` (`AppShell.vue` and `MailboxView.vue`). Below it the nav is a
  popover drawer, opened by the menu button or a swipe from the left edge on mailbox lists, Settings and Search.
  In an open message the same swipe goes back to the list
  (`src/composables/useEdgeSwipe.ts`).
- On touch screens a see-through layer covers each email body and handles pinch (zooms that email only), taps and
  hold to select (`src/composables/useEmailTouch.ts`). iOS delivers no touch events from inside the email's frame.
- Icons are inline SVG line icons (`src/components/NavIcon.vue`); there is no icon library.
- The CSP (`public/_headers`) forbids inline scripts: anything that must run before first render goes at
  the top of `src/main.ts`.
- Unit tests use vitest + happy-dom. When mocking the API in Playwright against the Vite dev server, match
  on `url.pathname.startsWith("/api/")`, not `**/api/**`, or you'll also intercept `/src/api/*.ts` modules.

## Working style

- The owner prefers short, plain-language updates.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` (or your own model's line).
- Larger features follow the process in `docs/superpowers/HANDOFF.md` (plans, worktrees, reviews).
