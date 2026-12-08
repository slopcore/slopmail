# Live Updates (Hibernating WebSocket), Folder Unread Counters, and Threading Toggle

Date: 2026-12-08

## Intent & Why

Right now slopmail has no unread counters in the navigation menu and does not update open browser tabs when new mail arrives — the user has to manually reload (`F5`) in Chrome to see new mail. The user wants:
1. Unread counters next to every mail-holding folder in the navigation menu.
2. Always-on live push updates via a WebSocket (no user setting or browser permission required), staying well within Cloudflare Workers Free limits.
3. A Threading toggle in Settings (default: On) so they can switch between threaded and unthreaded views, with all unread counters reflecting that choice (unread threads when on, unread messages when off).

## Goals

- Show unread counters next to every mail-holding folder in the navigation menu (**Inbox, Sent, Archive, Trash, Spam, and each Tag**), hidden when `0` and capped at `999+`.
- Deliver always-on, instant live updates to all open tabs using a **SQLite-backed Durable Object (`MailboxHub`) with the WebSocket Hibernation API** (available on Cloudflare Workers Free: 100k DO requests/day, 13,000 GB-s/day, **zero duration cost while hibernating**):
  - No user setting or browser notification permission required.
  - Keep the WebSocket open all the time (focused and tabbed away); reconnect automatically with exponential backoff on drop/sleep and sync once on reconnect or `visibilitychange`.
  - Instant updates for all mailbox changes: new Inbox mail, Spam, skip-inbox tag mail, and read/archive/trash/tag/preference changes from other tabs or devices.
  - Update the browser tab title (`(3) slopmail` when Inbox has unread mail, `slopmail` otherwise) and PWA app icon badge immediately.
  - Graceful fallback: if an older install temporarily lacks the `MAILBOX_HUB` binding (before OTA repair), fall back to lightweight polling so nothing breaks.
- Add a per-account **Threading** toggle in Settings (default: **on**):
  - **On:** mailbox lists, search, and reader group messages by `thread_id` (current behavior); folder counters and the PWA app icon badge count **unread threads**.
  - **Off:** mailbox lists and search show individual messages; opening a row opens only that single message; folder counters and the PWA app icon badge count **unread messages**.
  - Toggling never modifies stored `thread_id` values in D1.

## Non-Goals

- Changing how Web Push (OS/mobile lock-screen notifications in Settings) works, other than keeping notification links/tags consistent with the threading setting.
- Per-device threading preference (must be per-account in D1 `meta` so `/api/badge`, `/api/notifications/latest`, and all devices agree).
- Bumping `OTA_SCHEMA` (adding `MAILBOX_HUB` uses the same self-repairing binding mechanism in `ota.ts` + `deploy-settings.json` as the `AI` binding, plus the one-time DO SQLite migration).

## Anti-Goals

- Exceeding Workers Free, D1 Free, or Durable Objects Free quotas.
- Disrupting the user mid-read: a live update must never close the currently open message/thread in the reader pane, and unchanged reconnect checks must not flicker the list.
- Stale counts after local actions or cross-device changes.

## Approaches Considered

1. **SQLite-backed Durable Object (`MailboxHub`) with WebSocket Hibernation (Chosen)**
   - Available on Cloudflare Workers Free (100k req/day, 13,000 GB-s/day); hibernating sockets incur zero duration billing.
   - Always on with zero browser permissions or settings; instant updates for Inbox, Spam, tags, and cross-device actions whether focused or tabbed away.
   - Graceful fallback to polling if `MAILBOX_HUB` binding is absent on an un-repaired install.
2. **Service Worker Web Push + periodic polling (Rejected)**
   - Web Push requires OS notification permission and forces an OS popup on every push, doesn't cover Spam/skip-inbox tags or cross-device read changes, and still needs polling as a fallback.
3. **Polling-only (Rejected)**
   - Introduces latency for new mail and wastes requests when idle.

## Design

### 1. Database Migration (`0004_live_counts_threading.sql`)

- Seed `meta` defaults:
  - `INSERT OR IGNORE INTO meta (key, value) VALUES ('mailbox_rev', '1');`
  - `INSERT OR IGNORE INTO meta (key, value) VALUES ('threading', '1');`
- Partial indexes for bounded unread counts (matching `viewWhere` predicates verbatim + `read = 0`, alongside existing `messages_unread_inbox` from `0002_unread_badge.sql`):
  - `messages_unread_inbox_t`: `ON messages(thread_id) WHERE read = 0 AND direction = 'in' AND in_inbox = 1 AND archived = 0 AND trashed_at IS NULL`
  - `messages_unread_sent`: `ON messages(thread_id) WHERE read = 0 AND direction = 'out' AND trashed_at IS NULL`
  - `messages_unread_archive`: `ON messages(thread_id) WHERE read = 0 AND archived = 1 AND trashed_at IS NULL`
  - `messages_unread_trash`: `ON messages(thread_id) WHERE read = 0 AND trashed_at IS NOT NULL`
  - `messages_unread_spam`: `ON messages(thread_id) WHERE read = 0 AND spam = 1 AND trashed_at IS NULL`
  - `messages_unread_active`: `ON messages(id, thread_id) WHERE read = 0 AND trashed_at IS NULL AND spam = 0` (for per-tag unread counts joined with `message_tags`)

### 2. Mailbox Revision Counter & Live Broadcast (`packages/worker`)

- **Revision counter (`meta.mailbox_rev`):**
  - Helper `bumpMailboxRevStmt(db)` returns a prepared statement:
    ```sql
    INSERT INTO meta (key, value) VALUES ('mailbox_rev', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
    ```
  - Included in the D1 `batch()` (zero extra D1 calls) on every mailbox mutation:
    - Inbound ingest (`ingest/handler.ts`)
    - Outbound send (`routes/send.ts`)
    - Message patch (`PATCH /api/messages`)
    - Tag attach/detach (`POST /api/messages/tags`, `DELETE /api/messages/tags`)
    - Spam actions (`POST /api/spam/mark`, `POST /api/spam/not-spam`, `POST /api/spam/allow`)
    - Tag create/delete (`POST /api/tags`, `DELETE /api/tags/:id`)
    - Address rule update when it retroactively updates messages (`PUT /api/addresses/:local`)
    - Purge cron (`cron/purge.ts`) when at least one message is deleted
    - Threading preference change (`PUT /api/settings/preferences`)
- **Durable Object (`packages/worker/src/live/hub.ts` — `MailboxHub`):**
  - Single singleton instance per install (`env.MAILBOX_HUB.idFromName("mailbox")`).
  - Exported from `packages/worker/src/index.ts`.
  - Uses Cloudflare's **WebSocket Hibernation API** (`this.ctx.acceptWebSocket(server)`):
    - `fetch(req)`:
      - `Upgrade: websocket`: creates `WebSocketPair`, calls `this.ctx.acceptWebSocket(server)`, returns `new Response(null, { status: 101, webSocket: client })`.
      - `POST /notify` (internal RPC/fetch from Worker): reads `{ rev }` (or triggers broadcast) and sends `JSON.stringify({ type: "update", rev })` to every open socket in `this.ctx.getWebSockets()`. Prunes/ignores closed sockets.
    - `webSocketMessage(ws, message)`: responds to `"ping"` with `"pong"` (optional keepalive/liveness check).
    - `webSocketClose(ws)` / `webSocketError(ws)`: closes socket cleanly.
  - **Broadcasting from mutations:**
    - Helper `notifyHub(env, ctx)` (best-effort, `ctx.waitUntil(...)` or fire-and-forget; never fails a request or drops mail if `env.MAILBOX_HUB` is missing or errors).
    - Called after every mailbox mutation listed above (note: `env.MAILBOX_HUB` is typed optional `DurableObjectNamespace | undefined` so older un-repaired installs and tests without the DO binding degrade cleanly).
  - **WebSocket endpoint (`GET /api/live`):**
    - Authenticated by the existing `/api/*` session middleware (`requireSession`). (Note: browser WebSocket upgrades are `GET` requests with `Origin` and cookies; `requireCsrf` only checks non-GET methods, and we also verify `Origin` matches the Worker's host/origin on WebSocket upgrade to prevent cross-site WebSocket hijacking!)
    - If `!c.env.MAILBOX_HUB`, returns `503` `{ error: "live_unavailable" }` so the client falls back to polling.
    - Otherwise forwards the upgrade request to `env.MAILBOX_HUB.get(id).fetch(c.req.raw)`.
  - **Session revocation / logout:**
    - When a session is revoked or logged out, the client closes its WebSocket. On server-side revocation (`DELETE /api/settings/sessions/:idHash` or passkey deletion), the next `/api/counts` fetch triggered by an update returns `401`, which immediately closes the socket and clears client state (no sensitive mail data is ever sent over the WebSocket — only `{ type: "update" }` nudges!).
    - **Security property:** Because the WebSocket only carries an opaque `{ type: "update" }` signal (no subjects, senders, or counts), a revoked session's lingering socket never leaks mail data; fetching actual data always goes through authenticated `/api/counts` and `/api/threads`.

### 3. Deploy & OTA Configuration (`packages/cli` + `packages/worker`)

- `packages/worker/wrangler.toml` (for local dev/tests) and `packages/cli/src/deploy-settings.json` / `wrangler.ts`:
  - Add Durable Object config in a **separate** `durable_objects` field (not in `bindings`!) and `do_migrations` in `deploy-settings.json`:
    - `durable_objects: [{ name: "MAILBOX_HUB", class_name: "MailboxHub" }]`
    - `do_migrations: { new_tag: "v1", new_sqlite_classes: ["MailboxHub"] }`
  - Fresh CLI deploys (`wrangler.ts`) emit both `durable_objects.bindings` and `migrations` into `wrangler.json`.
- `packages/worker/src/update/ota.ts` (two-pass OTA self-repair, keeping `OTA_SCHEMA = 1`):
  - **Why separate from `ota.bindings`:** currently deployed Workers at `OTA_SCHEMA = 1` forward every entry in `ota.bindings` to `putScript()` without `metadata.migrations`, which Cloudflare would reject for a new Durable Object class. Keeping `MAILBOX_HUB` in `ota.durable_objects` + `ota.do_migrations` means older updaters ignore it on pass 1, land cleanly on the new Worker (using the polling fallback), and then the existing `maybeRepair()` flow automatically runs pass 2 with the new `ota.ts` to attach `MAILBOX_HUB` + `migrations` in one `putScript` call.
  - Add `{ type: "durable_object_namespace", name: "MAILBOX_HUB", class_name: "MailboxHub" }` to `WANTED_BINDINGS` (and update `packages/cli/test/web-updates.test.ts` to verify `WANTED_BINDINGS` matches `bindings` + `durable_objects` from `deploy-settings.json`).
  - In `deploy()`, for each entry in `ota.durable_objects ?? []` not yet in `have`, append `{ type: "durable_object_namespace", name, class_name }` to `bindings` and include `migrations: ota.do_migrations` in the `putScript` metadata. When `have` already has all DO bindings, omit `migrations`.
  - `OTA_SCHEMA` stays `1`.

### 4. Counts & Badge API (`packages/worker`)

- **Shared counting logic (`src/api/badge.ts`):**
  - `BADGE_MAX = 999` (unchanged).
  - `readThreading(db): Promise<boolean>` reads `meta.threading` (default `true` if missing).
  - `unreadCount(db, threaded?: boolean): Promise<number>`:
    - When `threaded` is `false`: counts unread inbox messages (`SELECT COUNT(*) FROM (SELECT 1 FROM messages ... LIMIT 999)`).
    - When `threaded` is `true`: counts distinct unread inbox threads (`SELECT COUNT(*) FROM (SELECT DISTINCT thread_id FROM messages ... LIMIT 999)`).
    - Used by `GET /api/badge` and `GET /api/notifications/latest` so the PWA app icon badge matches the Inbox menu counter.
  - `folderUnreadCounts(db, threaded: boolean)`:
    - Runs 6 queries in a single `DB.batch()`: one bounded `LIMIT 999` query per folder (`inbox`, `sent`, `archive`, `trash`, `spam`) using `DISTINCT thread_id` when `threaded` is `true` or `1` when `false`, plus one query for tag unread counts (`GROUP BY mt.tag_id`, capped at `999` per tag in JS, scanning `messages_unread_active` joined to `message_tags`).
- **New endpoint `GET /api/counts`:**
  - Accepts optional `?since=<rev>` integer query param.
  - Reads `mailbox_rev` and `threading` from `meta` in 1 query.
  - If `since` equals current `mailbox_rev`, returns `{ rev, changed: false }` immediately (2 D1 rows read, zero count queries).
  - Otherwise runs `folderUnreadCounts(db, threading)` and returns:
    ```json
    {
      "rev": 42,
      "changed": true,
      "threading": true,
      "counts": {
        "inbox": 3,
        "sent": 0,
        "archive": 0,
        "trash": 1,
        "spam": 2,
        "tags": { "tagId": 4 }
      }
    }
    ```

### 5. Threading Setting & Unthreaded Mode (`packages/worker` + `packages/web`)

- **Settings API (`packages/worker/src/api/routes/settings.ts` & `app.ts`):**
  - `GET /api/me` includes `threading: boolean` (read from `meta`, default `true`).
  - `PUT /api/settings/preferences` accepts `{ threading: boolean }`, persists `'1'`/`'0'` to `meta.threading`, bumps `mailbox_rev`, notifies `MailboxHub`, and returns `{ threading: boolean }`.
- **Listing & Search (`packages/worker/src/api/threads.ts`, `routes/mailbox.ts`, `routes/search.ts`):**
  - `GET /api/threads` and `GET /api/search` read `meta.threading` (default `true`).
  - When `threading` is `true`: existing `listThreadSummaries` behavior unchanged.
  - When `threading` is `false`:
    - `listMessageSummaries` scans the same view partial index (`scanSql`) with `LIMIT limit + 1` (no thread grouping or shown-check needed), then loads message details + tags + address `reviewed` in 1 batch.
    - For search (`orderByRank`), ranks individual messages by `f.r` (no `GROUP BY m.thread_id`).
    - Returns the same `ThreadSummary` shape with `count: 1`, `unread: r.read === 0 ? 1 : 0`, `latestId: r.id`, `threadId: r.thread_id`, `participants: [r.from_name || r.from_addr]`, `hasAttachments: r.has_attachments === 1`, `spamScore: r.spam === 1 ? r.spam_score : null`.
- **Single-message reader endpoint (`packages/worker/src/api/routes/mailbox.ts`):**
  - New `GET /api/messages/:id` returns `{ messages: [MessageMeta] }` (same shape as `GET /api/threads/:threadId`, plus `threadId` on `MessageMeta` so Reply still threads properly), returning `404` if not found.
- **Web Push consistency (`packages/worker/src/api/routes/push.ts` + `packages/web/public/sw.js`):**
  - `GET /api/notifications/latest` returns `threading: boolean` (default `true` for older Workers).
  - In `sw.js`, when `threading === false`, notifications link to `/message/${encodeURIComponent(it.id)}` and use `tag: it.id` (instead of `/thread/${it.threadId}` and `tag: it.threadId`), so tapping a notification opens single-message view and `closeNotificationsFor(id.value)` clears Android notifications reliably.
- **Web routing & views (`packages/web`):**
  - Add single-message routes alongside thread routes in `router.ts`:
    - `/view/:view/message/:id` (nested reader pane under `MailboxView`)
    - `/message/:id` (deep link)
  - `ThreadRow.vue`:
    - Accepts `threaded?: boolean` (default `true`).
    - When `threaded` is `false`, links to `/view/:view/message/${latestId}` (or `/message/${latestId}` outside a mailbox) instead of `thread/${threadId}`.
  - `MailboxView.vue`:
    - Uses `threading` from session state (`session.ts`).
    - Keys rows and selection by `threaded ? t.threadId : t.latestId`.
    - When `threaded` is `false`, bulk actions (`forSelected`) operate directly on the selected message IDs without calling `fetchThread`.
    - `threadPatched` matches by `threadId` when threaded, or by `latestId` when unthreaded.
  - `ThreadView.vue`:
    - Detects single-message mode from the route (`/message/:id` vs `/thread/:id`).
    - In single-message mode, calls `GET /api/messages/:id`, expands that single message, marks only that message read, and scopes all existing reader actions (`Archive`, `Trash`, `Restore`, `Not spam`, `Always allow`, `Mark as spam`, `Tag`) to that single message. Reply/Compose uses `last.value.threadId` so replies still preserve threading headers.
  - `SettingsView.vue`:
    - Adds a **Display** section with a "Group messages into threads" checkbox/toggle.
    - Toggling saves via `PUT /api/settings/preferences`, updates `session.ts`, triggers `syncNow({ force: true })`, and calls `notifyMailboxChanged()`.

### 6. Web Live Sync Controller (`packages/web/src/mail/sync.ts`)

- Reactive `folderCounts` (`inbox`, `sent`, `archive`, `trash`, `spam`, `tags`) and `lastRev`.
- **WebSocket lifecycle (`startSync()` / `stopSync()`):**
  - Started once authenticated (`AppShell.vue` / `main.ts`), stopped on logout or `401`.
  - Connects to `wss://<host>/api/live` (or `ws://` in local HTTP dev).
  - Keeps the socket open continuously (both focused and tabbed away).
  - On receiving `{ type: "update" }`: calls `syncNow()`.
  - On socket close/error: reconnects with capped exponential backoff (e.g. 1s → 2s → 4s → … → 30s) and calls `syncNow()` on reconnect so nothing missed while offline/asleep is lost.
  - On `visibilitychange` to `"visible"` or browser `"online"` event: if socket is closed, reconnect immediately; always call `syncNow()` (1-row `since` check) to catch anything missed while asleep.
  - **Fallback when `MAILBOX_HUB` is unavailable:** if `/api/live` returns `503` (or WebSocket fails immediately before ever opening on an un-repaired install), fall back to lightweight polling (30s focused / 3 min tabbed away) until the next reload/repair.
- **`syncNow(opts?: { force?: boolean })`:**
  - Calls `fetch("/api/counts" + (!opts?.force && lastRev !== null ? "?since=" + lastRev : ""), { credentials: "same-origin", cache: "no-store" })` (never uses `api()`, so a 401 closes the socket and clears badge without a redirect loop).
  - Coalesces concurrent calls.
  - On `changed: true`: updates `folderCounts`, `lastRev`, `document.title` (`(${inbox}) slopmail` when `inbox > 0`, else `slopmail`), app icon badge (`setBadge(inbox)`), and session `threading` if changed. If `prevRev !== null && res.rev !== prevRev`, calls `notifyMailboxChanged()`.
  - Local mutations (`patchMessages`, `tagMessages`, `markSpam`, `notSpam`, `allowSenders`, `send`, `createTag`, `deleteTag`, `updateAddress`) also call `syncNow({ force: true })` so the originating tab updates immediately even if the socket is momentarily reconnecting.

### 7. Nav Menu Counters (`packages/web/src/components/AppShell.vue`)

- Display unread count next to **Inbox, Sent, Archive, Trash, Spam, and each Tag** in `<nav id="app-nav">`.
- Format: hidden when `0`, exact number for `1..998`, `999+` for `>= 999`.
- Right-aligned (`margin-inline-start: auto`), `font-variant-numeric: tabular-nums`, styled with existing CSS tokens in `tokens.css` (no hard-coded colors).
- Accessible label on each counter so screen readers announce e.g. `3 unread`.

## Decisions Made by the Assistant (for Owner Review)

- **Opaque WebSocket signal (`{ type: "update" }`):** the socket never sends mail content or counts directly; it nudges the client to fetch `/api/counts?since=<rev>`. This guarantees a revoked session's socket can never leak mail data.
- **Origin check on `/api/live`:** verify `Origin` matches the Worker's host on WebSocket upgrade to prevent cross-site WebSocket hijacking.
- **Per-account threading setting** stored in D1 `meta` (like Spam settings), so `/api/badge`, push notifications, and all devices agree.
- **Tab title:** show `(N) slopmail` when Inbox has unread mail so updates are visible in Chrome's tab strip while tabbed away.
- **Counter cap:** `999+` (matching the existing PWA app icon badge), hidden when `0`.
- **Single-message URLs & push notifications:** `/view/:view/message/:id` and `/message/:id` when threading is off, and push notifications link/tag by message ID.
- **Two-pass OTA DO migration (`OTA_SCHEMA = 1`):** `MAILBOX_HUB` goes in separate `durable_objects` / `do_migrations` manifest fields (not `ota.bindings`), so older updaters don't break on pass 1 and `maybeRepair()` automatically attaches the DO + SQLite migration on pass 2 without requiring a CLI run.
- **Fallback if DO binding is missing:** automatically fall back to lightweight polling until OTA repair / CLI deploy adds `MAILBOX_HUB`.

## Left to the Builder

- Exact CSS styling details for the nav counter pill/badge using existing `tokens.css` tokens.
- Whether `MailboxView` preserves existing rows in place while a background refresh is in flight (avoiding visual flicker) before swapping in the refreshed first page.
- Exact test file layout across `packages/worker`, `packages/web`, and `packages/cli`.
