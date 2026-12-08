# Spam filter (Clef)

Design, 2026-12-08. Extends `2026-12-06-slopmail-design.md`, which listed "filters beyond per-address rules"
as a non-goal; this lifts that for spam only.

## Why

The owner gets random unsolicited mail. Per-address rules (one address per site, auto-delete when it leaks)
don't help with mail from strangers to addresses the owner actually uses. The owner wants unknown senders
checked by AI and spam kept out of the inbox, with an allow list for senders that should never be checked.

## Goals

- Mail from allowed senders goes straight through, with no AI call.
- Everything else is checked by Cloudflare's Clef decision model; likely spam goes to a Spam mailbox, not the
  inbox.
- The owner's feedback (Not spam / Mark as spam / Always allow) changes later decisions.
- When the AI quota runs out, mail still arrives and the owner is told.

## Non-goals

- Domain-wide allow entries. The owner chose **exact address only**.
- A block list. "Mark as spam" feeds the AI's sender history instead (below); per-address auto-delete
  already covers blocking an address of the owner's own.
- Training or fine-tuning Clef (not available through the API).
- Checking outbound mail.

## Anti-goals

- Losing or hiding real mail. Every failure path ends in the inbox.
- Spam pinging the phone or counting on the app badge.

## Approaches

- **A. Check before filing (picked by the owner).** In the `email` handler, after the raw message is in R2
  and parsed, call Clef, then insert the row already in Inbox or Spam. No inbox flicker, no push for spam,
  smallest change.
- B. File first, check in `waitUntil`, then move. Spam flashes in the inbox, and push has to wait anyway.
- C. Batch-check on the scheduler tick. Spam sits in the inbox for minutes; adds work to every install's tick.

## How it works

### Inbound order (`packages/worker/src/ingest/handler.ts`)

1. Address rule lookup, as today. `delete` still drops the message before anything else.
2. Store raw bytes in R2, parse, as today.
3. Spam decision, only when the check is enabled and the message would otherwise be kept:
   1. **Allowed sender:** `from_addr` (lowercased) is in `spam_allow`, or the owner has ever sent mail to
      that address (an outbound message lists it in `to_addrs`/`cc_addrs`). → not spam, no AI call.
   2. **Otherwise:** call Clef (below). `p >= threshold` → spam.
   3. **Any failure** (error, timeout, bad response) → not spam. Quota exhaustion additionally triggers the
      notice (below).
4. Insert the D1 rows. A spam message gets `spam = 1, in_inbox = 0` and is not tagged by an address `tag`
   rule (owner can still tag it after rescuing). No push for spam.

### Clef call

- Model `@cf/cloudflare/clef-flash` (9B, $0.038 per M input tokens, 24K-token context, zero data
  retention), through a new Workers AI binding `AI`.
- One `noul` question, e.g. `spam: "Is this email unsolicited bulk mail, a scam or phishing?"`.
- `state` is JSON: `from`, `fromName`, `to` (the recipient local part), `subject`, `auth` (SPF/DKIM/DMARC from
  `auth_results`), `hasAttachments`, `body` (parsed body text, cut to about 8,000 characters), and `sender`
  history:
  - `received`: earlier messages from this address,
  - `markedSpam`: how many of them the owner marked as spam,
  - `markedNotSpam`: how many the owner rescued from Spam,
  - `ownerReplied`: always false here (repliers are allowed outright), kept so the shape is stable.
  - `addressFirstSeen`: whether this is the first mail ever to this local part (catch-all noise signal).
- Timeout 3 s (`AbortSignal`/`Promise.race`); the handler then treats it as not spam.
- Store the probability on the message (`spam_score`) so Spam can show it and the owner can tune the
  threshold.

### Feedback

- **Not spam** (Spam view): `spam = 0, in_inbox = 1`, counts toward `markedNotSpam` for that sender.
- **Always allow** (Spam view and message view): does "Not spam", adds the sender to `spam_allow`, and asks
  whether to rescue the sender's other messages currently in Spam.
- **Mark as spam** (any inbox message): `spam = 1, in_inbox = 0`, counts toward `markedSpam`; if the sender is
  in `spam_allow` it is removed.
- History counts come from a small `spam_senders` table (address → received, marked_spam, marked_not_spam)
  updated on ingest and on each action, so the ingest path does one indexed lookup, not a scan.

### Quota exhausted

- Only possible on the Workers Free plan (Paid bills overage instead). Resets 00:00 UTC.
- When the Clef call fails with the quota error, the message goes through unchecked, and slopmail injects
  one notice email into the inbox at most once per UTC day (`meta` key `spam_quota_notice_day`): from
  `slopmail@<DOMAIN>`, subject "Spam checking paused until 00:00 UTC", body explaining that mail is arriving
  unchecked and that Workers Paid removes the limit. Stored like any inbound message (R2 raw + D1 row), so it
  needs no new UI and does push like normal mail.
- The builder must confirm how the binding reports quota exhaustion (error code/message) and match on that;
  other errors don't send the notice.

### Data (migration `0003_spam.sql`)

- `messages`: add `spam INTEGER NOT NULL DEFAULT 0`, `spam_score REAL`.
- Inbox predicate is unchanged in SQL terms because spam rows have `in_inbox = 0`; but Archive/Tag/Address
  views must exclude `spam = 1` (builder checks every `viewWhere` branch and search).
- New view `spam`: `m.spam = 1 AND m.trashed_at IS NULL`, with a partial index like the others.
- Spam is purged 30 days after it arrived, by the existing hourly `purge` task (same path as Trash). Moving a
  message out of Spam stops this.
- `spam_allow (address TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`.
- `spam_senders (address TEXT PRIMARY KEY, received INTEGER, marked_spam INTEGER, marked_not_spam INTEGER)`.
- Settings in `meta`: `spam_enabled` (`0`/`1`), `spam_threshold` (default `0.8`).
- Sender-has-been-mailed check: needs an efficient lookup of outbound recipients. Builder's call between an
  indexed table filled on send (`sent_recipients`) plus a one-off backfill in the migration, or a query over
  existing data if it stays cheap.

### Web app

- Nav: a **Spam** mailbox below Trash, using a new `NavIcon` line icon.
- Spam list rows show the score (e.g. `97%`) and two actions: **Not spam**, **Always allow**.
- Message view: **Mark as spam** for inbox mail; **Not spam** / **Always allow** for spam.
- Settings → Spam: on/off switch, threshold slider (50–99%), the allow list with remove buttons, and a
  line on what it costs (free daily allowance; the AI sees message text; zero data retention).
- Badge and push: unchanged code paths, spam is already excluded via `in_inbox = 0`.

```
Spam                                          emptied after 30 days
┌───────────────────────────────────────────────────────────────────┐
│ Prize Dept    You've won a…      97%   [Not spam] [Always allow] │
│ Shop Deals    50% off today      71%   [Not spam] [Always allow] │
└───────────────────────────────────────────────────────────────────┘
```

### CLI and over-the-air updates

- Add the Workers AI binding (`ai: { binding: "AI" }`) to the deploy config in `packages/cli/src/wrangler.ts`
  and handle the `ai` binding type when reading existing settings (`packages/cli/src/cf/workers.ts`).
- ~~Bump `OTA_SCHEMA` to 2~~ (superseded 2026-12-08: that stranded every older install). The binding is
  listed in `deploy-settings.json` `bindings`, OTA deploys add it, and an install that got the new code
  without it repairs itself from the web app. See HANDOFF "Versions and over-the-air updates".
- The builder checks whether the CLI's API token needs an extra permission for an AI binding and updates
  the token link and preflight if so.
- Default (**owner's decision**): **on for every install, new and upgraded.** The CLI says so in one line
  with how to turn it off (Settings → Spam). The Worker must cope with a missing `AI` binding (treat as
  disabled).
- **No call cap of our own (owner's decision).** Cloudflare's limits are the limit: the daily free quota on
  Workers Free (then the quota notice), billed usage on Workers Paid.

## Calls made after the builder check (designer's calls; the owner can overrule)

- **Spam is defined by `spam = 1` alone.** `in_inbox = 0` also means "tag + skip_inbox", so every writer of
  `in_inbox` (`restoreOrphans` in `api/routes/mailbox.ts`, the rule-change paths in `addresses.ts`, archive /
  move-to-inbox actions) gets `AND spam = 0`, and every view and search excludes `spam = 1` except Spam.
- **Address rules and spam:** at ingest a spam message gets no tag. **Not spam** applies the address's rule
  then: its tag, and `skip_inbox` if set, so a rescued message lands where it would have without the filter.
  Changing a rule to Auto-delete moves that address's spam to Trash too (it is "existing mail" like any
  other); changing it to Tag leaves spam alone.
- **Threads:** Spam is a thread view like the others (`viewWhere` + `scanSql`), listing threads that contain
  a `spam = 1` message and showing only those messages. Other views and the thread page hide spam
  messages. Row buttons act on the spam messages of that thread.
- **"Has been mailed":** recipients from `to`, `cc` and `bcc` of outbound mail, lowercased, in a new
  `sent_recipients (address PRIMARY KEY)` table filled on send, with a backfill from existing sent mail in
  the migration (bcc is only known for mail sent after this change, unless stored today). Mailing an
  address allows it permanently, as with the allow list; **Mark as spam** on that sender overrides it
  (adds a `blocked_from_auto_allow` flag on `sent_recipients`, or deletes the row: builder's call).
- **Unchecked mail is visible:** `spam_score` stays NULL when no check ran (allowed sender, error, timeout,
  quota, disabled). The message view shows a small "not spam-checked" note when NULL and the check was
  enabled but failed; the builder records why in a `spam_check` column (`allowed|checked|failed|off`).
- **Purge:** spam older than 30 days goes through the same delete path as Trash (R2 object, FTS row,
  `message_tags`, `addresses.message_count`). The builder makes that path select on
  `spam = 1 AND received_at < now - 30 d` as well as `trashed_at`. Rescue only touches rows still present.
- **Counts:** the nav shows no counts today, so Spam shows none either (the sketch's "(12)" is dropped).
  `spam_senders.received` counts every inbound message from the sender, spam or not.
- **Quota notice:** written directly as a stored inbound message, skipping the address rule and spam
  check, with `message_id` `spam-quota-<YYYY-MM-DD>@<DOMAIN>` so the dedupe index makes concurrent
  attempts harmless. The `meta` day key is claimed with `INSERT … ON CONFLICT DO UPDATE … WHERE value <> ?`
  and only the call that changed the row sends it.

## Left to the builder

- Exact Clef question wording, tuned against a few real spam and ham samples.
- Body-length cut and HTML-to-text choice for `state`.
- Whether `spam_senders.received` is updated in the insert batch or best-effort afterwards.
- UI layout details within the existing conventions (tokens, breakpoint, inline SVG icons).
