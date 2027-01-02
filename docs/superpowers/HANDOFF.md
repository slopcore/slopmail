# slopmail: handoff for the next agent

Last updated: 2026-12-08. Everything below is committed. All of it is pushed to `origin/main` (github.com/slopcore/slopmail) except the spam filter, which is still on branch `feat/spam-filter` and not yet merged. Untracked `.agents/` (another harness's plugin copy) is gitignored.

## What slopmail is

slopmail is a self-hosted Gmail replacement that runs on the owner's own Cloudflare account, with one separate install per domain. Running `npx slopmail <domain>` installs it, upgrades it, exports it, or removes it.

Read first:
- the spec: `docs/superpowers/specs/2026-12-06-slopmail-design.md`. Its "API as built" and "Constraints and facts" sections are binding.
- the three plans: `docs/superpowers/plans/2026-12-06-slopmail-{1-worker,2-web,3-cli}.md`

## Status

| Plan | State | Tests |
|---|---|---|
| 1: Worker (`packages/worker`) | Merged | 172 vitest (`npm test -w packages/worker`) |
| 2: Web/PWA (`packages/web`) | Merged | 179 vitest, plus 6 Playwright e2e (`npm run e2e -w packages/web`, Chromium + wrangler dev) |
| 3: CLI and scheduler (`packages/cli`, `packages/scheduler`) | Merged (implemented by a second agent; final review fixes in 3000af7) | cli 116 vitest + 2 gated (`SLOPMAIL_BUILD_TEST=1`), scheduler 3 |
| Spam filter (all packages) | Built on branch `feat/spam-filter`, not yet merged | see `npm test` |

**Spam filter:** spec `docs/superpowers/specs/2026-12-08-spam-filter-design.md`, plan `docs/superpowers/plans/2026-12-08-spam-filter.md`. Mail from unknown senders is checked at ingest with Clef through the `AI` Workers AI binding and filed in a Spam mailbox. There's an allow list, Not spam / Always allow / Mark as spam actions, a notice when the AI free quota runs out, and Settings → Spam. The CLI adds the `ai` binding, and so do over-the-air updates (0.5.0 shipped `OTA_SCHEMA` 2, which stranded older installs; it is back to 1, see "Versions and over-the-air updates").

**Next step:** the owner's first local trial (see "Local trial" below), then the device checks. slopmail 0.1.0 is on npm (published 2026-12-08).

## How the owner wants work done

- **Process:** the superpowers skills.
  1. `superpowers:subagent-driven-development` to execute plans, with one implementer subagent and one reviewer subagent per task, plus a fix loop and the ledger. Run its `scripts/sdd-workspace`, `task-brief` and `review-package`.
  2. A whole-branch final review at the end.
  3. `superpowers:finishing-a-development-branch`.
- **Models:** run subagents on **Sonnet** wherever possible to save cost. Use **Opus** only for the final whole-branch review and its single re-review, and tell the owner when you use it.
- **Branches:** work in a git worktree on a feature branch (e.g. `../slopmail-cli` on `feat/cli`). Never build on `main` directly.
- **Commit trailer:** `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- **Talking to the owner:** they prefer short, plain-language updates.

## Facts verified so far (don't re-research)

- **Workers Free limits:**
  - 10 ms CPU per request
  - 50 D1 queries per invocation (a `batch` counts as one)
  - subrequests: 50 external and 1,000 to Cloudflare services
  - 5 cron triggers per account, which is why there's one account-wide `slopmail-scheduler` Worker (cron every minute) that calls `SlopmailEntrypoint.tick()` on each install over a service binding
  - D1: 10 databases on the free plan, so at most 10 domains
- **Resend free plan:** 3,000 emails a month, 100 a day, 3 domains, 40 MB per email. Attachments can be passed by URL (`path`). The send call takes `headers` and an `Idempotency-Key`.
- **Wrangler 4.171:**
  - `deploy` supports `--secrets-file`, `--no-bundle`, `--dry-run --outdir`, `--config`.
  - The local email test endpoint is `POST /cdn-cgi/local/email?from=&to=`.
- **Cloudflare REST endpoints exist** for:
  - the email routing catch-all, with an action `{type:"worker", value:[name]}`
  - `POST /zones/{z}/email/routing/dns`, which enables routing
  - `PUT /accounts/{a}/workers/domains`
  - D1 `.../query`
  - R2 object list, get and delete via REST (used by export)
- **Token template links:** the format is documented. The keys for Email Routing Rules and User Details are **not** documented, which is why Plan 3 uses preflight probes as the source of truth. The MCP connection can't list permission groups.
- **npm:** the package name `slopmail` is unclaimed.

## Local trial

**Build and run from the repo:**
```sh
npm install
npm run build -w packages/cli
node packages/cli/dist/cli.js example.com      # or: (cd packages/cli && npm link) && slopmail example.com
```

**Run it as npm users would** (verified 2026-12-06):
```sh
cd packages/cli && npm pack
# install the .tgz in an empty dir, then:
npx slopmail example.com
```
- `--version` prints `0.1.0`.
- An invalid token gives a plain "token was rejected" message, exits 1, and changes nothing.

**Token:** the CLI prints a pre-filled token link and the full permission list. It probes the token before making any change.

**To undo,** run `node packages/cli/dist/cli.js example.com` and choose Remove. It offers an export first and needs you to type the domain.

## Still open (needs the owner)

- **Spam filter trial checks:**
  1. Confirm a CLI deploy with the `ai` binding works with the generated API token. The docs were inconclusive and no extra permission was added.
  2. Confirm the Workers AI free-quota error matches `isQuotaError` in `packages/worker/src/spam/decide.ts` (code 3036 / "daily free allocation").
  3. Tune the Clef question wording and threshold on real mail.
- **The first real run:** running the CLI against the owner's Cloudflare account and domain. This makes real changes, so get explicit consent first.
- **Manual checks on real devices:** iOS payload-less push, Android, and desktop Safari/Firefox. If iOS rejects empty pushes, switch the Worker's `notifyAll` to an aes128gcm payload `{id}`.
- **Resend:** check how it responds to a replayed Idempotency-Key, live.

## Known minor follow-ups (not blocking)

These are deferred items from the reviews. They're listed in git history and commit messages.
- One new-address banner per thread for the same address. This was fixed in F5.
- The pagination ms-tie edge case.
- Clear-Site-Data isn't sent on self-revoke.
- A tab still running an old app version won't navigate when a notification is tapped, until it reloads.

## Versions and over-the-air updates (added 2026-12-06)

- **Version source of truth:** `packages/cli/package.json`. The CLI deploys it as `SLOPMAIL_VERSION`; the web bundle bakes it in as `__APP_VERSION__` (vite `define`), so a tab running an older bundle than the Worker shows "Reload".
- **Update check:** `GET /api/update` (session) caches `npm view slopmail@latest` in `meta.update_check` for 6 h (30 min after an error); `POST /api/update/check` forces it (at most once a minute). The banner is `components/UpdateBanner.vue`; Settings has `components/UpdatePanel.vue`.
- **OTA from the web app** (`packages/worker/src/update/`): **on for every install** (owner's decision, 2026-12-08: nobody should have to run the CLI to update). Install, upgrade, and opening an install's CLI menu store `CF_ACCOUNT_ID` and `CF_UPDATE_TOKEN` as Worker secrets. The token is an account-owned token the CLI creates itself (`POST /accounts/{id}/tokens`, named `slopmail-updates <domain>`, only "Workers Scripts Write" on this account); that needs the optional "Account API Tokens · Edit" on the CLI's token, and without it the CLI falls back to asking for a pasted Workers Scripts · Edit token. There is no way to turn updates off (owner's decision): the CLI menus only offer **Turn on** while an install lacks the token, and the domain menu returns after each action until Quit. Removing the domain deletes the created token. A Worker can't redeploy itself without some credential, so an install that never had one needs one CLI run.
- **`OTA_SCHEMA` and bindings:** installs up to 0.5.0 refuse any manifest whose `otaSchema` isn't exactly theirs (1, or 2 for 0.5.0 itself); later ones refuse only a higher one. Don't bump it for something an update can do itself. Bindings that need no resource (Workers AI) go in `deploy-settings.json` `bindings`, end up in `ota.json`, and `deploy` adds any the install lacks. The Worker's `WANTED_BINDINGS` (a test keeps it equal to that list) lets an install that got new code from an older updater, and so lacks a binding, report `repair` in `/api/update`; the web app then redeploys the running version by itself (`runStep` allows the same version only then) and reloads. The web app calls `POST /api/update/apply {version, step}` for `download → migrate → scheduler → deploy`, one request each to stay under Workers Free CPU/subrequest limits; every step is idempotent. `download` verifies the npm tarball's sha512 integrity and stages `dist/payload` in R2 under `_ota/<version>/` (deleted after deploy; export only reads `raw/`, `sent/`, `uploads/`). `migrate` replays `wrangler d1 migrations apply` against `d1_migrations`. `deploy` uses the same asset-upload-session + script PUT as wrangler, with `keep_bindings: [secret_text, secret_key]`.
- **Build:** `scripts/build.mjs` writes `dist/payload/ota.json` (`scripts/ota-manifest.mjs`): wrangler-compatible blake3 asset hashes, statements pre-split with wrangler's own splitter, and settings from `src/deploy-settings.json` (shared with `wrangler.ts`). Source maps are no longer shipped (tarball ≈ 350 kB).
- **Releasing (automatic):** every push to main runs `.github/workflows/publish.yml`, which waits until main has had no pushes for an hour (one release per batch of merges; running it by hand skips the wait), then: tests, then `scripts/release/next-version.mjs` reads the commits since the last `v*` tag (`feat` → minor; `fix`/`perf`/`refactor`/non-conventional → patch; `!`/`BREAKING CHANGE:` → major, minor while 0.x; `docs`/`test`/`ci`/`chore`/`style`/`build` → none; a `Release-As: X.Y.Z` body line asks for exactly that version). If a release is due it commits `release: X.Y.Z`, tags `vX.Y.Z`, pushes and publishes with npm trusted publishing (OIDC, no token; configured on npmjs.com for `slopcore/slopmail` + `publish.yml`, so keep that filename). Commit messages therefore decide releases: use `docs:`/`test:`/`chore:` for changes that shouldn't ship. 0.1.0 was published by hand, 0.1.1 by the tag workflow, on 2026-12-08.
- **Not yet verified live (self-update fix):** creating the account-owned token from the CLI; whether a Workers-Scripts-only token may add an `ai` binding (if not, the repair fails with a visible error and spam checking stays off); the `account_api_tokens` key in the token link (it's the documented key for account-token links, but user-token links may silently drop it). The created token also gets "Workers AI Read" when the account offers it, in case a script PUT with an `ai` binding needs it (the docs don't say).
- **Not yet verified live:** the Cloudflare calls (settings bindings pass-through, assets upload session, script PUT, schedules PUT) are modelled on wrangler 4.171's own requests and covered by fake-API tests, but have not been run against a real account. Do a real OTA from one published version to the next before relying on it.

## Settings → Usage (added 2026-12-09)

- `GET /api/usage` (`packages/worker/src/usage/usage.ts`) reports free-plan usage, cached 5 min in `meta.usage_cache` (`POST /api/usage/refresh` at most every 30 s).
- **Account-wide numbers** come from Cloudflare's GraphQL Analytics API with the install's `CF_UPDATE_TOKEN`, which needs "Account Analytics Read". The CLI adds that group to the token it creates, and swaps an older CLI-made token for one with it (new token saved before the old one is deleted). One query per product, so a failing one only hides its line.
- **Without that permission** the tab shows this install's own numbers: spam checks today (counted in `meta.ai_checks_day` at ingest) times an estimated 9 neurons, the D1 size (`meta.size_after`) and the summed mail sizes.
- **Not yet verified live:** the GraphQL dataset and field names (`aiInferenceAdaptiveGroups.sum.totalNeurons`, `workersInvocationsAdaptive`, `d1AnalyticsAdaptiveGroups`, `durableObjectsInvocationsAdaptiveGroups`, `r2OperationsAdaptiveGroups`, `r2StorageAdaptiveGroups`) and the "Account Analytics Read" permission group name.

## Agent connector (added 2027-01-02)

- **What:** an MCP server at `https://<host>/mcp` so Claude and other agents can read, organize and send mail. Code: `packages/worker/src/agents/`, `routes/agents.ts`, web `AuthorizeView.vue` and `AgentsPanel.vue`, migration 0009.
- **Protocol:** stateless JSON over Streamable HTTP, both the 2025 revisions (`initialize`) and 2026-07-28 (`server/discover`, version in `_meta`). Written by hand: no new dependency.
- **Sign-in:** OAuth 2.1 with PKCE. Clients identify themselves with a metadata document URL or dynamic registration; neither stores anything (a registered client_id is its own signed record). Approval needs a session and a passkey. Access tokens last 1 h; refresh tokens rotate, last 90 days unused, and reuse after 60 s disconnects the agent.
- **Checked** against `wrangler dev` with the official MCP TypeScript clients (1.32 and 2.6): sign-in, tool calls, refresh. **Not yet verified live:** connecting from claude.ai, ChatGPT or Claude Code to a real install, and sending through Resend from an agent.
- **Updates:** over-the-air updates carry it, because `run_worker_first` comes from the release's `ota.json`. `OTA_SCHEMA` stays 1.

## App icon badge (added 2026-12-06)

- **Count:** `GET /api/badge` → `{unread}`: unread inbound inbox mail (not archived/trashed), capped at 999, read via the partial index `messages_unread_inbox` (migration 0002). `/api/notifications/latest` also returns `unread`, so a push costs no extra request.
- **Where it's set:** `web/src/push/badge.ts` (on load, on returning to the foreground, after every `patchMessages`, cleared on sign-out/401) and `public/sw.js` on every push.
- **Platforms:** Badging API on installed Chrome/Edge (Windows, macOS, ChromeOS, Linux), Safari web apps (macOS 14+) and iOS/iPadOS 16.4+ Home Screen apps (iOS/Safari only with notification permission). Android has no Badging API: its launcher dot follows notifications, so opening a thread closes its notifications and a zero count closes all of them; notifications also carry a monochrome status-bar icon (`icons/badge-96.png`, from `scripts/make-icons.mjs`). Firefox has no badging.
- **Not yet checked on devices:** add this to the real-device checks above (iOS badge after a push, Android dot clearing).
