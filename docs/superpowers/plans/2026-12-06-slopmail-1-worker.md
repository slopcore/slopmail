# slopmail Plan 1 of 3: Worker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the per-domain slopmail Worker, which:

- receives catch-all mail into R2 and D1
- applies per-address rules
- threads messages and indexes them for search
- serves a passkey-protected JSON API (mailbox, search, send via Resend with
  by-URL attachments, push)
- purges trash on a cron

**Architecture:** One ES-module Worker with three handlers, `fetch` (Hono app
under `/api/*`), `email` and `scheduled`. Each install has one D1 database
(`DB`) and one R2 bucket (`MAIL`). The worker never parses MIME bodies for
display; it parses only for the search index, bounded by `INDEX_MAX_BYTES`.

**Tech Stack:** TypeScript, Hono 4, postal-mime 2, @simplewebauthn/server 14,
Vitest 4.1+ with @cloudflare/vitest-plugin, wrangler 4, npm workspaces.

**Spec:** `docs/superpowers/specs/2026-12-06-slopmail-design.md`

**Plan series:**

1. Worker (this plan)
2. Web app / PWA, which consumes the API defined here
3. CLI, which deploys this Worker and the web app

## Global Constraints

- Free-plan CPU budget: **10 ms per invocation** for `fetch`, `email` and
  `scheduled`. No handler may do work proportional to attachment size in CPU;
  stream bytes between R2 and the network instead.
- **Store before anything else:** the raw message is written to R2 before any
  step that can fail, except the rule lookup (see Task 4).
- No mail content leaves the Worker except to the authenticated owner and to
  Resend. Push requests carry **no payload**.
- Every `/api/*` route requires a valid session, **except**:
  - `GET /api/health`
  - `POST /api/auth/*`
  - `GET /api/uploads/:id/:exp/:sig`
- Every non-GET `/api/*` request requires the header `X-Slopmail: 1`
  (CSRF), or the Worker responds 403.
- Session cookie:
  - name `sm_session`, `HttpOnly; Secure; SameSite=Strict; Path=/`
  - **30-day sliding** expiry
  - D1 stores the SHA-256 of the cookie value, never the raw value
- Enrollment tokens: **single-use, 1 hour expiry**; D1 stores the SHA-256
  only.
- Trash is purged **30 days** after `trashed_at`.
- Attachment fetch URLs for Resend are HMAC-signed and expire after
  **15 minutes**. They are multi-use.
- Local-parts are stored lowercased. `+` is not special: `amazon+x` is its
  own address.
- Resend: `POST https://api.resend.com/emails`, `Authorization: Bearer
  <RESEND_API_KEY>`, `Idempotency-Key: <message id>`, attachments as
  `{ filename, path }`, threading via `headers: { "In-Reply-To",
  "References" }`. Max 40 MB per email after base64.
- Body text stored in FTS is truncated to **64 KiB** per message, regardless
  of plan.
- IDs are ULIDs (sortable by time).

## Review Focus

1. **Malformed mail** (no `Message-ID`, no `Date`, no `From`, garbage
   headers, 8-bit headers) must still be stored and listed, with fallbacks:
   synthetic message id, arrival time, and `(unknown sender)`. Tested in
   Task 2 and Task 4.
2. **Duplicate delivery:** Email Routing retries when a handler throws after
   storing. The same `Message-ID` arriving twice for the same local-part must
   produce **one** message. Tested in Task 4.
3. **Search input containing FTS5 syntax** (`"`, `*`, `-`, `:`, `(`, `NEAR`,
   `OR`, lone quotes) must return results or an empty list, never a 500.
   Tested in Task 7.
4. **Recipient case:** `Amazon@EXAMPLE.COM` and `amazon@example.com` are one address
   with one rule. Tested in Task 3.
5. **A message near the 25 MiB limit** is stored, indexed on headers and
   snippet only, and doesn't exceed CPU (no full parse). Tested in Task 4.

---

## File Structure

```
package.json                       npm workspaces root ("packages/*")
tsconfig.base.json
packages/worker/
  package.json
  wrangler.jsonc                   dev/test config (CLI generates prod config in Plan 3)
  vitest.config.ts
  migrations/0001_init.sql
  src/
    index.ts                       default export { fetch, email, scheduled }
    env.ts                         Env interface
    util/ids.ts                    newId()
    util/crypto.ts                 sha256Hex, hmacSign/hmacVerify, randomToken
    ingest/parse.ts                parseForIndex()
    ingest/rules.ts                normaliseLocal(), getRule(), setRule()
    ingest/thread.ts               resolveThreadId()
    ingest/handler.ts              handleEmail()
    auth/session.ts                createSession(), readSession(), revoke
    auth/enroll.ts                 createEnrollToken(), consumeEnrollToken()
    auth/webauthn.ts               options/verify helpers
    api/app.ts                     buildApp(): Hono, middleware wiring
    api/middleware.ts              requireSession, requireCsrf
    api/routes/auth.ts
    api/routes/mailbox.ts          list/thread/raw/patch/tags
    api/routes/addresses.ts
    api/routes/search.ts           + toFtsQuery()
    api/routes/send.ts             uploads + send
    api/routes/push.ts             subscribe + notifications/latest
    api/routes/settings.ts         passkeys + sessions
    push/vapid.ts                  vapidAuthHeader()
    push/notify.ts                 notifyAll()
    cron/purge.ts                  purge()
  test/
    apply-migrations.ts
    helpers.ts                     fakeEmail(), loginAs(), api()
    fixtures/*.eml
    *.test.ts
```

---

### Task 1: Monorepo scaffold, worker skeleton, schema

**Files:**
- Create: `package.json`, `tsconfig.base.json`, `.gitignore`
- Create: `packages/worker/{package.json,wrangler.jsonc,vitest.config.ts,tsconfig.json}`
- Create: `packages/worker/migrations/0001_init.sql`
- Create: `packages/worker/src/{index.ts,env.ts,api/app.ts,util/ids.ts}`
- Create: `packages/worker/test/apply-migrations.ts`, `packages/worker/test/health.test.ts`

**Interfaces:**
- Produces:
  - `Env` (`src/env.ts`):
    ```ts
    export interface Env {
      DB: D1Database; MAIL: R2Bucket;
      DOMAIN: string; HOSTNAME: string; SLOPMAIL_VERSION: string;
      INDEX_MAX_BYTES: string; VAPID_PUBLIC_KEY: string; VAPID_PRIVATE_KEY: string;
      SESSION_SECRET: string; RESEND_API_KEY?: string;
    }
    ```
  - `newId(): string` (ULID, via the `ulid` package with WebCrypto PRNG)
  - `buildApp(): Hono<{ Bindings: Env; Variables: { sessionId?: string } }>`
  - Schema: exactly the SQL below. Later tasks use these names.

- [ ] **Step 1: Scaffold the workspace**
  - Root `package.json`: `"private": true, "workspaces": ["packages/*"]`, with
    scripts `"test": "npm test -w packages/worker"`.
  - Worker dev deps: `wrangler@^4`, `vitest@^4.1.0`,
    `@cloudflare/vitest-plugin`, `typescript`, `@cloudflare/workers-types`.
  - Worker deps: `hono@^4`, `postal-mime@^2`, `@simplewebauthn/server@^14`,
    `ulid@^3`.
  - `wrangler.jsonc`:
    - `main: "src/index.ts"`, `compatibility_date: "2026-12-01"`,
      `compatibility_flags: ["nodejs_compat"]`
    - `d1_databases` binding `DB` with `migrations_dir: "migrations"`
    - `r2_buckets` binding `MAIL`
    - `vars` set to dev values: `DOMAIN=example.test`,
      `HOSTNAME=localhost`, `SLOPMAIL_VERSION=0.0.0-dev`,
      `INDEX_MAX_BYTES=262144`, plus dummy `SESSION_SECRET` and VAPID values
    - `triggers.crons: ["17 3 * * *"]`
  - `vitest.config.ts`: the `cloudflareTest(async () => …readD1Migrations…)`
    pattern from the Cloudflare docs, with
    `bindings: { TEST_MIGRATIONS }` and
    `setupFiles: ["./test/apply-migrations.ts"]`.
  - The setup file calls `applyD1Migrations(env.DB, env.TEST_MIGRATIONS)`.

- [ ] **Step 2: Write `migrations/0001_init.sql`**

```sql
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  received_at INTEGER NOT NULL,          -- unix ms
  size INTEGER NOT NULL,
  from_addr TEXT NOT NULL, from_name TEXT,
  to_addrs TEXT NOT NULL,                -- JSON array of strings
  cc_addrs TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL,              -- header value without <>; synthetic if absent
  in_reply_to TEXT,
  thread_id TEXT NOT NULL,
  recipient_local TEXT,                  -- NULL for outbound
  read INTEGER NOT NULL DEFAULT 0,
  in_inbox INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0,
  trashed_at INTEGER,
  has_attachments INTEGER NOT NULL DEFAULT 0,
  auth_results TEXT                      -- JSON {spf,dkim,dmarc}: 'pass'|'fail'|'none'|...
);
CREATE UNIQUE INDEX messages_dedupe ON messages(message_id, recipient_local) WHERE direction = 'in';
CREATE INDEX messages_thread ON messages(thread_id, received_at);
CREATE INDEX messages_view ON messages(trashed_at, archived, in_inbox, received_at);
CREATE INDEX messages_recipient ON messages(recipient_local);

CREATE VIRTUAL TABLE messages_fts USING fts5(
  message_id UNINDEXED, from_text, to_text, subject, body, tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE tags (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, color TEXT);
CREATE TABLE message_tags (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, tag_id)
);

CREATE TABLE addresses (
  local_part TEXT PRIMARY KEY,           -- lowercased
  first_seen INTEGER NOT NULL,
  reviewed INTEGER NOT NULL DEFAULT 0,
  action TEXT NOT NULL DEFAULT 'inbox' CHECK (action IN ('inbox','tag','delete')),
  tag_id TEXT REFERENCES tags(id) ON DELETE SET NULL,
  skip_inbox INTEGER NOT NULL DEFAULT 0,
  dropped_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,                   -- credential id, base64url
  public_key BLOB NOT NULL, counter INTEGER NOT NULL,
  transports TEXT, name TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY, passkey_id TEXT, user_agent TEXT,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE enroll_tokens (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL);

CREATE TABLE uploads (
  id TEXT PRIMARY KEY, filename TEXT NOT NULL, content_type TEXT NOT NULL,
  size INTEGER NOT NULL, created_at INTEGER NOT NULL, message_id TEXT
);
CREATE TABLE push_subscriptions (
  endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
```

R2 key layout:
- `raw/<id>.eml` for inbound mail
- `sent/<id>.json` for the sent manifest
- `uploads/<id>` for attachment uploads

- [ ] **Step 3: Write the failing test `test/health.test.ts`**

```ts
it("GET /api/health reports version without auth", async () => {
  const res = await exports.default.fetch("https://localhost/api/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, version: "0.0.0-dev" });
});
it("migrations created the schema", async () => {
  const r = await env.DB.prepare("SELECT name FROM sqlite_master WHERE name='messages_fts'").first();
  expect(r).not.toBeNull();
});
```

- [ ] **Step 4: Run it and see it fail**
  - Run: `npm test -w packages/worker`
  - Expected: FAIL, because `src/index.ts` doesn't exist yet.

- [ ] **Step 5: Implement the skeleton**
  - `src/index.ts`: default export `{ fetch: (req, env, ctx) =>
    buildApp().fetch(req, env, ctx), email: handleEmailStub, scheduled:
    noop }`. Real handlers arrive in Tasks 4 and 10.
  - `api/app.ts`: route `GET /api/health`.

- [ ] **Step 6: Run the tests and see them pass**
  - Run: `npm test -w packages/worker`
  - Expected: 2 passed.

- [ ] **Step 7: Commit**
  - `git add -A && git commit -m "feat(worker): scaffold workspace, schema, health endpoint"`

---

### Task 2: Parsing for the index

**Files:**
- Create: `packages/worker/src/ingest/parse.ts`
- Create: `packages/worker/test/fixtures/{plain.eml,multipart-attach.eml,html-only.eml,iso-8859-1.eml,rfc2047-subject.eml,malformed.eml,auth-fail.eml}`
- Test: `packages/worker/test/parse.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ParsedIndex {
    messageId: string;            // without <>; `${newId()}@slopmail.invalid` if absent
    inReplyTo: string | null; references: string[];
    fromAddr: string; fromName: string | null;   // '(unknown sender)' if absent
    to: string[]; cc: string[]; subject: string;
    date: number | null;          // unix ms, null if absent/unparseable
    snippet: string;              // first 200 chars of normalised body text, '' if headers-only
    bodyText: string;             // ≤ 64 KiB; '' if headers-only
    hasAttachments: boolean;      // false if headers-only, unless Content-Type is multipart/mixed
    auth: { spf: string; dkim: string; dmarc: string };  // 'none' when absent
    headersOnly: boolean;
  }
  export async function parseForIndex(raw: ArrayBuffer, maxBytes: number): Promise<ParsedIndex>
  ```

- [ ] **Step 1: Write the fixtures and failing tests.** Each assertion is one
  `it`:
  - `plain.eml`: subject, from name and address, `to`, and `date` all as
    written. `snippet` starts with the first body line. `headersOnly`
    false.
  - `multipart-attach.eml` (text + PDF attachment): `hasAttachments` true.
    `bodyText` doesn't contain the base64 of the PDF.
  - `html-only.eml`: `bodyText` has tags stripped
    (`<p>Hello <b>there</b></p>` → `Hello there`) and contains no `<`.
  - `iso-8859-1.eml`: body `caf\xe9` decodes to `café`.
  - `rfc2047-subject.eml`: `=?UTF-8?B?8J+Ri2hp?=` decodes to `👋hi`.
  - `malformed.eml` (no Message-ID, Date or From):
    - `messageId` matches `/@slopmail\.invalid$/`
    - `date` null
    - `fromAddr === "(unknown sender)"`
  - `auth-fail.eml` contains `Authentication-Results: mx.cloudflare.net;
    spf=fail …; dkim=none; dmarc=fail`. Expect
    `auth` to equal `{spf:"fail", dkim:"none", dmarc:"fail"}`. Also check
    that the parser falls back to `ARC-Authentication-Results` when
    `Authentication-Results` is absent.
  - Header-only path: `parseForIndex(plainBuffer, 10)` returns
    `headersOnly: true`, `bodyText: ""`, and the subject still decoded.
  - Truncation: a fixture generated in-test with a 200 KiB text body gives
    `bodyText.length <= 65536`.

- [ ] **Step 2: Run them and see them fail**
  - Run: `npm test -w packages/worker -- parse`
  - Expected: FAIL, because `parseForIndex` isn't defined.

- [ ] **Step 3: Implement `parseForIndex`**
  - If `raw.byteLength > maxBytes`, find the first `\r\n\r\n` (or `\n\n`)
    and feed **only the header block** to `PostalMime.parse` (cheap
    header-only parse). Otherwise parse the whole buffer.
  - `bodyText` = `email.text` ?? strip-tags(`email.html`), with whitespace
    collapsed, then truncated.
  - Parse `auth` from the raw header string with a regex per method
    (`/\bspf=(\w+)/i` etc.).

- [ ] **Step 4: Run them and see them pass**
  - Run: `npm test -w packages/worker -- parse`
  - Expected: all pass.

- [ ] **Step 5: Measure the CPU cost and set the free-plan default**
  - Write `packages/worker/scripts/bench-parse.mjs`. It times
    `PostalMime.parse` in Node over generated messages of 64 KiB, 128 KiB,
    256 KiB, 512 KiB and 1 MiB (text plus a base64 attachment), with
    20 runs each, and prints median ms.
  - Pick the largest size whose median is **≤ 4 ms**. That leaves half the
    10 ms budget for D1 and R2 overhead.
  - Set it as `INDEX_MAX_BYTES` in `wrangler.jsonc`. Record the table and
    the chosen value as a comment in `parse.ts`.
  - Plan 3's CLI uses this value for free accounts and `26214400` (25 MiB)
    for paid accounts.

- [ ] **Step 6: Commit**
  - `git commit -m "feat(worker): bounded MIME parsing for search index"`

---

### Task 3: Address rules and threading

**Files:**
- Create: `packages/worker/src/ingest/rules.ts`, `packages/worker/src/ingest/thread.ts`
- Test: `packages/worker/test/rules.test.ts`, `packages/worker/test/thread.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type AddressAction = "inbox" | "tag" | "delete";
  export interface AddressRule { localPart: string; action: AddressAction; tagId: string | null; skipInbox: boolean; reviewed: boolean; }
  export function normaliseLocal(envelopeTo: string): string;          // "Amazon@EXAMPLE.COM" -> "amazon"
  export async function getOrCreateRule(db: D1Database, localPart: string, now: number): Promise<AddressRule>; // inserts reviewed=0, action=inbox if new
  export async function resolveThreadId(db: D1Database, p: { inReplyTo: string | null; references: string[] }): Promise<string>;
  ```

- [ ] **Step 1: Write the failing tests**
  - `normaliseLocal("Amazon@EXAMPLE.COM")` returns `"amazon"`, and
    `normaliseLocal("amazon+x@example.com")` returns `"amazon+x"`.
  - `getOrCreateRule` on an unknown address inserts a row with
    `reviewed: false` and `action: "inbox"`. A second call returns the
    same row and doesn't bump `first_seen`.
  - After `getOrCreateRule(db, normaliseLocal("AMAZON@x"))` and
    `getOrCreateRule(db, "amazon")`, `SELECT count(*) FROM addresses`
    returns 1.
  - `resolveThreadId`:
    - `inReplyTo` matches an existing message's `message_id`: returns that
      message's `thread_id`.
    - Only a `references` entry matches: returns that thread.
    - Nothing matches: returns a fresh ULID.

- [ ] **Step 2: Run them and see them fail**
  - Run: `npm test -w packages/worker -- rules thread`
  - Expected: FAIL.

- [ ] **Step 3: Implement both modules**
  - `getOrCreateRule` uses `INSERT … ON CONFLICT(local_part) DO NOTHING`
    then `SELECT`.
  - `resolveThreadId` does a single
    `SELECT thread_id FROM messages WHERE message_id IN (…) ORDER BY
    received_at LIMIT 1` over `[inReplyTo, ...references]`, capped at
    20 ids.

- [ ] **Step 4: Run them and see them pass**
  - Run: `npm test -w packages/worker -- rules thread`
  - Expected: all pass.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(worker): address rules and thread resolution"`

---

### Task 4: Email handler

**Files:**
- Create: `packages/worker/src/ingest/handler.ts`, `packages/worker/test/helpers.ts`
- Modify: `packages/worker/src/index.ts` (wire `email`)
- Test: `packages/worker/test/ingest.test.ts`

**Interfaces:**
- Consumes:
  - `parseForIndex` (Task 2)
  - `normaliseLocal`, `getOrCreateRule`, `resolveThreadId` (Task 3)
- Produces:
  - `handleEmail(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void>`
  - Test helper `fakeEmail(raw: string | Uint8Array, to = "me@example.test"): ForwardableEmailMessage`
  - Hook `onStored(env, ctx, messageId)`, which calls `notifyAll` once
    Task 9 exists. Until then it does nothing.

**Order of operations** (this sequencing is the spec's "store first"):

1. `local = normaliseLocal(message.to)`. Then
   `rule = await getOrCreateRule(...)`, wrapped in try/catch. On failure,
   treat the rule as `{action:"inbox"}` so a D1 problem never drops mail.
2. If `rule.action === "delete"`: increment `dropped_count` and return.
   Nothing is written to R2, and the message is **not** rejected.
3. `buf = await new Response(message.raw).arrayBuffer()`, then
   `id = newId()`, then `MAIL.put("raw/"+id+".eml", buf)`.
4. Run `parseForIndex(buf, Number(env.INDEX_MAX_BYTES))` and
   `resolveThreadId`.
5. Run one `DB.batch` that does:
   - `INSERT` into `messages` (with `in_inbox = rule.skipInbox ? 0 : 1`)
   - `INSERT` into `messages_fts`, with `message_id` = our ULID,
     `from_text` = `from_name + " " + from_addr`, `to_text` = to + cc
     joined by spaces, `subject`, and `body` = `bodyText`
   - `INSERT` into `message_tags` if `rule.action === "tag"`

   If it fails on the unique `messages_dedupe` constraint, delete the R2
   object and return without an error, because this is a duplicate
   delivery. Any other error rethrows, so Email Routing retries.
6. Call `ctx.waitUntil(onStored(...))`.

- [ ] **Step 1: Write the failing tests**
  - **Plain delivery:** after `handleEmail(fakeEmail(plain))` there's one
    `messages` row with `recipient_local='me'`, `in_inbox=1`, `read=0`;
    R2 has `raw/<id>.eml` with byte-identical content; FTS `MATCH 'hello'`
    finds it.
  - **Unknown address:** `addresses` gets a row with `reviewed=0`.
  - **`delete` rule:** pre-set `spam` to `delete`. Delivering to
    `spam@example.test` leaves 0 rows in `messages`, R2 listing empty,
    `dropped_count=1`, and `setReject` never called.
  - **`tag` with `skip_inbox`:** the message has `in_inbox=0` and a
    `message_tags` row.
  - **Reply threading:** a message whose `In-Reply-To` is an earlier
    message's id shares its `thread_id`.
  - **Duplicate:** the same fixture delivered twice to the same address
    gives 1 row and 1 R2 object.
  - **Same message, two addresses:** the same fixture to `a@` and `b@`
    gives 2 rows, because these are distinct envelope recipients with
    distinct rules.
  - **Malformed fixture:** one row, with `from_addr='(unknown sender)'` and
    `received_at` within 5 s of now.
  - **Near-limit:** a generated 24 MiB message (a big base64 part) is
    stored in R2, and its row has `snippet=''` (headers-only path).
  - **D1 rule lookup throws** (stub `env.DB.prepare` to throw once): the
    message is still stored with `in_inbox=1`.

- [ ] **Step 2: Run them and see them fail**
  - Run: `npm test -w packages/worker -- ingest`
  - Expected: FAIL.

- [ ] **Step 3: Implement `handleEmail`** following the order of operations
  above, and wire it into `src/index.ts`.

- [ ] **Step 4: Run them and see them pass**
  - Run: `npm test -w packages/worker -- ingest`
  - Expected: all pass.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(worker): inbound email handler with rules, threading, dedupe"`

---

### Task 5: Auth (passkeys, sessions, enrollment, CSRF)

**Files:**
- Create: `packages/worker/src/util/crypto.ts`
- Create: `packages/worker/src/auth/{session.ts,enroll.ts,webauthn.ts}`
- Create: `packages/worker/src/api/middleware.ts`
- Create: `packages/worker/src/api/routes/{auth.ts,settings.ts}`
- Modify: `packages/worker/src/api/app.ts`
- Test: `packages/worker/test/auth.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // util/crypto.ts
  export function randomToken(bytes?: number): string;          // base64url, default 32 bytes
  export async function sha256Hex(s: string): Promise<string>;
  export async function hmacSign(secret: string, data: string): Promise<string>;   // base64url
  export async function hmacVerify(secret: string, data: string, sig: string): Promise<boolean>; // constant-time
  // auth/session.ts
  export async function createSession(db: D1Database, passkeyId: string, ua: string | null): Promise<{ cookie: string }>;
  export async function readSession(db: D1Database, cookieValue: string, now: number): Promise<{ idHash: string } | null>; // slides expiry when < 29 days remain
  // auth/enroll.ts
  export async function createEnrollToken(db: D1Database, now: number): Promise<string>;   // used by CLI via a SQL equivalent in Plan 3
  export async function consumeEnrollToken(db: D1Database, token: string, now: number): Promise<boolean>;
  // test/helpers.ts
  export async function loginAs(): Promise<string>;   // inserts a passkey + session directly, returns Cookie header
  export function api(path: string, init?: RequestInit & { cookie?: string }): Promise<Response>; // adds X-Slopmail: 1 on non-GET
  ```
- Routes:
  - `POST /api/auth/enroll/options {token}` returns
    `PublicKeyCredentialCreationOptionsJSON & {challengeId}`. Registration
    uses `rpID = env.HOSTNAME`, `rpName = "slopmail · " + env.DOMAIN`,
    `userName = "owner@" + env.DOMAIN`, `residentKey: "required"` and
    `userVerification: "required"`.
  - `POST /api/auth/enroll/verify {token, challengeId, response, name?}`
    consumes the token, stores the passkey, then `Set-Cookie`. Returns
    `{ ok: true }`.
  - `POST /api/auth/login/options` returns `…RequestOptionsJSON &
    {challengeId}` (no `allowCredentials`, discoverable).
  - `POST /api/auth/login/verify {challengeId, response}` updates the
    counter, then `Set-Cookie`.
  - `POST /api/auth/logout`
  - `GET /api/me` returns `{ domain, hostname, version, sendingEnabled:
    boolean, vapidPublicKey }`.
  - `GET /api/settings/passkeys` and `DELETE /api/settings/passkeys/:id`.
    Deleting the last passkey is refused with 409.
  - `GET /api/settings/sessions` and `DELETE /api/settings/sessions/:idHash`
  - Challenges are stored in `challenges` with a 5-minute expiry and are
    single-use.
  - The expected origin is `https://${env.HOSTNAME}`. Also allow
    `http://localhost:*` when `HOSTNAME === "localhost"`.

- [ ] **Step 1: Write the failing tests**
  - **Session and CSRF checks:**
    - `GET /api/me` without a cookie gives 401.
    - `GET /api/me` with `loginAs()` gives 200 and
      `{domain:"example.test", sendingEnabled:false, …}`.
    - `POST /api/auth/logout` with the cookie but without `X-Slopmail`
      gives 403.
    - The `Set-Cookie` from `createSession` contains `HttpOnly`, `Secure`,
      `SameSite=Strict` and `Max-Age=2592000`.
    - `readSession` on a session expiring in 10 days pushes `expires_at`
      to now+30d. On an expired session it returns null.
    - The `sessions.id_hash` column doesn't equal the raw cookie value.
  - **Enrollment tokens:**
    - `consumeEnrollToken`: first call true, second call false. A token
      created 61 min ago gives false. A random string gives false.
    - `POST /api/auth/enroll/options` with a bad token gives 403; with a
      good one it gives 200 and `rp.id === "localhost"`.
  - **WebAuthn verification:** use `vi.mock("@simplewebauthn/server")` so
    `verifyRegistrationResponse` / `verifyAuthenticationResponse` resolve
    `{verified:true, …}`. Then:
    - Enroll verify stores a passkey and returns a cookie that works on
      `/api/me`.
    - Reusing a `challengeId` gives 400.
    - When the mocked verify returns `{verified:false}`, the route returns
      401 and creates no session.
  - **Settings:**
    - `DELETE` of the only passkey gives 409.
    - After revoking the current session, `/api/me` gives 401.

- [ ] **Step 2: Run them and see them fail**
  - Run: `npm test -w packages/worker -- auth`
  - Expected: FAIL.

- [ ] **Step 3: Implement it**
  - `requireCsrf` runs on all non-GET `/api/*`.
  - `requireSession` runs on everything except the Global Constraints
    allow-list, and sets `c.set("sessionId", idHash)`.

- [ ] **Step 4: Run them and see them pass**
  - Run: `npm test -w packages/worker -- auth`
  - Expected: all pass.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(worker): passkey enrollment/login, sessions, CSRF"`

---

### Task 6: Mailbox API (views, threads, raw, flags, tags, addresses)

**Files:**
- Create: `packages/worker/src/api/routes/{mailbox.ts,addresses.ts}`
- Modify: `packages/worker/src/api/app.ts`
- Test: `packages/worker/test/mailbox.test.ts`, `packages/worker/test/addresses.test.ts`

**Interfaces:**
- Consumes: `loginAs`, `api`, `fakeEmail`, `handleEmail` (to seed data).
- Produces the following routes. All are session-protected and return JSON
  unless noted.
  ```ts
  type View = "inbox" | "sent" | "archive" | "trash" | `tag:${string}` | `address:${string}`;
  interface ThreadSummary { threadId: string; latestId: string; latestAt: number; subject: string;
    participants: string[]; snippet: string; count: number; unread: number; recipientLocal: string | null;
    newAddress: boolean; tagIds: string[]; hasAttachments: boolean; }
  interface MessageMeta { id: string; direction: "in"|"out"; receivedAt: number; fromAddr: string; fromName: string|null;
    to: string[]; cc: string[]; subject: string; read: boolean; archived: boolean; trashedAt: number|null;
    recipientLocal: string|null; tagIds: string[]; auth: {spf:string;dkim:string;dmarc:string}|null; hasAttachments: boolean; }
  ```
  - `GET /api/threads?view=<View>&before=<latestAt>&limit=50` returns
    `{ threads: ThreadSummary[], nextBefore: number | null }`. Views:
    - `inbox` = `in_inbox=1 AND archived=0 AND trashed_at IS NULL AND
      direction='in'`
    - `sent` = `direction='out' AND trashed_at IS NULL`
    - `archive` = `archived=1 AND trashed_at IS NULL`
    - `trash` = `trashed_at IS NOT NULL`
    - `tag:<id>` = tagged, not trashed
    - `address:<local>` = `recipient_local=<local>`, not trashed

    A thread appears in a view if any of its messages match. `newAddress`
    = the latest message's address has `reviewed=0`.
  - `GET /api/threads/:threadId` returns `{ messages: MessageMeta[] }`,
    ascending by time. Trashed messages are included only when
    `?trash=1`.
  - `GET /api/messages/:id/raw` streams the R2 body.
    - Inbound: `Content-Type: message/rfc822`.
    - Outbound: `application/vnd.slopmail.sent+json` (the manifest shape
      from Task 8).
    - Responses carry `Cache-Control: private, max-age=31536000,
      immutable`.
  - `PATCH /api/messages {ids: string[], set: {read?: boolean; archived?:
    boolean; trashed?: boolean}}` returns `{updated: number}`.
    - `archived:true` also sets `in_inbox=0`.
    - `archived:false` restores `in_inbox=1`.
    - `trashed:true` sets `trashed_at=now`; `false` clears it.
    - ≤ 500 ids per call.
  - `GET /api/tags`, `POST /api/tags {name, color?}`,
    `PATCH /api/tags/:id`, `DELETE /api/tags/:id`
  - `POST /api/messages/tags {ids, add?: string[], remove?: string[]}`
  - `GET /api/addresses` returns `{ addresses: (AddressRule &
    {firstSeen:number; messageCount:number; droppedCount:number})[] }`
  - `PUT /api/addresses/:local {action, tagId?, skipInbox?,
    applyToExisting: boolean}` returns `{ affected: number }`.
    - Always sets `reviewed=1`.
    - With `applyToExisting`, depending on the action:
      - `delete` sets `trashed_at=now` on that address's untrashed
        messages.
      - `tag` adds the tag to them, and if `skipInbox` also sets
        `in_inbox=0`.
      - `inbox` does nothing to existing mail.
    - **Never hard-deletes.**
  - `POST /api/addresses/:local/review` sets `reviewed=1` and leaves the
    rule unchanged (the banner's "Inbox" button).

- [ ] **Step 1: Write the failing tests.** Seed by calling `handleEmail` with
  fixtures to `me@`, `shop@` (three messages) and a reply pair.
  - **Inbox view:**
    - `inbox` lists 1 thread for the reply pair (`count: 2`) plus
      singles.
    - `unread` counts correctly.
    - `newAddress` is true for `shop@`.
  - **Pagination:** with `limit=2`, `nextBefore` is set and the second page
    doesn't repeat threads.
  - **Raw:** returns the exact stored bytes, with
    `content-type: message/rfc822`.
  - **Archive and trash flags:**
    - `PATCH archived:true` removes the thread from `inbox` and shows it in
      `archive`.
    - `trashed:true` shows it in `trash` only; `trashed:false` restores
      it.
  - **Tags:**
    - Creating a tag and adding it shows the thread in `tag:<id>`.
    - Deleting the tag removes the `message_tags` rows.
  - **Address rules:**
    - `PUT /api/addresses/shop {action:"delete", applyToExisting:true}`
      returns `{affected:3}`. All three have `trashed_at` set and
      `SELECT count(*) FROM messages` is still the same (not
      hard-deleted). A later delivery to `shop@` is dropped (Task 4
      behaviour).
    - `PUT … {action:"tag", tagId, skipInbox:true, applyToExisting:false}`
      leaves existing messages untouched (`affected:0`), but new mail is
      tagged and out of the inbox.
  - **Auth:** every route without a cookie gives 401.
  - **Unknown id:** `GET /api/messages/<unknown>/raw` gives 404.

- [ ] **Step 2: Run them and see them fail**
  - Run: `npm test -w packages/worker -- mailbox addresses`
  - Expected: FAIL.

- [ ] **Step 3: Implement the routes.** Thread listing is one SQL query
  grouping by `thread_id` over messages matching the view, ordered by
  `max(received_at) DESC`, keyset-paginated on that max.

- [ ] **Step 4: Run them and see them pass**
  - Run: `npm test -w packages/worker -- mailbox addresses`
  - Expected: all pass.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(worker): mailbox, tags and address-rule API"`

---

### Task 7: Search

**Files:**
- Create: `packages/worker/src/api/routes/search.ts`
- Test: `packages/worker/test/search.test.ts`

**Interfaces:**
- Produces:
  - `toFtsQuery(input: string): string | null`. It splits on whitespace,
    strips every character except Unicode letters, digits, `@`, `.`, `_`
    and `-`, and drops empty tokens. Each token is wrapped as
    `"token"*` and the tokens are joined with a space (implicit AND).
    Returns null when no tokens remain.
  - `GET /api/search?q=&limit=50` returns `{ threads: ThreadSummary[] }`,
    reusing the Task 6 summary builder. It excludes trashed mail, orders
    by bm25 then recency, and returns `{threads:[]}` when `toFtsQuery`
    is null.

- [ ] **Step 1: Write the failing tests**
  - **`toFtsQuery`:**
    - `toFtsQuery("amazon order")` returns `"amazon"* "order"*`.
    - `toFtsQuery('"')`, `toFtsQuery("*")` and `toFtsQuery("  ")` return
      null.
  - **No 500s:** each of `NEAR(a b)`, `a OR b`, `-foo`, `subject:hi`,
    `"unterminated`, `(`, `💥` gives 200 from `/api/search` (Review Focus
    3).
  - **Matching:**
    - Seeded mail: `q=hello` finds the plain fixture by body. `q=café`
      finds the iso-8859-1 fixture. `q=cafe` finds it too
      (remove_diacritics).
    - `q=shop@example` matches on the `to` text.
  - **Exclusions:**
    - Trashed messages aren't returned.
    - Without a cookie the route gives 401.

- [ ] **Step 2: Run them and see them fail**
  - Run: `npm test -w packages/worker -- search`
  - Expected: FAIL.

- [ ] **Step 3: Implement it.** Join `messages_fts.message_id` to
  `messages.id`; the FTS columns are populated by Task 4 and Task 8.

- [ ] **Step 4: Run them and see them pass**
  - Run: `npm test -w packages/worker -- search`
  - Expected: all pass.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(worker): full-text search API"`

---

### Task 8: Uploads and sending via Resend

**Files:**
- Create: `packages/worker/src/api/routes/send.ts`
- Test: `packages/worker/test/send.test.ts`

**Interfaces:**
- Consumes: `hmacSign`/`hmacVerify` (Task 5), `resolveThreadId` (Task 3),
  `newId`.
- Produces:
  - `PUT /api/uploads` with headers `X-Filename` (URI-encoded) and
    `Content-Type`, body = raw bytes. It streams `request.body` into
    `MAIL.put("uploads/"+id, body)` without buffering; requires
    `Content-Length`; rejects > 40 MB with 413. Returns
    `{ id, filename, size }`.
  - `GET /api/uploads/:id/:exp/:sig` is **unauthenticated**. It returns 403
    if `sig` ≠ `hmacSign(SESSION_SECRET, id + "." + exp)` or `exp < now`.
    Otherwise it streams the R2 object with the upload's content type and
    `Content-Disposition: attachment; filename*=UTF-8''…`.
  - `POST /api/send` accepts:
    ```ts
    interface SendRequest { fromLocal: string; fromName?: string; to: string[]; cc?: string[]; bcc?: string[];
      subject: string; text: string; html?: string; replyToMessageId?: string; uploadIds?: string[]; }
    ```
    and returns `{ id: string; threadId: string }`.
  - Sent manifest stored at `sent/<id>.json`:
    ```ts
    interface SentManifest { v: 1; id: string; messageId: string; date: number; from: string; to: string[]; cc: string[]; bcc: string[];
      subject: string; text: string; html: string | null; inReplyTo: string | null; references: string[];
      attachments: { uploadId: string; filename: string; contentType: string; size: number }[]; }
    ```

**`POST /api/send` behaviour:**

1. Responds 409 `{error:"sending_disabled"}` if `RESEND_API_KEY` is
   unset.
2. Validates the input:
   - `fromLocal` must match `/^[a-z0-9._+-]{1,64}$/i`.
   - There must be at least one recipient in `to`, `cc` or `bcc` combined.
   - The total upload size must be ≤ 40 MB / 1.37, which leaves room for
     base64.

   Anything invalid gets a 400.
3. `id = newId()` and `messageId = id + "@" + env.DOMAIN`.
4. If replying, it loads the original's `message_id`, `thread_id` and
   stored references (re-derived from `in_reply_to` plus the original's
   own id). It sets `In-Reply-To: <orig>` and `References` (≤ 20 ids).
5. It calls Resend with:
   - `from: "${fromName} <${fromLocal}@${DOMAIN}>"`
   - `headers: {"Message-ID": "<messageId>", In-Reply-To, References}`
   - `attachments: [{filename, path: signedUrl}]`, where `signedUrl` =
     `https://${HOSTNAME}/api/uploads/${id}/${exp}/${sig}` and
     `exp = now + 15 min`
   - header `Idempotency-Key: id`
6. Resend non-2xx: responds 502 `{error:"resend", status, message}` and
   writes **no** D1 row or manifest.
7. On success:
   - write the manifest
   - insert a `messages` row (`direction='out'`,
     `r2_key="sent/<id>.json"`, `recipient_local=NULL`, `read=1`,
     `in_inbox=0`, `thread_id` = the original's thread or a new one)
   - insert into FTS (same columns as Task 4; `body` = `text`)
   - set `uploads.message_id`

- [ ] **Step 1: Write the failing tests.** Stub `globalThis.fetch` for
  `api.resend.com` and record the request bodies.
  - **Sending disabled:** with no `RESEND_API_KEY` (default test env),
    `/api/send` gives 409. Set it via a per-test env override for the
    remaining tests.
  - **Successful send with attachment:** upload a 3-byte file, then send
    with it.
    - The Resend body has `from` ending `@example.test>` and
      `attachments[0].path` matching
      `^https://localhost/api/uploads/<id>/\d+/[A-Za-z0-9_-]+$`.
    - The request has `Idempotency-Key` equal to the returned id.
    - A `GET` of that path without a cookie returns the 3 bytes.
    - After advancing time 16 min (`vi.setSystemTime`), the same path
      gives 403. A tampered sig gives 403.
  - **Reply:** to a seeded inbound message, the reply's
    `headers["In-Reply-To"]` is `<orig-message-id>`, and the returned
    `threadId` equals the original's thread. `GET
    /api/threads/:threadId` shows both.
  - **Validation:** `fromLocal: "a b"` gives 400. No recipients gives 400.
  - **Resend failure:** a 422 response leads to our 502, with `messages`
    count unchanged and no `sent/` object.
  - **Sent view:** `GET /api/threads?view=sent` contains the new
    thread. The raw route returns the manifest JSON with
    `content-type: application/vnd.slopmail.sent+json`.
  - **Upload limits:** an upload without `Content-Length` gives 411. A
    `Content-Length` over 40 MB gives 413.

- [ ] **Step 2: Run them and see them fail**
  - Run: `npm test -w packages/worker -- send`
  - Expected: FAIL.

- [ ] **Step 3: Implement it.** Write the signed-URL helper as
  `signUploadUrl(env, uploadId, now): Promise<string>` in `send.ts`.

- [ ] **Step 4: Run them and see them pass**
  - Run: `npm test -w packages/worker -- send`
  - Expected: all pass.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(worker): uploads and Resend sending with by-URL attachments"`

---

### Task 9: Web Push (payload-less)

**Files:**
- Create: `packages/worker/src/push/{vapid.ts,notify.ts}`, `packages/worker/src/api/routes/push.ts`
- Modify: `packages/worker/src/ingest/handler.ts` (`onStored` calls `notifyAll`)
- Test: `packages/worker/test/push.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // VAPID_PRIVATE_KEY is a JWK JSON string (P-256, ES256); VAPID_PUBLIC_KEY is the uncompressed point, base64url.
  export async function vapidAuthHeader(env: Env, endpoint: string, now: number): Promise<string>;
  // -> `vapid t=<jwt>, k=<VAPID_PUBLIC_KEY>`; JWT claims: aud = endpoint origin, exp = now+12h, sub = `mailto:postmaster@${DOMAIN}`
  export async function notifyAll(env: Env): Promise<void>;
  // POST to every subscription endpoint, empty body, headers: Authorization, TTL: 86400, Urgency: high.
  // 404/410 -> delete subscription. Other errors ignored.
  ```
  - `POST /api/push/subscribe {endpoint, keys:{p256dh, auth}}` (upsert) and
    `POST /api/push/unsubscribe {endpoint}`
  - `GET /api/notifications/latest` returns `{ items: {id, threadId,
    fromName, fromAddr, subject, receivedAt}[] }`: up to 5 unread inbox
    messages from the last 10 minutes, newest first.

- [ ] **Step 1: Write the failing tests**
  - **JWT:** the JWT from `vapidAuthHeader` verifies with
    `crypto.subtle.verify` against the public key. The test generates a
    keypair and overrides env. `aud` is `https://push.example`.
  - **Notifying subscribers:** with two subscriptions (fetch stub returns
    201 and 410), `notifyAll` POSTs to both with `content-length: 0`/no
    body, and afterwards one subscription remains.
  - **Ingest triggers push:** `handleEmail` with one subscription sends
    exactly one push request. Pass `createExecutionContext()` from
    `cloudflare:test` and await `waitOnExecutionContext(ctx)` before
    asserting.
  - **No content in the push:** no fetch to the push endpoint contains the
    message subject anywhere in the URL, headers or body.
  - **Latest notifications:** `/api/notifications/latest` returns the new
    message, and requires a session (401 without).

- [ ] **Step 2: Run them and see them fail**
  - Run: `npm test -w packages/worker -- push`
  - Expected: FAIL.

- [ ] **Step 3: Implement it.** Use WebCrypto `ECDSA P-256 SHA-256`
  `importKey("jwk")` and `sign`. The raw (r||s) signature is the JWS
  format directly.

- [ ] **Step 4: Run them and see them pass**
  - Run: `npm test -w packages/worker -- push`
  - Expected: all pass.

- [ ] **Step 5: Commit**
  - `git commit -m "feat(worker): payload-less web push on new mail"`

> iOS check, which can't be done in CI: Plan 2's final manual checklist
> covers it. If iOS rejects empty pushes, switch `notifyAll` to an
> aes128gcm payload of `{"id":"<messageId>"}`. That fallback belongs to
> Plan 2's follow-up, not this plan.

---

### Task 10: Cron purge and housekeeping

**Files:**
- Create: `packages/worker/src/cron/purge.ts`
- Modify: `packages/worker/src/index.ts` (wire `scheduled`)
- Test: `packages/worker/test/purge.test.ts`

**Interfaces:**
- Produces: `purge(env: Env, now: number, batch = 50): Promise<{ messages: number; uploads: number }>`.
  Each call does at most `batch` messages so it fits 10 ms. Leftovers are
  picked up by the next daily run.
  - Hard-deletes messages with `trashed_at < now - 30d`: deletes the R2
    object (`raw/` or `sent/`), the `messages_fts` row and the `messages`
    row. `message_tags` cascades. For sent messages it also deletes their
    uploads' R2 objects and rows.
  - Deletes `uploads` with `message_id IS NULL AND created_at < now - 1d`
    (abandoned drafts) and their R2 objects.
  - Deletes expired `sessions`, `challenges`, and `enroll_tokens`.

- [ ] **Step 1: Write the failing tests**
  - **Trash age:** a message trashed 31 days ago is gone from `messages`,
    FTS and R2. One trashed 29 days ago remains.
  - **Batch limit:** with 60 eligible messages and `batch=50`, the first
    call returns `{messages:50}` and the second `{messages:10}`.
  - **Uploads:**
    - An orphan upload 2 days old is removed; a 1-hour-old orphan
      remains.
    - An upload attached to a sent message is kept until that message is
      purged.
  - **Sessions:** an expired session row is gone.

- [ ] **Step 2: Run them and see them fail**
  - Run: `npm test -w packages/worker -- purge`
  - Expected: FAIL.

- [ ] **Step 3: Implement `purge`**, and wire up
  `scheduled: (_, env, ctx) => ctx.waitUntil(purge(env, Date.now()))`.

- [ ] **Step 4: Run them and see them pass**
  - Run: `npm test -w packages/worker`
  - Expected: the full suite passes.

- [ ] **Step 5: Run a type check**
  - Run: `npx tsc --noEmit -p packages/worker`
  - Expected: no errors.

- [ ] **Step 6: Commit**
  - `git commit -m "feat(worker): daily trash purge and housekeeping"`

---

## Not in this plan (by design)

- **Static asset serving for the SPA:** Plan 2 adds the `assets` block to
  `wrangler.jsonc` (`run_worker_first: ["/api/*"]`,
  `not_found_handling: "single-page-application"`).
- **Production wrangler config generation, secrets, Email Routing, DNS and
  Resend domain setup:** Plan 3 (CLI). The CLI inserts enrollment tokens
  with `wrangler d1 execute` using the same SHA-256 scheme as
  `createEnrollToken`.
