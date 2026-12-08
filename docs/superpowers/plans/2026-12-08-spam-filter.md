# Spam Filter (Clef) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Check mail from unknown senders with Cloudflare's Clef model at ingest and file likely spam into a Spam mailbox, with an exact-address allow list and owner feedback.

**Architecture:** A new `src/spam/` module in the Worker decides each inbound message before its D1 rows are written (allow list → Clef → fail open to inbox). Spam is a `messages.spam = 1` flag with its own thread view, actions API and purge rule. The web app gets a Spam mailbox, spam actions and a Settings section; the CLI adds the Workers AI binding and bumps `OTA_SCHEMA`.

**Tech Stack:** Cloudflare Workers + D1 + R2 + Workers AI (`@cf/cloudflare/clef-flash`), Hono, vitest (`@cloudflare/vitest-plugin`), Vue 3 + vitest/happy-dom, Node CLI.

**Spec:** `docs/superpowers/specs/2026-12-08-spam-filter-design.md`

## Global Constraints

- Model `@cf/cloudflare/clef-flash`, request selector `model: "clef-flash"`, one `noul` question with id `spam`; answer at `answers.spam.noul` (probability 0–1).
- Binding name `AI`, optional in `Env` (`AI?: Ai`); a missing binding means "off".
- Clef timeout 3000 ms. Body text in `state` cut to 8000 characters.
- Threshold default `0.8`, settable 0.5–0.99. `spam_enabled` default `1` (on for every install).
- Spam purged 30 days after `received_at`.
- Allow list is exact, lowercased addresses only. No call cap of our own.
- Every failure path ends with the message in the inbox, never lost or hidden.
- Spam: no tag from the address rule at ingest, no push, not in the badge count.
- `OTA_SCHEMA` = 2 in both `packages/cli/scripts/ota-manifest.mjs` and `packages/worker/src/update/ota.ts`.
- Commit types: `feat(worker)`, `feat(web)`, `feat(cli)`; tests-only commits use `test:`. Commit trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Don't push.
- Web: colours only via `tokens.css` tokens, icons inline SVG in `NavIcon.vue`, breakpoint 900px, no inline scripts.
- Run `npm test -w packages/<pkg>` and `npm run typecheck -w packages/<pkg>` for each package touched before each commit.

## Review Focus

1. **A spam message in a thread with real mail** (a spammer replying to a thread, or the owner marking one reply as spam): the inbox thread must still show, minus the spam message, and the Spam view shows only the spam one. Test in Task 1 (`thread endpoint splits spam and non-spam in one thread`).
2. **Clef returns junk or a non-number** (`answers` missing, `noul` NaN or out of 0–1): treat as a failed check, inbox. Test in Task 3 (`malformed answer is a failed check`).
3. **Sender address case and display names** (`Anna@Shop.COM` allowed as `anna@shop.com`): matching is lowercase everywhere (allow list, sent recipients, sender stats). Tests in Task 3 and Task 5.
4. **Unarchive / untag / tag-delete on a spam message** must not put it back in the inbox. Test in Task 2 (`in_inbox writers leave spam alone`).
5. **Quota notice racing** across concurrent deliveries on the same day: exactly one notice. Test in Task 4 (`second quota failure the same day sends no second notice`).

---

### Task 1: Schema, spam view and spam-aware reads

**Files:**
- Create: `packages/worker/migrations/0003_spam.sql`
- Modify: `packages/worker/src/api/threads.ts` (View, parseView, viewWhere, ThreadSummary, MessageMeta, summary query)
- Modify: `packages/worker/src/api/routes/mailbox.ts` (GET `/threads/:threadId`)
- Modify: `packages/worker/src/api/routes/search.ts` (exclude spam)
- Test: `packages/worker/test/view-plans.test.ts`, `packages/worker/test/mailbox.test.ts`, `packages/worker/test/search.test.ts`

**Interfaces:**
- Produces: `View` gains `"spam"`. `MessageMeta` gains `spam: boolean; spamScore: number | null; spamCheck: SpamCheck | null` where `export type SpamCheck = "allowed" | "checked" | "failed" | "off"` (exported from `threads.ts`). `ThreadSummary` gains `spamScore: number | null` (max `spam_score` over the matching messages with `spam = 1`; null when none). `GET /api/threads/:id?spam=1` returns only `spam = 1` messages; without it only `spam = 0`.
- Schema (later tasks rely on these names): `messages.spam INTEGER NOT NULL DEFAULT 0`, `messages.spam_score REAL`, `messages.spam_check TEXT`; tables `spam_allow(address TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`, `spam_senders(address TEXT PRIMARY KEY, received INTEGER NOT NULL DEFAULT 0, marked_spam INTEGER NOT NULL DEFAULT 0, marked_not_spam INTEGER NOT NULL DEFAULT 0)`, `sent_recipients(address TEXT PRIMARY KEY)`; `meta` rows `spam_enabled='1'`, `spam_threshold='0.8'` (`INSERT OR IGNORE`).

- [ ] **Step 1: Write failing tests**
  - `view-plans.test.ts`: add `"spam"` to `views` with expected index `messages_v_spam`; `address:shop` still expects `messages_v_address`.
  - `mailbox.test.ts` `thread endpoint splits spam and non-spam in one thread`: seed two inbound messages in thread `t1`, the first with `spam_score = 0.1, spam_check = 'checked'`, the second with `spam = 1, spam_score = 0.93, spam_check = 'checked'`; `GET /api/threads/t1` returns 1 message with `spam: false`; `?spam=1` returns 1 message with `spam: true, spamScore: 0.93, spamCheck: "checked"`.
  - `mailbox.test.ts` `spam view lists only spam threads`: `GET /api/threads?view=spam` returns `t1` with `spamScore: 0.93`; `view=inbox` returns `t1` with `spamScore: null` (the non-spam message has `spam_score = 0.1`, which must not show); a thread whose only message is spam does not appear in `view=inbox` or `view=address:<local>`.
  - `search.test.ts` `search skips spam`: a spam message matching the query is not returned.
- [ ] **Step 2: Run** `npm test -w packages/worker -- view-plans mailbox search` — expect FAIL (no `spam` column / view).
- [ ] **Step 3: Write `0003_spam.sql`**: the columns, tables and meta rows above; `CREATE INDEX messages_v_spam ON messages(received_at, id) WHERE spam = 1 AND trashed_at IS NULL;`; drop and recreate `messages_v_address` with `AND spam = 0` appended to its WHERE; The spam purge reuses `messages_v_spam`. Backfill `sent_recipients` with `INSERT OR IGNORE … SELECT DISTINCT lower(j.value) FROM messages m, json_each(m.to_addrs) j WHERE m.direction = 'out'` and the same for `cc_addrs`.
- [ ] **Step 4: Implement** `viewWhere("spam")` = `"m.spam = 1 AND m.trashed_at IS NULL"`; address view gets `AND m.spam = 0` (literal, matching the recreated index); tag view sql gets `AND m.spam = 0`; inbox predicate unchanged (spam rows have `in_inbox = 0`); archive and trash unchanged. `parseView` accepts `"spam"`. Thread endpoint adds `spam = ?` filter from `?spam=1`, selects and maps the three new columns. Summary query computes `max(CASE WHEN m.spam = 1 THEN m.spam_score END)`. Search adds `m.spam = 0` to its predicate.
- [ ] **Step 5: Run** `npm test -w packages/worker && npm run typecheck -w packages/worker` — expect PASS.
- [ ] **Step 6: Commit** `feat(worker): spam schema, Spam view and spam-aware thread reads`

### Task 2: Keep spam out of the inbox everywhere else; purge; sent recipients

**Files:**
- Modify: `packages/worker/src/api/routes/mailbox.ts` (`restoreOrphans`, PATCH `archived`)
- Modify: `packages/worker/src/api/routes/addresses.ts:101-111` (rule-change paths)
- Modify: `packages/worker/src/cron/purge.ts`
- Modify: `packages/worker/src/api/routes/send.ts` (record recipients)
- Test: `packages/worker/test/mailbox.test.ts`, `addresses.test.ts`, `purge.test.ts`, `send.test.ts`

**Interfaces:**
- Consumes: Task 1 schema.
- Produces: `sent_recipients` filled on every send (to, cc, bcc, lowercased, `INSERT OR IGNORE`, in the same batch as the message insert).

- [ ] **Step 1: Write failing tests**
  - `mailbox.test.ts` `in_inbox writers leave spam alone`: for a spam message, PATCH `archived: false`, removing its last tag, and deleting a tag it carries each leave `in_inbox = 0, spam = 1`.
  - `addresses.test.ts`: setting rule `tag` + `skip_inbox` on an address does not tag its spam (`message_tags` empty for it); setting `delete` with move-to-trash trashes its spam too (`trashed_at` set).
  - `purge.test.ts` `purges spam older than 30 days`: spam with `received_at = now - 31d` is gone from `messages`, `messages_fts`, R2; spam at `now - 29d` and non-spam at `now - 31d` remain; `addresses.message_count` decremented.
  - `send.test.ts` `records recipients`: sending to `To: Anna@Shop.com`, cc `b@x.io`, bcc `c@y.io` leaves rows `anna@shop.com`, `b@x.io`, `c@y.io` in `sent_recipients`.
- [ ] **Step 2: Run** the four test files — expect FAIL.
- [ ] **Step 3: Implement**: `restoreOrphans` and PATCH `archived=false` add `spam = 0` to their conditions (`in_inbox = CASE WHEN direction = 'in' AND spam = 0 THEN ? ELSE 0 END`); the address tag and skip-inbox statements add `AND spam = 0`; the trash statement is unchanged. In `purge.ts` extract the per-round delete body into `deleteMessages(env, msgs): Promise<number>` and run a second phase selecting `WHERE spam = 1 AND trashed_at IS NULL AND received_at < ? ORDER BY received_at LIMIT ?` within the same D1 budget. In `send.ts` push one `INSERT OR IGNORE INTO sent_recipients (address) VALUES (?)` per distinct lowercased recipient (at most `MAX_RECIPIENTS`; chunk if needed for D1's 100-param limit).
- [ ] **Step 4: Run** `npm test -w packages/worker && npm run typecheck -w packages/worker` — expect PASS.
- [ ] **Step 5: Commit** `feat(worker): keep spam out of the inbox, purge it after 30 days, record sent recipients`

### Task 3: Spam decision module (allow list + Clef)

**Files:**
- Create: `packages/worker/src/spam/decide.ts`
- Modify: `packages/worker/src/env.ts` (`AI?: Ai`)
- Test: `packages/worker/test/spam-decide.test.ts`

**Interfaces:**
- Consumes: Task 1 tables and meta keys.
- Produces:
  ```ts
  export interface SpamInput { fromAddr: string; fromName: string | null; recipientLocal: string; subject: string;
    auth: { spf: string; dkim: string; dmarc: string } | null; hasAttachments: boolean; bodyText: string; addressIsNew: boolean }
  export interface SpamDecision { spam: boolean; score: number | null; check: SpamCheck; quotaExhausted: boolean }
  export async function decideSpam(env: Env, input: SpamInput): Promise<SpamDecision>
  export async function spamSettings(db: D1Database): Promise<{ enabled: boolean; threshold: number }>
  export function isQuotaError(e: unknown): boolean
  ```
  `decideSpam` never throws.

- [ ] **Step 1: Write failing tests** (fake `AI` object passed via `{ ...env, AI: fake }`; `fake.run` is a `vi.fn`):
  - `off when disabled or no binding`: `spam_enabled='0'` → `{spam:false, score:null, check:"off"}`, `run` not called; same with `AI` undefined.
  - `allowed sender skips Clef`: `spam_allow` has `anna@shop.com`, input from `Anna@Shop.COM` → `check:"allowed"`, `run` not called.
  - `mailed sender skips Clef`: `sent_recipients` has `anna@shop.com` → `check:"allowed"`.
  - `above threshold is spam`: `run` resolves `{answers:{spam:{noul:0.93}}}` → `{spam:true, score:0.93, check:"checked"}`; called with model id `@cf/cloudflare/clef-flash` and payload `model:"clef-flash"`, `questions.spam.type:"noul"`, `state.sender` equal to the `spam_senders` row counts (`received`, `markedSpam`, `markedNotSpam`), `state.body.length <= 8000`.
  - `below threshold is not spam`: `noul:0.5` → `{spam:false, score:0.5, check:"checked"}`; custom `spam_threshold='0.4'` makes it spam.
  - `malformed answer is a failed check`: `{}` and `{answers:{spam:{noul:"x"}}}` → `{spam:false, score:null, check:"failed", quotaExhausted:false}`.
  - `timeout is a failed check`: `run` never resolves; with fake timers advance 3000 ms → `check:"failed"`.
  - `quota error is flagged`: `run` rejects with `isQuotaError`-matching error → `check:"failed", quotaExhausted:true`; any other error → `quotaExhausted:false`.
- [ ] **Step 2: Run** `npm test -w packages/worker -- spam-decide` — expect FAIL.
- [ ] **Step 3: Implement** `decideSpam` in `src/spam/decide.ts`: one D1 batch reads settings, `spam_allow`, `sent_recipients` and `spam_senders` for the lowercased sender; then `env.AI.run("@cf/cloudflare/clef-flash", payload)` raced against a 3000 ms timeout. Question instructions: `"Is this email unsolicited bulk mail, a scam, or phishing, rather than mail the recipient would want?"`. `state` is the JSON object from the spec (`from`, `fromName`, `to`, `subject`, `auth`, `hasAttachments`, `body`, `sender: {received, markedSpam, markedNotSpam}`, `addressFirstSeen`). `isQuotaError`: before writing it, look up the Workers AI error codes page (Cloudflare docs, "Workers AI errors") for the daily free-allocation error and match its code and message text; note the source in a comment. If the docs give nothing usable, match `/4006|daily free allocation|neurons/i` and say so in the commit message.
- [ ] **Step 4: Run** `npm test -w packages/worker && npm run typecheck -w packages/worker` — expect PASS.
- [ ] **Step 5: Commit** `feat(worker): spam decision via allow list and Clef`

### Task 4: Ingest integration and quota notice

**Files:**
- Modify: `packages/worker/src/ingest/handler.ts`
- Create: `packages/worker/src/spam/notice.ts`
- Modify: `packages/worker/src/ingest/rules.ts` (`getOrCreateRule` also returns `created: boolean`, from the insert's `meta.changes === 1`; feeds `SpamInput.addressIsNew`)
- Test: `packages/worker/test/ingest.test.ts`, `packages/worker/test/spam-notice.test.ts`

**Interfaces:**
- Consumes: `decideSpam`, `SpamInput`, `SpamDecision` (Task 3).
- Produces: `export async function sendQuotaNotice(env: Env, now: number): Promise<boolean>` (true when it stored a notice). Message id `spam-quota-<YYYY-MM-DD>@<DOMAIN>`, from `slopmail@<DOMAIN>`, subject `Spam checking paused until 00:00 UTC`.

- [ ] **Step 1: Write failing tests**
  - `ingest.test.ts` `spam goes to Spam`: fake AI returns 0.95 → row `spam=1, in_inbox=0, spam_score=0.95, spam_check='checked'`, no `message_tags` row even when the address rule is `tag`, push `notifyAll` not called (spy as existing push tests do), `spam_senders.received = 1`.
  - `ham goes to inbox`: 0.1 → `spam=0, in_inbox=1, spam_check='checked'`, address tag applied.
  - `AI failure delivers to inbox`: `run` rejects → `spam=0, in_inbox=1, spam_check='failed'`, push sent.
  - `delete rule never calls Clef`: rule `delete` → `run` not called.
  - `spam-notice.test.ts` `quota failure sends one notice per day`: two deliveries with quota errors on the same day → exactly one message with subject `Spam checking paused until 00:00 UTC` in the inbox, raw object in R2; a third delivery the next UTC day sends a second notice.
  - `second quota failure the same day sends no second notice`: two `sendQuotaNotice` calls run concurrently (`Promise.all`) → one returns true, one false, one row.
- [ ] **Step 2: Run** `npm test -w packages/worker -- ingest spam-notice` — expect FAIL.
- [ ] **Step 3: Implement**: in `handleEmail`, after `parseForIndex` call `decideSpam` (skip entirely for `delete`, which already returns earlier). Insert with `spam`, `spam_score`, `spam_check`; `in_inbox = 0` when spam; skip the tag insert when spam; add `INSERT INTO spam_senders (address, received) VALUES (lower(?), 1) ON CONFLICT(address) DO UPDATE SET received = received + 1` to the batch; skip `onStored` when spam. When `decision.quotaExhausted`, `ctx.waitUntil(sendQuotaNotice(env, now))`. `sendQuotaNotice` claims the day with `INSERT INTO meta (key, value) VALUES ('spam_quota_notice_day', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value <> excluded.value` and proceeds only if `meta.changes === 1`; builds a small RFC 822 text message (body: mail is arriving unchecked until 00:00 UTC; Workers Paid removes the daily limit; spam checking can be turned off in Settings → Spam), stores it in R2 and D1 the same way inbound mail is stored (reuse a helper extracted from `handleEmail` rather than duplicating the insert), then calls `notifyAll`.
- [ ] **Step 4: Run** `npm test -w packages/worker && npm run typecheck -w packages/worker` — expect PASS.
- [ ] **Step 5: Commit** `feat(worker): file spam at ingest and notify when the AI quota runs out`

### Task 5: Spam actions and settings API

**Files:**
- Create: `packages/worker/src/api/routes/spam.ts`; mount at `/api/spam` in `src/api/app.ts` behind the existing auth middleware
- Test: `packages/worker/test/spam-api.test.ts`

**Interfaces:**
- Consumes: Task 1 schema.
- Produces (JSON, `ids` validated like `isIds` in `mailbox.ts`, max 500):
  - `POST /api/spam/not-spam {ids}` → `{updated}`: for each inbound spam message: `spam=0`; apply its address rule (tag if rule is `tag`; `in_inbox = 0` if `skip_inbox`, else 1); `spam_senders.marked_not_spam += 1` per message.
  - `POST /api/spam/mark {ids}` → `{updated}`: inbound non-spam → `spam=1, in_inbox=0, archived=0`; `marked_spam += 1`; delete the sender from `spam_allow` and `sent_recipients`.
  - `POST /api/spam/allow {ids, rescueOthers: boolean}` → `{updated, allowed: string[]}`: does not-spam for `ids`, inserts each sender into `spam_allow`; with `rescueOthers`, also does not-spam for every other spam message from those senders.
  - `GET /api/spam/allow` → `{addresses: {address, createdAt}[]}` newest first; `DELETE /api/spam/allow/:address` → `{ok}`.
  - `GET /api/spam/settings` → `{enabled, threshold, available}` (`available` = `env.AI` present); `PUT /api/spam/settings {enabled?, threshold?}` → same shape; threshold must be a number in [0.5, 0.99] else 400.

- [ ] **Step 1: Write failing tests** for each endpoint's effect above, including: not-spam on a message whose address rule is `tag`+`skip_inbox` ends with the tag and `in_inbox=0`; mark on an allowed, previously-mailed sender removes both rows; `allow` lowercases `Anna@Shop.COM`; `rescueOthers` moves the sender's other spam; threshold `0.3` → 400; unauthenticated → 401.
- [ ] **Step 2: Run** `npm test -w packages/worker -- spam-api` — expect FAIL.
- [ ] **Step 3: Implement** `spam.ts` with batched statements (chunk ids at 90 for D1's parameter limit).
- [ ] **Step 4: Run** `npm test -w packages/worker && npm run typecheck -w packages/worker` — expect PASS.
- [ ] **Step 5: Commit** `feat(worker): spam actions, allow list and settings API`

### Task 6: Web — Spam mailbox and actions

**Files:**
- Modify: `packages/web/src/api/types.ts` (View `"spam"`, `MessageMeta`/`ThreadSummary` fields from Task 1), `packages/web/src/api/endpoints.ts`
- Modify: `packages/web/src/components/AppShell.vue` (nav link `/view/spam` after Trash), `NavIcon.vue` (`spam` icon: a shield with an exclamation line, stroke style matching the others)
- Modify: `packages/web/src/views/MailboxView.vue`, `packages/web/src/components/ThreadRow.vue`, `packages/web/src/views/ThreadView.vue`
- Test: `packages/web/test/mailbox-view.test.ts`, `thread-view.test.ts`, `app-shell.test.ts`, `icons.test.ts`

**Interfaces:**
- Consumes: Task 5 endpoints.
- Produces in `endpoints.ts`: `thread(id, { trash?, spam? })` (adds `spam=1`), `notSpam(ids)`, `markSpam(ids)`, `allowSenders(ids, rescueOthers)`, `spamAllowList()`, `removeAllowed(address)`, `spamSettings()`, `saveSpamSettings(s)`. `notSpam`/`markSpam`/`allowSenders` call `refreshBadge()` like `patchMessages`.

- [ ] **Step 1: Write failing tests**
  - `app-shell`: a "Spam" nav link to `/view/spam`.
  - `mailbox-view` (view `spam`): rows show the score as `97%` (from `spamScore: 0.97`); toolbar has `data-action="not-spam"` and `data-action="allow"` and Trash, no Archive; "Not spam" fetches each selected thread with `{spam: true}` and calls `notSpam` with the inbound message ids, then removes the rows. A banner line reads "Spam is deleted after 30 days."
  - `mailbox-view` (view `inbox`): toolbar has `data-action="mark-spam"` calling `markSpam`.
  - `thread-view`: opened from `/view/spam/...` calls `thread(id, {spam: true})` and shows Not spam / Always allow; from inbox shows Mark as spam. "Always allow" asks via an in-page confirm (`<dialog>`, not `window.confirm`) "Also move other spam from <address> to the inbox?" and passes the answer as `rescueOthers`. A message with `spamCheck: "failed"` shows the note "Not checked for spam".
  - `icons`: `spam` icon exists.
- [ ] **Step 2: Run** `npm test -w packages/web` — expect FAIL.
- [ ] **Step 3: Implement** following existing patterns (`act` in `MailboxView.vue`, `act` in `ThreadView.vue`, router `/view/:view`).
- [ ] **Step 4: Run** `npm test -w packages/web && npm run typecheck -w packages/web` — expect PASS.
- [ ] **Step 5: Commit** `feat(web): Spam mailbox with Not spam, Always allow and Mark as spam`

### Task 7: Web — Settings → Spam

**Files:**
- Modify: `packages/web/src/views/SettingsView.vue` (new `<section aria-labelledby="s-sp">`, heading "Spam", placed after Notifications)
- Test: `packages/web/test/secondary-views.test.ts` (or a new `settings-spam.test.ts`)

**Interfaces:**
- Consumes: `spamSettings`, `saveSpamSettings`, `spamAllowList`, `removeAllowed` (Task 6).

- [ ] **Step 1: Write failing tests**: section renders a checkbox "Check mail for spam" bound to `enabled`; a range input 50–99 (%) for the threshold, saved on change as `threshold/100`; the allow list with a "Remove" button per address calling `removeAllowed`; when `available` is false, the checkbox is disabled with the text "Spam checking needs the AI binding: run npx slopmail to update this install."; a fixed note: "Unknown senders' mail is sent to Cloudflare Workers AI (Clef) to check. Cloudflare keeps no copy. The free plan covers about 2,000 emails a day."
- [ ] **Step 2: Run** `npm test -w packages/web` — expect FAIL.
- [ ] **Step 3: Implement** the section.
- [ ] **Step 4: Run** `npm test -w packages/web && npm run typecheck -w packages/web` — expect PASS.
- [ ] **Step 5: Commit** `feat(web): spam settings and allow list`

### Task 8: CLI — AI binding and OTA schema

**Files:**
- Modify: `packages/cli/src/wrangler.ts` (`installConfig` adds `ai: { binding: "AI" }`)
- Modify: `packages/cli/src/cf/workers.ts` (reading settings: recognise `type: "ai"`, expose `hasAi: boolean`)
- Modify: `packages/cli/src/flows/install.ts` and `upgrade.ts` (one `ui.note` line after deploy)
- Modify: `packages/cli/scripts/ota-manifest.mjs`, `packages/worker/src/update/ota.ts` (`OTA_SCHEMA = 2`)
- Modify (only if needed, see Step 3): `packages/cli/src/cf/preflight.ts`
- Test: `packages/cli/test/wrangler.test.ts`, `install.test.ts`, `upgrade.test.ts`, existing OTA-schema match test

**Interfaces:**
- Consumes: nothing from earlier tasks at runtime (the Worker tolerates a missing `AI`).

- [ ] **Step 1: Write failing tests**: `installConfig(...)` output has `ai: { binding: "AI" }`; workers settings with a `{type: "ai", name: "AI"}` binding report `hasAi: true`; install and upgrade flows print a note containing "Spam checking is on" and "Settings → Spam".
- [ ] **Step 2: Run** `npm test -w packages/cli` — expect FAIL.
- [ ] **Step 3: Implement**; bump both `OTA_SCHEMA` constants to 2. Check the Cloudflare docs (`mcp__cloudflare__docs` or developers.cloudflare.com) for whether deploying a Worker with a Workers AI binding through the API needs an API-token permission beyond Workers Scripts Edit; if it does, add it to `PERMISSION_GROUP_KEYS` and its preflight probe, with a test. Record what you found in the commit message either way. Note line: `Spam checking is on: mail from unknown senders is checked by Cloudflare Workers AI. Turn it off in Settings → Spam.`
- [ ] **Step 4: Run** `npm test` (root: every package + release scripts) and `npm run typecheck -w packages/cli` — expect PASS.
- [ ] **Step 5: Commit** `feat(cli): add the Workers AI binding for spam checking`

### Task 9: Docs

**Files:**
- Modify: `docs/superpowers/HANDOFF.md` (status line, open item: verify Clef quota error text and token permission in the local trial), `README` if it lists features

- [ ] **Step 1:** Update the docs; **Commit** `docs: spam filter status and trial checks`
