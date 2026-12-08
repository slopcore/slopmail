# Live Updates, Folder Unread Counters, and Threading Toggle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add unread counters next to every mail-holding folder, always-on live updates via a hibernating Durable Object WebSocket, and a per-account Threading toggle in Settings whose mode drives both listing/reading and thread-vs-message unread counts.

**Architecture:** A SQLite-backed Durable Object (`MailboxHub`) using the WebSocket Hibernation API broadcasts opaque `{ type: "update" }` nudges on every mailbox mutation, while a 1-row `meta.mailbox_rev` revision check lets clients fetch `GET /api/counts?since=<rev>` cheaply and refresh lists only when data actually changed. A per-account `meta.threading` setting switches listing, search, reader routes, push links, and unread counting between threads and individual messages without mutating stored `thread_id` values.

**Tech Stack:** Cloudflare Workers (Hono, D1, Durable Objects with WebSocket Hibernation, `@cloudflare/vitest-plugin`), Vue 3 + Vue Router + Vitest + happy-dom, slopmail CLI + OTA updater.

**Spec:** `docs/superpowers/specs/2026-12-08-live-counts-and-threading-design.md`

## Global Constraints

- Stay within Cloudflare Workers Free (100k req/day, 10 ms CPU/req, 50 D1 queries/invocation), D1 Free (5M rows read/day), and Durable Objects Free (SQLite backend, 100k req/day, 13,000 GB-s/day, zero idle duration via WebSocket Hibernation).
- `OTA_SCHEMA` stays `1` in both `packages/cli/scripts/ota-manifest.mjs` and `packages/worker/src/update/ota.ts`; DO binding + SQLite migration uses separate `durable_objects` / `do_migrations` fields so older updaters don't break on pass 1.
- Never hard-code colours in `packages/web`; use CSS tokens from `src/styles/tokens.css` (`light-dark()`).
- Never add inline scripts (CSP in `packages/web/public/_headers`).
- Conventional Commits with trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` (or current model).
- Run package tests and `npm run typecheck -w <pkg>` before committing each task.

## Review Focus

- **Cross-site WebSocket hijacking on `GET /api/live`:** an upgrade request with a mismatched `Origin` header must be rejected with `403` even if the session cookie is valid. (Pinned in Task 3.)
- **Revoked/expired session on background sync:** a `401` from `GET /api/counts` must close the WebSocket, stop any fallback polling, reset `document.title` to `slopmail`, and clear the app badge without triggering an auth redirect loop. (Pinned in Task 5.)
- **Older un-repaired install missing `MAILBOX_HUB`:** `GET /api/live` must return `503` `{ error: "live_unavailable" }`, mutations must still succeed without throwing, and the web client must fall back to lightweight polling. (Pinned in Tasks 3 and 5.)
- **Unthreaded mode with multiple messages from the same thread in one view:** rows, checkboxes, and `threadPatched` must key on `latestId` (not `threadId`) so marking one message read or selecting one message never collides with its sibling. (Pinned in Task 6.)
- **Tag unread counts excluding spam and trashed mail:** messages in Trash or Spam that still carry rows in `message_tags` must never inflate tag unread counters. (Pinned in Task 1.)

---

### Task 1: D1 Migration, Revision Helper, and Folder Unread Counts API

**Files:**
- Create: `packages/worker/migrations/0004_live_counts_threading.sql`
- Create: `packages/worker/src/api/rev.ts`
- Modify: `packages/worker/src/api/badge.ts`
- Modify: `packages/worker/src/api/routes/push.ts`
- Test: `packages/worker/test/counts.test.ts`

**Interfaces:**
- Consumes: `BADGE_MAX = 999` in `packages/worker/src/api/badge.ts`, existing `meta` and `messages` / `message_tags` tables.
- Produces:
  - `packages/worker/src/api/rev.ts`:
    - `bumpMailboxRevStmt(db: D1Database): D1PreparedStatement`
    - `readMailboxMeta(db: D1Database): Promise<{ rev: number; threading: boolean }>`
  - `packages/worker/src/api/badge.ts`:
    - `export interface FolderCounts { inbox: number; sent: number; archive: number; trash: number; spam: number; tags: Record<string, number> }`
    - `readThreading(db: D1Database): Promise<boolean>`
    - `unreadCount(db: D1Database, threaded?: boolean): Promise<number>`
    - `folderUnreadCounts(db: D1Database, threaded: boolean): Promise<FolderCounts>`
  - `GET /api/counts?since=<rev>` -> `{ rev: number, changed: false }` or `{ rev: number, changed: true, threading: boolean, counts: FolderCounts }`
  - `GET /api/badge` -> `{ unread: number }` (respects `meta.threading`)
  - `GET /api/notifications/latest` -> `{ unread: number, threading: boolean, items: NotificationItem[] }`

- [ ] **Step 1: Write the failing test in `packages/worker/test/counts.test.ts`**

Write tests covering:
- `GET /api/counts` returns `{ rev, changed: true, threading: true, counts: { inbox, sent, archive, trash, spam, tags } }` counting distinct unread threads per folder when `threading = '1'` (e.g., 2 unread messages in the same inbox thread count as `1`).
- When `meta.threading = '0'`, `GET /api/counts` and `GET /api/badge` count individual unread messages (those same 2 messages count as `2`), and `GET /api/notifications/latest` returns `threading: false` and `unread: 2`.
- `GET /api/counts?since=<currentRev>` returns `{ rev, changed: false }` with no `counts` field; after `bumpMailboxRevStmt(env.DB).run()`, `since=<oldRev>` returns `changed: true` with `rev === oldRev + 1`.
- Tag unread counts exclude trashed (`trashed_at IS NOT NULL`) and spam (`spam = 1`) messages even when those messages still have rows in `message_tags`.
- Counts are capped at `BADGE_MAX` (`999`).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/counts.test.ts` (in `packages/worker`)
Expected: FAIL (404 on `/api/counts` / missing modules).

- [ ] **Step 3: Create `packages/worker/migrations/0004_live_counts_threading.sql`**

Seed `meta` (`'mailbox_rev' = '1'`, `'threading' = '1'` with `INSERT OR IGNORE`) and create the 6 partial indexes from spec Section 1:
- `messages_unread_inbox_t` on `messages(thread_id)` where `read = 0 AND direction = 'in' AND in_inbox = 1 AND archived = 0 AND trashed_at IS NULL`
- `messages_unread_sent` on `messages(thread_id)` where `read = 0 AND direction = 'out' AND trashed_at IS NULL`
- `messages_unread_archive` on `messages(thread_id)` where `read = 0 AND archived = 1 AND trashed_at IS NULL`
- `messages_unread_trash` on `messages(thread_id)` where `read = 0 AND trashed_at IS NOT NULL`
- `messages_unread_spam` on `messages(thread_id)` where `read = 0 AND spam = 1 AND trashed_at IS NULL`
- `messages_unread_active` on `messages(id, thread_id)` where `read = 0 AND trashed_at IS NULL AND spam = 0`

- [ ] **Step 4: Implement `packages/worker/src/api/rev.ts`, update `src/api/badge.ts` and `src/api/routes/push.ts`**

- `rev.ts`: `bumpMailboxRevStmt(db)` upserts `mailbox_rev` incrementing by 1; `readMailboxMeta(db)` reads `key IN ('mailbox_rev', 'threading')` in 1 query (defaults `rev: 1`, `threading: true`).
- `badge.ts`: `readThreading(db)` returns `meta.threading !== '0'`; `unreadCount(db, threaded?)` reads `readThreading(db)` when `threaded` is omitted, uses `SELECT DISTINCT thread_id ... LIMIT ?` when threaded or `SELECT 1 ... LIMIT ?` when unthreaded; `folderUnreadCounts(db, threaded)` runs the 5 bounded folder queries + 1 tag `GROUP BY mt.tag_id` query (joining `messages m INDEXED BY messages_unread_active` to `message_tags mt`) in a single `db.batch()`, capping each tag count at `BADGE_MAX`.
- `push.ts`: add `GET /api/counts`, update `GET /api/badge` and `GET /api/notifications/latest` to include `threading` and pass it to `unreadCount`.

- [ ] **Step 5: Run tests and typecheck**

Run: `npm test -w packages/worker && npm run typecheck -w packages/worker`
Expected: PASS, 0 errors.

- [ ] **Step 6: Commit**

```bash
git add packages/worker/migrations/0004_live_counts_threading.sql packages/worker/src/api/rev.ts packages/worker/src/api/badge.ts packages/worker/src/api/routes/push.ts packages/worker/test/counts.test.ts
git commit -m "feat(worker): add folder unread counts API and mailbox revision counter"
```

---

### Task 2: Threading Preference API, Unthreaded Listing/Search, and Single-Message Reader Endpoint

**Files:**
- Modify: `packages/worker/src/api/app.ts`
- Modify: `packages/worker/src/api/routes/settings.ts`
- Modify: `packages/worker/src/api/threads.ts`
- Modify: `packages/worker/src/api/routes/mailbox.ts`
- Modify: `packages/worker/src/api/routes/search.ts`
- Test: `packages/worker/test/threading.test.ts`

**Interfaces:**
- Consumes: `readThreading`, `bumpMailboxRevStmt` from Task 1.
- Produces:
  - `GET /api/me` now includes `threading: boolean`
  - `PUT /api/settings/preferences` with `{ threading: boolean }` -> `{ threading: boolean }` (400 on non-boolean), persists `meta.threading` and bumps `mailbox_rev`
  - `MessageMeta` in `src/api/threads.ts` adds `threadId: string`
  - `listMessageSummaries(db, where, opts)` in `src/api/threads.ts` returning `{ threads: ThreadSummary[]; nextCursor: string | null }` (one row per message, `count: 1`, `latestId: m.id`, `threadId: m.thread_id`)
  - `GET /api/messages/:id` -> `{ messages: [MessageMeta] }` (404 if missing)

- [ ] **Step 1: Write the failing test in `packages/worker/test/threading.test.ts`**

Write tests covering:
- `GET /api/me` returns `threading: true` by default.
- `PUT /api/settings/preferences` with `{ threading: false }` returns `{ threading: false }`, updates `GET /api/me`, and bumps `mailbox_rev`; invalid body returns `400`.
- With 2 messages in the same thread:
  - `threading: true` -> `GET /api/threads?view=inbox` returns 1 row (`count: 2`).
  - `threading: false` -> `GET /api/threads?view=inbox` returns 2 rows (`count: 1`, distinct `latestId`, same `threadId`), and cursor pagination returns both pages cleanly without duplicates.
- `GET /api/search?q=...` returns 1 row when `threading: true` and 2 rows when `threading: false` for two matching messages in the same thread.
- `GET /api/messages/:id` returns `{ messages: [m] }` with `m.id === id` and `m.threadId === threadId`, and `404` for an unknown ID.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/threading.test.ts` (in `packages/worker`)
Expected: FAIL.

- [ ] **Step 3: Implement preference endpoint, unthreaded listing/search, and `GET /api/messages/:id`**

- `app.ts`: make `/api/me` async and include `threading: await readThreading(c.env.DB)`.
- `settings.ts`: add `PUT /preferences` validating `typeof b?.threading === "boolean"`, batching `meta` upsert + `bumpMailboxRevStmt(c.env.DB)`.
- `threads.ts`: add `threadId: string` to `MessageMeta`; add `listMessageSummaries(db, where, opts)` scanning `scanSql` with `limit + 1` (or ranked FTS query without `GROUP BY m.thread_id` when `orderByRank` is set), then loading full message rows + tags in 1 batch and mapping each message to a `ThreadSummary` (`count: 1`, `unread: r.read === 0 ? 1 : 0`, `latestId: r.id`, `threadId: r.thread_id`).
- `mailbox.ts`: `GET /threads` calls `listThreadSummaries` or `listMessageSummaries` based on `await readThreading(c.env.DB)`; add `GET /messages/:id` returning `{ messages: [meta] }` (or `404`), and include `threadId: r.thread_id` in `GET /threads/:threadId` as well.
- `search.ts`: `GET /search` calls `listThreadSummaries` or `listMessageSummaries` based on `await readThreading(c.env.DB)` (using `f.r` instead of `min(f.r)` when unthreaded).

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -w packages/worker && npm run typecheck -w packages/worker`
Expected: PASS, 0 errors.

- [ ] **Step 5: Commit**

```bash
git add packages/worker/src/api/app.ts packages/worker/src/api/routes/settings.ts packages/worker/src/api/threads.ts packages/worker/src/api/routes/mailbox.ts packages/worker/src/api/routes/search.ts packages/worker/test/threading.test.ts
git commit -m "feat(worker): add threading preference, unthreaded listing/search, and single-message endpoint"
```

---

### Task 3: `MailboxHub` Durable Object, `/api/live` WebSocket, and Mutation Broadcasts

**Files:**
- Create: `packages/worker/src/live/hub.ts`
- Modify: `packages/worker/src/env.ts`
- Modify: `packages/worker/src/index.ts`
- Modify: `packages/worker/wrangler.jsonc`
- Modify: `packages/worker/src/api/app.ts`
- Modify: `packages/worker/src/ingest/handler.ts`
- Modify: `packages/worker/src/api/routes/send.ts`
- Modify: `packages/worker/src/api/routes/mailbox.ts`
- Modify: `packages/worker/src/api/routes/spam.ts`
- Modify: `packages/worker/src/api/routes/addresses.ts`
- Modify: `packages/worker/src/api/routes/settings.ts`
- Modify: `packages/worker/src/cron/purge.ts`
- Test: `packages/worker/test/live.test.ts`

**Interfaces:**
- Consumes: `bumpMailboxRevStmt` from Task 1.
- Produces:
  - `Env.MAILBOX_HUB?: DurableObjectNamespace`
  - Exported `MailboxHub` Durable Object class in `src/live/hub.ts` and re-exported from `src/index.ts`
  - `notifyHub(env: Env, ctx?: ExecutionContext): void` in `src/live/hub.ts`
  - `GET /api/live` WebSocket upgrade route (authenticated by session middleware + same-origin `Origin` header check; returns `503` `{ error: "live_unavailable" }` when `MAILBOX_HUB` is absent)

- [ ] **Step 1: Write the failing test in `packages/worker/test/live.test.ts`**

Write tests covering:
- `GET /api/live` returns `401` without a session cookie.
- `GET /api/live` returns `403` when `Origin` header does not match the request origin (cross-site WebSocket hijacking guard).
- `GET /api/live` returns `503` `{ error: "live_unavailable" }` when `MAILBOX_HUB` binding is absent.
- With a valid session and matching `Origin`, `GET /api/live` upgrades to `101`, responds `"pong"` to `"ping"`, and receives `{"type":"update"}` when a mailbox mutation occurs (e.g. `PATCH /api/messages` or inbound email ingest), and `mailbox_rev` increments on mutations.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/live.test.ts` (in `packages/worker`)
Expected: FAIL.

- [ ] **Step 3: Implement `MailboxHub`, `/api/live`, and `wrangler.jsonc` DO config**

- `src/live/hub.ts`:
  - `export class MailboxHub extends DurableObject` using `this.ctx.acceptWebSocket(server)`, `webSocketMessage` replying `"pong"` to `"ping"`, `webSocketClose`/`webSocketError` closing cleanly, and `POST /notify` broadcasting `JSON.stringify({ type: "update" })` to all sockets from `this.ctx.getWebSockets()`.
  - `export function notifyHub(env: Env, ctx?: ExecutionContext): void`: no-op if `!env.MAILBOX_HUB`; otherwise sends `POST https://hub/notify` to `env.MAILBOX_HUB.get(env.MAILBOX_HUB.idFromName("mailbox"))`, swallowing errors and wrapping in `ctx.waitUntil` when `ctx` is provided.
- `src/env.ts`: add `MAILBOX_HUB?: DurableObjectNamespace;`.
- `src/index.ts`: `export { MailboxHub } from "./live/hub";`.
- `wrangler.jsonc`: add `durable_objects: { bindings: [{ name: "MAILBOX_HUB", class_name: "MailboxHub" }] }` and `migrations: [{ tag: "v1", new_sqlite_classes: ["MailboxHub"] }]`.
- `src/api/app.ts`: add `GET /api/live` checking `Upgrade: websocket` (426 if missing), verifying `Origin` header matches `new URL(c.req.url).origin` (403 if missing/mismatched), returning `503` `{ error: "live_unavailable" }` if `!c.env.MAILBOX_HUB`, else forwarding to `c.env.MAILBOX_HUB.get(c.env.MAILBOX_HUB.idFromName("mailbox")).fetch(c.req.raw)`.

- [ ] **Step 4: Wire `bumpMailboxRevStmt` and `notifyHub` into all mutation sites**

Add `bumpMailboxRevStmt(db)` to the D1 batch and call `notifyHub(env, ctx)` after success in:
- `ingest/handler.ts` (after batch insert, regardless of spam/skipInbox so Spam and tag folders update live too)
- `routes/send.ts` (after outbound insert)
- `routes/mailbox.ts` (`PATCH /messages`, `POST /messages/tags`, `POST /tags`, `DELETE /tags/:id`)
- `routes/spam.ts` (`POST /mark`, `POST /not-spam`, `POST /allow`)
- `routes/addresses.ts` (`PUT /:local` when messages are affected)
- `routes/settings.ts` (`PUT /preferences`)
- `cron/purge.ts` (when rows are actually deleted)

- [ ] **Step 5: Run tests and typecheck**

Run: `npm test -w packages/worker && npm run typecheck -w packages/worker`
Expected: PASS, 0 errors.

- [ ] **Step 6: Commit**

```bash
git add packages/worker
git commit -m "feat(worker): add MailboxHub hibernating WebSocket DO and mutation broadcasts"
```

---

### Task 4: CLI Deploy Config and Two-Pass OTA Self-Repair for `MAILBOX_HUB`

**Files:**
- Modify: `packages/cli/src/deploy-settings.json`
- Modify: `packages/cli/src/wrangler.ts`
- Modify: `packages/cli/scripts/ota-manifest.mjs`
- Modify: `packages/worker/src/update/ota.ts`
- Modify: `packages/cli/test/wrangler.test.ts`
- Modify: `packages/cli/test/web-updates.test.ts`
- Modify: `packages/worker/test/update.test.ts`

**Interfaces:**
- Consumes: `MailboxHub` DO class from Task 3.
- Produces:
  - `deploy-settings.json` adds `durable_objects: [{ name: "MAILBOX_HUB", class_name: "MailboxHub" }]` and `do_migrations: { new_tag: "v1", new_sqlite_classes: ["MailboxHub"] }` (keeping `bindings` unchanged for `OTA_SCHEMA = 1` backwards compatibility).
  - `OtaManifest` adds optional `durable_objects?: { name: string; class_name: string }[]` and `do_migrations?: { new_tag: string; new_sqlite_classes: string[] }`.
  - `WANTED_BINDINGS` in `ota.ts` includes `{ type: "durable_object_namespace", name: "MAILBOX_HUB", class_name: "MailboxHub" }`.

- [ ] **Step 1: Write failing tests in `packages/cli/test/wrangler.test.ts`, `packages/cli/test/web-updates.test.ts`, and `packages/worker/test/update.test.ts`**

- `wrangler.test.ts`: `installConfig(...)` includes `durable_objects.bindings` with `MAILBOX_HUB` / `MailboxHub` and `migrations: [{ tag: "v1", new_sqlite_classes: ["MailboxHub"] }]`.
- `web-updates.test.ts`: `buildOtaManifest(...)` keeps `OTA_SCHEMA === 1`, keeps `MAILBOX_HUB` out of `manifest.bindings`, puts it in `manifest.durable_objects` + `manifest.do_migrations`, and `WANTED_BINDINGS` matches `deploy-settings.json` `bindings` + `durable_objects`.
- `update.test.ts`: OTA `deploy()` adds `MAILBOX_HUB` and sends `metadata.migrations` when the existing script lacks `MAILBOX_HUB`, and omits `metadata.migrations` when `MAILBOX_HUB` is already present.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w packages/cli && npm test -w packages/worker`
Expected: FAIL on the new assertions.

- [ ] **Step 3: Update `deploy-settings.json`, `wrangler.ts`, `ota-manifest.mjs`, and `ota.ts`**

- `deploy-settings.json`: add `durable_objects` and `do_migrations` alongside `bindings`.
- `wrangler.ts`: emit `durable_objects: { bindings: settings.durable_objects }` and `migrations: [{ tag: settings.do_migrations.new_tag, new_sqlite_classes: [...settings.do_migrations.new_sqlite_classes] }]` in `installConfig`.
- `ota-manifest.mjs`: include `durable_objects: settings.durable_objects ?? []` and `do_migrations: settings.do_migrations` in the returned manifest.
- `ota.ts`: add `MAILBOX_HUB` to `WANTED_BINDINGS`; in `deploy()`, check `ota.durable_objects ?? []` against `have`, append missing `{ type: "durable_object_namespace", name, class_name }` bindings, and include `migrations: ota.do_migrations` in `putScript` metadata only when at least one DO binding was added.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -w packages/cli && npm run typecheck -w packages/cli && npm test -w packages/worker && npm run typecheck -w packages/worker`
Expected: PASS, 0 errors.

- [ ] **Step 5: Commit**

```bash
git add packages/cli packages/worker/src/update/ota.ts packages/worker/test/update.test.ts
git commit -m "feat(ota): deploy MailboxHub DO via CLI and two-pass OTA self-repair"
```

---

### Task 5: Web Live Sync Controller, Push Consistency, and Nav Menu Unread Counters

**Files:**
- Modify: `packages/web/src/api/types.ts`
- Modify: `packages/web/src/api/endpoints.ts`
- Modify: `packages/web/src/session.ts`
- Create: `packages/web/src/mail/sync.ts`
- Modify: `packages/web/src/main.ts`
- Modify: `packages/web/public/sw.js`
- Modify: `packages/web/src/components/AppShell.vue`
- Test: `packages/web/test/sync.test.ts`
- Test: `packages/web/test/appShell.test.ts` (or extend existing nav/shell tests)

**Interfaces:**
- Consumes: `GET /api/counts`, `GET /api/live`, `GET /api/me` (`threading`), `GET /api/notifications/latest` (`threading`) from Tasks 1–3.
- Produces:
  - `packages/web/src/session.ts`: `export const threading: Ref<boolean>`, `export function setThreading(v: boolean): void`
  - `packages/web/src/mail/sync.ts`:
    - `export const folderCounts: Ref<FolderCounts>`
    - `export function startSync(): void`
    - `export function stopSync(): void`
    - `export function syncNow(opts?: { force?: boolean }): Promise<void>`
  - `packages/web/src/api/endpoints.ts`:
    - `export const message = (id: string) => api<{ messages: MessageMeta[] }>(...)`
    - `export const savePreferences = (prefs: { threading: boolean }) => api<{ threading: boolean }>(...)`

- [ ] **Step 1: Write failing tests in `packages/web/test/sync.test.ts` and `packages/web/test/appShell.test.ts`**

- `sync.test.ts`:
  - `startSync()` opens WebSocket to `/api/live`, fetches initial `/api/counts`, updates `folderCounts`, sets `document.title` to `(3) slopmail` (and `slopmail` when `0`), and calls `setBadge(3)`.
  - Receiving `{"type":"update"}` on the WebSocket triggers `GET /api/counts?since=<rev>`, updates `folderCounts`, and bumps `mailboxChanged` when `rev` advances (does NOT bump `mailboxChanged` when `changed: false`).
  - On `401` from `GET /api/counts`, closes WebSocket, stops timers, resets `folderCounts`, resets `document.title` to `slopmail`, and clears app badge.
  - When WebSocket fails immediately before opening (e.g. `503` on un-repaired install), falls back to periodic polling (`30_000 ms` visible / `180_000 ms` hidden).
- `appShell.test.ts`:
  - Renders unread counters next to Inbox, Sent, Archive, Trash, Spam, and each Tag when `> 0`, hides them when `0`, and formats `>= 999` as `999+`.
- Service worker test (in existing SW test file if present, or `packages/web/test/sw.test.ts`):
  - When `/api/notifications/latest` returns `threading: false`, `showLatest()` uses `/message/<id>` and `tag: it.id`; when `threading: true` (or omitted), uses `/thread/<threadId>` and `tag: it.threadId`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w packages/web`
Expected: FAIL on new tests.

- [ ] **Step 3: Implement types, endpoints, session, `sync.ts`, `main.ts`, `sw.js`, and `AppShell.vue`**

- `types.ts`: add `threading: boolean` to `Me`, `threadId: string` to `MessageMeta`, and `FolderCounts` / `CountsResponse`.
- `session.ts`: add reactive `threading = ref(true)` and `setThreading(v)`, populate from `getMe()`, call `stopSync()` inside `clearSession()`.
- `mail/sync.ts`: implement `folderCounts`, `startSync`, `stopSync`, `syncNow` with WebSocket to `ws(s)://<host>/api/live`, exponential backoff reconnect (1s..30s), `visibilitychange` + `online` immediate sync/reconnect, polling fallback if WebSocket never opened, coalesced `fetch("/api/counts...")`, `document.title` update, `setBadge`, `setThreading`, and `notifyMailboxChanged()` when `prevRev !== null && res.rev !== prevRev`.
- `endpoints.ts`: add `message(id)` and `savePreferences({ threading })`; trigger `void syncNow({ force: true })` after mutations (`patchMessages`, `notSpam`, `markSpam`, `allowSenders`, `tagMessages`, `send`, `createTag`, `deleteTag`, `setAddressRule`, `savePreferences`).
- `main.ts`: start sync once authenticated (via `AppShell.vue` `onMounted` / `onBeforeUnmount` so it only runs on authenticated routes, never on `/login` or `/enroll`).
- `public/sw.js`: read `threading` from `/api/notifications/latest` (default `true`); when `false`, use `url = "/message/" + encodeURIComponent(it.id)` and `tag = it.id`.
- `AppShell.vue`: display `<span v-if="count > 0" class="unread-count" :aria-label="...">{{ formatCount(count) }}</span>` next to Inbox, Sent, Archive, Trash, Spam, and each Tag; style with CSS tokens (`margin-inline-start: auto`, `font-variant-numeric: tabular-nums`, `var(--accent)` / `var(--surface-2)` / `var(--text)`).

- [ ] **Step 4: Run tests and typecheck**

Run: `npm test -w packages/web && npm run typecheck -w packages/web`
Expected: PASS, 0 errors.

- [ ] **Step 5: Commit**

```bash
git add packages/web
git commit -m "feat(web): add live WebSocket sync and unread counters for all folders"
```

---

### Task 6: Unthreaded Mode UI and Settings Threading Toggle

**Files:**
- Modify: `packages/web/src/router.ts`
- Modify: `packages/web/src/mail/paging.ts`
- Modify: `packages/web/src/components/ThreadRow.vue`
- Modify: `packages/web/src/views/MailboxView.vue`
- Modify: `packages/web/src/views/SearchView.vue`
- Modify: `packages/web/src/views/ThreadView.vue`
- Modify: `packages/web/src/views/SettingsView.vue`
- Test: `packages/web/test/threading.test.ts`

**Interfaces:**
- Consumes: `threading`, `setThreading`, `message()`, `savePreferences()`, `syncNow()` from Task 5.
- Produces:
  - Routes `/view/:view/message/:id` and `/message/:id`
  - `ThreadRow.vue` prop `threaded?: boolean` (default `true`)
  - Settings "Group messages into threads" toggle

- [ ] **Step 1: Write failing tests in `packages/web/test/threading.test.ts`**

Write tests covering:
- `ThreadRow.vue` links to `/view/inbox/thread/<threadId>` when `threaded` is `true` and `/view/inbox/message/<latestId>` when `threaded` is `false`.
- `MailboxView.vue` when `threading` is `false` with two messages sharing the same `threadId`:
  - Renders both rows distinctly, selecting one checkbox selects only that message's `latestId`, and clicking "Mark read" calls `patchMessages([selectedMessageId], { read: true })` without calling `fetchThread`.
  - `notifyThreadPatched(latestId, { unread: 0 })` patches only that message's row, leaving its sibling unread.
- `ThreadView.vue` on `/view/inbox/message/:id` fetches `GET /api/messages/:id`, marks only that message read, calls `notifyThreadPatched(id, { unread: 0 })`, and constructs Reply URL with `thread=${msg.threadId}`.
- `SettingsView.vue` renders "Group messages into threads" toggle reflecting `threading`, and toggling calls `PUT /api/settings/preferences` and updates `threading`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run test/threading.test.ts` (in `packages/web`)
Expected: FAIL.

- [ ] **Step 3: Implement unthreaded UI and Settings toggle**

- `router.ts`: add `{ path: "message/:id", components: { reader: ThreadView } }` under `/view/:view` and `{ path: "/message/:id", component: ThreadView }`.
- `ThreadRow.vue`: accept `threaded?: boolean` (default `true`); compute `to` using `message/${latestId}` when `!props.threaded`, else `thread/${threadId}`.
- `MailboxView.vue`: import `threading` from `../session`; compute row key `rowKey(t) = threading.value ? t.threadId : t.latestId`; pass `:threaded="threading"` to `ThreadRow`; in `forSelected`, when `!threading.value`, operate directly on `[...selected.value]` (message IDs) without calling `fetchThread`; in `threadPatched` watcher, patch by `latestId` when `!threading.value` (add `patchByMessage` or pass key selector to `createThreadPager` / `paging.ts` if needed).
- `SearchView.vue`: pass `:threaded="threading"` to `ThreadRow` and key by `threading ? t.threadId : t.latestId`.
- `ThreadView.vue`: detect `singleMessage = computed(() => route.path.includes("/message/"))`; fetch `fetchMessage(id.value)` when `singleMessage`, else `fetchThread(...)`; use `last.value?.threadId ?? id.value` in `compose()`.
- `SettingsView.vue`: add a **Display** section with a checkbox "Group messages into threads" bound to `threading`, calling `savePreferences({ threading: next })`, updating `setThreading(r.threading)`, and calling `notifyMailboxChanged()`.

- [ ] **Step 4: Run full repo test suite and typechecks**

Run: `npm test && npm run typecheck -w packages/worker && npm run typecheck -w packages/web && npm run typecheck -w packages/cli`
Expected: All tests PASS, 0 type errors.

- [ ] **Step 5: Commit**

```bash
git add packages/web
git commit -m "feat(web): add unthreaded view mode and Settings threading toggle"
```
