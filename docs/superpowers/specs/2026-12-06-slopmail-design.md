# slopmail — design

Date: 2026-12-06
Status: draft, awaiting approval

## Intent

slopmail is a self-hosted Gmail replacement that runs entirely on the user's own
Cloudflare account, on the user's own domains. The motivation is **privacy and
ownership**: no ad-scanning, no profiling, mail stored in infrastructure the user
controls and can export or delete at will. It is shareable: anyone with a
Cloudflare account and a domain can run `npx slopmail` to install it, and run it
again to upgrade.

Scope is **MVP**.

## Goals

- `npx slopmail <domain>` installs slopmail for one domain, end to end,
  interactively: catch-all receiving, sending via Resend, a web app at
  `mail.<domain>`, and passkey login.
- Each domain is a **fully separate install** (own Worker, D1, R2, passkeys,
  Resend key, VAPID keys). Nothing is shared between domains except the
  Cloudflare account and the code.
- Bare `npx slopmail` shows a menu: lists installs found in the account, with
  version and update status, and offers to add a domain, upgrade all or one,
  remove one, or print a passkey setup link.
- One web app that also installs as a PWA on mobile. Nothing is exclusive to
  either platform.
- Runs on Cloudflare free tiers for personal use. The Workers Paid plan ($5/mo)
  improves search indexing of large messages but is never required.

## Non-goals (MVP)

- Gmail or mbox import
- Offline reading (the PWA caches the app shell only, not mail)
- Contacts, scheduled send, signatures, filters beyond per-address rules
- End-to-end or client-held-key encryption (considered and rejected for MVP, see
  Approaches; keep the storage layout open to opt-in encrypted bodies later)
- IMAP/SMTP access for third-party clients
- Multiple users per domain (one owner per install; that owner may have several
  passkeys/devices)
- A domain picker or unified inbox across domains

## Anti-goals (a failure even if it works)

- Mail content reaching any third party beyond Cloudflare (storage, routing) and
  Resend (outbound only). No analytics, no third-party fonts/CDNs, no
  auto-loaded remote images (except from senders the owner has chosen, see
  Reading), no mail content in push payloads.
  Sender pictures are the one outside lookup: when authenticated, non-spam mail
  arrives, the Worker asks the sender's domain for its BIMI logo or site icon
  (not for mailbox providers such as gmail.com) and, if it finds none, asks
  Gravatar for the SHA-256 of the sender's address. It stores what it finds. The
  browser never contacts the sender or Gravatar, and viewing mail fetches
  nothing. The sender can learn that the message arrived and passed the filter;
  Gravatar (Automattic) learns which addresses write to the install.
- Setup that leaves a domain silently half-configured, e.g. MX taken over but no
  Worker receiving. Every step must be idempotent and re-runnable, and failures
  must say exactly what state was left behind.
- Upgrades or removals that lose mail without explicit, typed confirmation.
- Silently taking over a domain's existing mail (MX).

## Constraints and facts

Verified against Cloudflare docs 2026-12-06:

- Workers Free: 100k requests/day, **10 ms CPU per request** (also per cron and
  per email invocation), 50 subrequests per request. Paid: 5 min CPU.
- Static assets: free and unlimited, no CPU cost.
- **Workers Free: 5 cron triggers per account.** Each install therefore has no
  cron of its own. Instead, one account-wide **scheduler Worker** (built by the
  CLI in Plan 3) runs a single every-minute cron, which calls
  `SlopmailEntrypoint.tick()` on every install over a service binding. Each
  install keeps its own `schedule` table, Laravel-style, and runs whatever is
  due. This uses 1 cron per account, so D1's limit of 10 databases is the
  domain cap again. The CLI must redeploy the scheduler whenever a domain is
  added or removed.
- D1 Free: 50 queries per Worker invocation (a batch counts as one); 100 bound
  parameters per statement.
- D1 Free: 5 GB total, 10 databases (D1's own ceiling: 10 domains),
  5M rows read and 100k rows written per day. D1 supports FTS5.
- R2 Free: 10 GB-month, 1M Class A and 10M Class B ops per month, free egress.
- Email Routing: free; messages up to ~25 MiB.

To verify before building:

- Resend free tier (verified 2026-12-06): 3,000 emails/month, 100/day,
  **3 domains**, 40 MB max per email after base64. Attachments can be passed by
  URL (`path`). The send API takes a `headers` object and an `Idempotency-Key`
  header. A 4th+ domain on free Resend is receive-only. The CLI must explain
  this and allow skipping the Resend step.
- Whether iOS Safari accepts payload-less Web Push. Fallback: encrypted payload
  containing only a message id.

## Approaches considered

**Isolation: one install per domain (chosen) vs one shared install.** The user
wants domains kept separate. A shared Worker that switches D1/R2 by hostname has
fewer moving parts, but a single code path would decide whose mail is shown.
Separate installs give hard isolation, one-step deletion, and natural per-domain
passkeys.

**Storage encryption: Cloudflare default (chosen) vs encrypted bodies vs
encrypted nearly everything.** Client-held-key encryption protects against
Cloudflare-account compromise and legal requests for stored data. But
server-side full-text search needs the server to read mail, and client-side
search over several GB is poor on mobile. The user chose full server-side search.
Mitigations instead: setup checks for Cloudflare 2FA and warns, the CLI never
saves its API token, and the app accepts passkey login only.

**Rendering: static SPA + JSON API (chosen) vs server-rendered.** SSR would hit
the 10 ms CPU cap. Static assets are free and cost no CPU.

**CLI deploy mechanism: wrap wrangler (chosen) vs raw Cloudflare API only.**
Wrangler already handles asset upload, D1 migrations, secrets and deploys. Raw
API means reimplementing these. The CLI uses wrangler (pinned npm dependency)
with a user-supplied API token passed via env. It calls the Cloudflare REST API
directly for the things wrangler doesn't do: zones, DNS, Email Routing, plan
detection, discovering installs.

**Frontend: Vue 3 + Vite (builder's call, stated to user).** The user has Vue
tooling. The bundle-size difference vs Svelte or vanilla doesn't matter here.

**Login: passkeys built into slopmail (chosen)** over Cloudflare Access with an
emailed one-time code (ties login to an external mailbox; frequent mobile
re-login) and Access with Google/GitHub (hands login to a third party).

## Architecture

### Repo layout (builder may adjust)

A monorepo with three packages:

- `packages/worker`: a single Worker with three entry points: `fetch` (Hono JSON
  API under `/api/*`, static assets for everything else), `email` (inbound
  mail), `scheduled` (trash purge, housekeeping). D1 migrations live here.
- `packages/web`: the Vue 3 + Vite SPA and PWA (manifest, service worker).
- `packages/cli`: published to npm as `slopmail`. Ships the **prebuilt** worker
  bundle, web assets and migrations, so installing needs no build step. The CLI
  version equals the app version.

### Per-domain resources

For domain `example.com` the slug is `example-com`:

- Worker `slopmail-example-com`, with a Custom Domain `mail.example.com`
- D1 database `slopmail-example-com`
- R2 bucket `slopmail-example-com`
- Worker secrets: `RESEND_API_KEY`, `VAPID_PRIVATE_KEY`, session-signing key
- Worker vars: `DOMAIN`, `SLOPMAIL_VERSION`, `VAPID_PUBLIC_KEY`,
  `INDEX_MAX_BYTES` (set from the detected plan)
- Email Routing catch-all rule for `example.com`, routed to the Worker

**Discovery has no local state.** The Cloudflare account is the source of
truth. The CLI finds installs by listing Workers named `slopmail-*` and reading
their `SLOPMAIL_VERSION`. It works identically from any machine.

### Data model (D1)

The builder owns exact columns. Shape:

- `messages`:
  - `id` (ULID), `r2_key`, `direction` (in/out), `received_at`, `size`
  - `from_addr`, `from_name`, `to_addrs`, `cc_addrs`, `subject`, `snippet`
  - `message_id`, `in_reply_to`, `thread_id`
  - `recipient_local` (which of our addresses it was sent to)
  - `read`, `archived`, `trashed_at`, `has_attachments`
  - `auth_results` (SPF/DKIM/DMARC summary)
- `messages_fts`: FTS5 over from, to, subject, body text. Body text is extracted
  at ingest and truncated per `INDEX_MAX_BYTES`.
- `tags`, `message_tags`
- `addresses`: `local_part`, `first_seen`, `reviewed`, `action`
  (`inbox` | `tag` | `delete`), `tag_id`, `skip_inbox`, `dropped_count`
- `threads`: optional; may be derived
- `passkeys`, `sessions`, `enroll_tokens` (hashed, single-use, 1 h expiry)
- `push_subscriptions`
- `meta`: schema version, etc.

R2 holds raw RFC 822 messages at `raw/<id>.eml`, for both incoming and sent
mail.

### Inbound mail (`email` handler)

1. Stream the raw message into R2. **Storing comes first**, so a later failure
   never loses mail.
2. Parse headers and, if size ≤ `INDEX_MAX_BYTES`, the body text (postal-mime
   or similar). Free plan: a conservative default sized to stay under 10 ms CPU
   (the builder measures and tunes it). Paid plan: effectively unlimited.
   Oversized messages are indexed on headers and snippet only, and their body
   text is truncated in search.
3. Look up the recipient local-part in `addresses`:
   - Unknown address: insert it with `reviewed=0`. The message goes to the
     inbox and the UI flags "new address".
   - `delete`: file the message straight in Trash (read, no notification, no
     spam check) and increment `dropped_count`. It can be restored until the
     30-day purge.
   - `tag`: apply the tag. Tagged mail never lands in the inbox (see Views).
4. Assign `thread_id` from `In-Reply-To`/`References`, then from other
   messages replying to the same one (it may never have arrived here), falling
   back to a new thread.
5. Insert the D1 rows, then fire Web Push via `ctx.waitUntil`.

Mail to the bare domain and to every local-part is caught (catch-all).

**Changing a rule on an address with existing mail** (user's decision): the app
asks each time. Setting Auto-delete asks "Also move the N existing messages to
Trash?". Setting a Tag asks whether to tag existing messages; tagged ones
leave the inbox. Existing mail is never
hard-deleted by a rule change; it goes to Trash and is purged after 30 days
like anything else.

### Reading

The client fetches `GET /api/messages/:id/raw` (streamed from R2) and parses MIME
**in the browser**. Server CPU stays near zero, and full bodies are only
processed on the user's device.

- HTML is sanitized (DOMPurify) and rendered in a sandboxed iframe (`srcdoc`,
  no `allow-scripts`, strict CSP). It has `allow-same-origin` only so the app
  can size the frame to the message; the two must never both be allowed.
- Remote images are blocked by default, with a "load images" toggle per
  message. The owner can choose "always" for a sender (stored per address,
  listed and removable in Settings); it applies only to non-spam mail that
  passes DMARC.
- `cid:` inline images resolve to blob URLs.
- Attachments download as blobs from the parsed message.
- SPF/DKIM/DMARC results show as a warning when they fail.

### Sending

`POST /api/send` forwards to the Resend API. **Large attachments must work on
the free plan without the Worker touching their bytes in CPU** *(builder-check
call)*:

- The browser streams each attachment to `PUT /api/uploads/:id`, which the
  Worker pipes straight into R2 (I/O, not CPU).
- The send request is small JSON (recipients, subject, body, upload ids).
- The Worker passes attachments to Resend **by URL** (Resend's attachment
  `path` field) pointing at a short-lived (15 min, HMAC-signed, multi-use so Resend can
  retry) tokenised
  `/api/uploads/:id/:token` endpoint that streams from R2. The builder verifies
  Resend still supports this; the fallback is a free-plan attachment cap with a
  clear message.
- The stored Sent copy is not a re-encoded `.eml`, because base64-encoding
  large attachments would cost CPU. It's a small JSON manifest in R2 (headers,
  body, attachment refs) plus the attachment objects already uploaded. The
  reader renders it like any other message, and Export turns manifests into
  `.eml` on the user's machine. It may differ byte-for-byte from what Resend
  transmits; that's accepted.

Other sending behaviour:

- From any `local@<domain>`, defaulting to the address the original was sent to
  when replying.
- Sets `In-Reply-To`/`References` on replies.
- The sent copy is stored in R2 and D1 (`direction=out`) and appears in Sent and
  in its thread.
- If no Resend key is configured, compose is disabled with an explanation.

### Search

`GET /api/search?q=` runs FTS5 over from, to, subject and body text, with
simple prefix matching. The query syntax is left to the builder; plain words
are enough for the MVP.

### Auth (passkeys)

- **Enrollment:** the CLI creates a random token, stores its hash in D1 via
  wrangler, and prints `https://mail.<domain>/enroll#<token>` (single-use,
  1 hour). Visiting it registers a WebAuthn passkey (e.g. @simplewebauthn on
  Workers). There is no other way to add a credential; losing all devices means
  running the CLI again for a new link.
- **Login:** a WebAuthn assertion creates a session row and sets an HttpOnly,
  Secure, SameSite=Strict `__Host-sm_session` cookie with a 30-day sliding expiry, capped at 90 days
  from login. Login options store nothing: the challenge travels in a signed, 5-minute id, and only a
  verified login records it (to stop replays), so the public endpoints can't be used to fill D1.
- Removing a passkey needs a fresh passkey assertion as well as the session.
- SPF/DKIM/DMARC are read only from the header block Cloudflare Email Routing prepends to the message;
  a sender-written `Authentication-Results` anywhere else is ignored.
- **Protection:** mutating requests also require a custom header (CSRF belt and
  braces). Every `/api/*` route requires a session, except the enroll and login
  endpoints.
- A settings screen lists passkeys and sessions, with revoke.

### Push notifications

- The CLI generates VAPID keys.
- The app asks permission and stores its subscription in `push_subscriptions`.
- On new inbound mail, the Worker sends a **payload-less** push (VAPID JWT
  signed with WebCrypto).
- The service worker fetches `/api/notifications/latest` from the user's own
  server, using the session cookie, and shows sender and subject.
- **No mail content passes through Apple or Google push services.**
- iOS requires the PWA to be installed to the home screen. The UI says so.

### UI (MVP)

```
┌ mail.example.com ──────────────────────────────────────────┐
│ [Inbox] [Tags ▾] [Addresses] [Sent] [Archive] [Trash]  🔍  ✏️ │
├───────────────────────────────────────────────────────┤
│ ● Amazon      to: amazon@     Your order shipped   10:42 │
│   Mum         to: me@         Sunday?               09:15 │
│ ● NEW ADDRESS  shop@  → [Inbox] [Tag…] [Auto-delete]     │
└───────────────────────────────────────────────────────┘
```

- **Views:** Inbox, per-tag, All Mail, Sent, Archive, Trash, Addresses (all seen
  local-parts with their rule and counts, with a quick filter for unreviewed).
  The Inbox holds only untagged inbound mail: tagging a message moves it out, and
  removing its last tag brings it back unless it is archived. All Mail shows every
  inbound message that isn't archived, spam or trashed, whatever its tags. The
  app badge and title count show unread mail in All Mail (inbox and every tag),
  and push notifications fire for all incoming mail except spam.
- **Actions:** read/unread, archive, trash, restore, tag, reply, reply-all,
  forward, compose.
- **Threads:** conversations are grouped.
- **Trash:** auto-purged after 30 days by the scheduled `purge` task, which deletes the D1 rows and
  R2 objects in small batches to fit 10 ms.
- **Layout:** responsive, with list/detail split on desktop and stacked on
  mobile. Visual styling is left to the builder: familiar, clean, light/dark.

### CLI

Interactive (e.g. @clack/prompts).

**Auth to Cloudflare.** The CLI shows a pre-filled API token creation link with
exactly the needed permissions: Workers Scripts, Custom Domains/Routes, D1, R2,
Zone read, DNS edit, Email Routing edit, account and billing read for plan
detection. The user pastes the token. It is used for this run only and **never
written to disk**. The CLI also reads `CLOUDFLARE_API_TOKEN` from env if set.

**`npx slopmail <domain>`**, new domain:

1. Check the zone exists in the account (otherwise explain how to add it).
2. Check account 2FA where the API allows, and warn if it's off.
3. **Existing mail setup:**
   - **MX records:** show them and require explicit confirmation that mail
     for this domain will move to slopmail. Save a snapshot of the old MX
     records in a Worker var (`MX_SNAPSHOT`) so Remove can offer to restore
     them. *(builder-check call)*
   - **Email Routing already on:** list the existing rules. Specific-address
     rules are kept by default, with a warning that they take priority over
     slopmail's catch-all; the user may choose to delete them. An existing
     catch-all is replaced only after confirmation. *(builder-check call)*
   - **`mail.<domain>` already has a DNS record:** show it and ask for a
     different hostname. The hostname is configurable (default `mail.`) and
     stored as a Worker var (`HOSTNAME`). It drives the WebAuthn RP ID, the
     enrollment link and the PWA scope. *(builder-check call)*
4. Detect the plan and set `INDEX_MAX_BYTES`.
5. Create D1 and R2, apply migrations, generate secrets and VAPID keys, deploy
   the Worker with assets, and attach the `mail.<domain>` custom domain.
6. Enable Email Routing on the zone and create a catch-all rule routed to the
   Worker.
7. Resend (skippable): ask for an API key, create the domain via the Resend API,
   write its DNS records (DKIM, SPF/MX on the bounce subdomain) into Cloudflare
   DNS, trigger verification, poll briefly, and store the key as a secret.
   Explain the free-plan one-domain limit when it applies.
8. Print the passkey enrollment link and next steps (open on phone, add to home
   screen, enable notifications).

Each step checks current state first, so re-running resumes a partially
completed install.

**`npx slopmail <domain>`**, existing install: offers upgrade, passkey link,
export, or remove for that domain.

**Domains are zone apexes only in the MVP** (e.g. `example.com`, not
`lists.example.com`). This avoids several installs sharing one zone's Email Routing.
*(builder-check call)*

**Export** (menu item, also offered during Remove): downloads every raw message
from R2 as `.eml` files into a local folder, plus `metadata.json` with tags,
read/archive/trash state per message, and address rules. It reads D1 with plain
queries, not `d1 export`, which doesn't support FTS5 tables. This fulfils the
"export at will" ownership promise. *(builder-check call)*

**Bare `npx slopmail`**: menu.

```
slopmail v0.3.0 — found 2 installs in your Cloudflare account
  example.com          v0.2.1  ⚠ update available
  example.org   v0.3.0  up to date
? What do you want to do?
  › Add a new domain / Upgrade all / Upgrade one… / Export a domain… /
    Remove a domain… / Print a passkey setup link… / Quit
```

**Upgrade:**

1. Apply pending D1 migrations. Migrations are additive or data-preserving
   only.
2. Deploy the new bundle.
3. Update `SLOPMAIL_VERSION`.

If the deploy fails after migrations, the old Worker keeps running against the
migrated schema, so migrations must stay backward-compatible for one version.
Downgrades are refused.

**Remove:**

1. Show what will be deleted.
2. Offer an Export (see above) first.
3. Require typing the domain to confirm.
4. Remove slopmail's catch-all rule. Disable Email Routing on the zone only if
   no other rules remain; otherwise leave it on and say so. Offer to restore
   the `MX_SNAPSHOT` MX records. Either way, new mail to the domain bounces or
   goes to its previous home rather than vanishing. *(builder-check call)*
5. Delete the Worker, the D1 database, and the R2 bucket (emptied first).
6. Optionally remove the Resend domain and the DNS records slopmail added.

### Testing

- **Worker:** vitest with `@cloudflare/vitest-pool-workers` (D1, R2, email
  handler with fixture `.eml` files covering multipart, attachments, HTML-only,
  non-UTF-8 charsets, and an oversize message).
- **Web:** component tests for the reader's sanitization and sandbox.
- **CLI:** unit tests against a mocked Cloudflare and Resend API, plus a manual
  end-to-end checklist against a real test domain.

## Left to the builder

- Exact schema columns and indexes; API route shapes
- `INDEX_MAX_BYTES` free-plan default (measure CPU against fixture messages)
- Thread derivation details and subject-based fallback
- Visual design, typography, dark mode
- Monorepo tooling (pnpm workspaces suggested) and the release/publish pipeline
- Search query syntax beyond plain words


## API as built (Plan 1, 2026-12-06)

These contract changes were made during the Worker build. The web app (Plan 2) and the CLI (Plan 3) must use these shapes.

### Threads
`GET /api/threads?view=&cursor=&limit=` returns `{ threads, nextCursor }`.
- The cursor is opaque.
- An empty `threads` list with a non-null `nextCursor` means "keep fetching".
- `nextCursor` is `null` only when there is nothing older.

- `view=spam` lists spam threads (spam is excluded from every other view).
- `GET /api/threads/:id` returns only non-spam messages by default; `?spam=1` returns only the thread's spam instead; `?trash=1` returns trashed messages too, spam or not.
- Each `ThreadSummary` has `spamScore` (`number | null`, the highest score among the thread's spam). Each `MessageMeta` has `spam` (boolean), `spamScore` (`number | null`) and `spamCheck` (`"allowed" | "checked" | "failed" | "off" | null`).

### Spam
All under `/api/spam/*`, session-protected.
- `POST /api/spam/mark` takes `{ ids }`. It files those inbound messages as spam (message ids, not threads) and withdraws trust from their senders only. Returns `{ updated }`.
- `POST /api/spam/not-spam` takes `{ ids }`. It returns spam to where the address rule puts it. Returns `{ updated }`.
- `POST /api/spam/allow` takes `{ ids, rescueOthers? }`. It adds the senders to the allow list and does the same as not-spam; with `rescueOthers: true` the senders' other spam comes back too. Returns `{ updated, allowed }`.
- `GET /api/spam/allow` returns `{ addresses: [{ address, createdAt }] }`; `DELETE /api/spam/allow/:address` removes one.
- `GET` and `PUT /api/spam/settings` read and update `{ enabled, threshold }` (threshold 0.5 to 0.99) and return `{ enabled, threshold, available }`; `available` is false when the install has no `AI` binding.
- Spam is purged 30 days after it was filed as spam (`messages.spam_at`), not 30 days after it was received.

### Addresses
`GET /api/addresses?cursor=&limit=&unreviewed=1` returns `{ addresses, nextCursor }`.
- `messageCount` is a stored count.

### Send
`POST /api/send` takes an optional `clientId` (a ULID). The client should always send one and reuse it on retry.
- The response is `{ id, threadId, stored }`.
- `stored:false` means the mail was sent but not recorded.
- Limits: at most 50 recipients and at most 19 attachments.

### Uploads
`GET /api/uploads/:id` is session-protected. Use it to download attachments on sent mail.

### Other
- Every `/api/*` error has a JSON body: `{ error }`.
- Trash purge is the `purge` task in the install's `schedule` table (hourly), run by `tick()`. The Worker config has no cron. The CLI binds the scheduler to the install with `{ service: "slopmail-<slug>", entrypoint: "SlopmailEntrypoint" }`.
- The CLI must:
  - emit `VAPID_PRIVATE_KEY` as a P-256 JWK and `VAPID_PUBLIC_KEY` as an uncompressed base64url point
  - deploy and keep up to date the account-wide scheduler Worker (one cron, every minute)
- The web app's service worker must always show a notification. If `/api/notifications/latest` is empty, it shows "New mail".
