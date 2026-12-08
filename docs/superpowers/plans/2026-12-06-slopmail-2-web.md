# slopmail Plan 2 of 3: Web App / PWA Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the slopmail web client as a single Vue 3 SPA. The Worker serves it as static assets at `mail.<domain>`, and it installs as a PWA on mobile.

The client covers:
- passkey login and enrollment
- inbox, conversation and folder views
- a safe email reader
- compose, reply and forward with attachments
- search
- tags and address rules
- settings
- push notifications

**Architecture:**
- `packages/web` is a Vite + Vue 3 + TypeScript SPA with no UI framework. Plain CSS uses `light-dark()` tokens for theming.
- The Worker serves the built assets (`run_worker_first: ["/api/*"]`, SPA fallback), so the app and API share one origin.
- Email MIME is parsed **in the browser** (postal-mime) and rendered into a sandboxed `srcdoc` iframe after DOMPurify sanitization.
- A hand-written service worker caches the app shell and handles push.

**Tech Stack:** Vue 3, vue-router 4, Vite, TypeScript, postal-mime, DOMPurify, webauthn-polyfills, ulid, Vitest + @vue/test-utils + happy-dom, Playwright (one e2e task).

**Spec:** `docs/superpowers/specs/2026-12-06-slopmail-design.md`. Read the "API as built" section and the UI, Reading, Sending, Auth and Push sections. Plan 1 (`docs/superpowers/plans/2026-12-06-slopmail-1-worker.md`) built the API this app consumes.

## Global Constraints

### Same origin and requests
- **No third-party network requests from the app**, ever. There are no CDNs, no web fonts, no analytics, and no remote images unless the user opts in for a specific message. All assets are bundled and self-hosted.
- Every API call is same-origin with `credentials: "same-origin"`.
- Every non-GET call sends `X-Slopmail: 1`.
- API errors are JSON `{ error }`. A **401 anywhere** clears client state and routes to `/login?next=<current path>`. The login page itself never redirects on 401.

### Email rendering
Email HTML never enters the app document.
- It is rendered only inside `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc=…>`. That sandbox has **no** `allow-scripts`, `allow-same-origin` or `allow-forms`.
- The `srcdoc` starts with `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:<REMOTE>; font-src data:">`.
  - `<REMOTE>` is empty by default.
  - It becomes ` https:` only after the user clicks "Load images" for that message.
- HTML is sanitized with DOMPurify **in every browser**. The native Sanitizer's default strips `style`, which email layout needs, and it isn't in Safari.
- DOMPurify config:
  - `FORBID_TAGS`: `script`, `base`, `meta`, `link`, `form`, `input`, `button`, `textarea`, `select`, `object`, `embed`, `iframe`, `frame`, `frameset`. SVG is DOMPurify's default-safe profile with no scripts.
  - Allow inline `style`.
  - A hook rewrites every link to `target="_blank" rel="noopener noreferrer"`.
  - The hook drops any `href` that isn't `http:`, `https:` or `mailto:`.
  - The hook moves remote `src`/`srcset`/`background` into `data-sm-src` attributes so they can be restored only on opt-in.
- `cid:` images resolve to `data:` URLs built from the message's inline parts.
- The iframe document is forced to `color-scheme: light` with a white background. Emails are designed for light backgrounds.

### App document CSP
The Worker serves `public/_headers` with this CSP:

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self'; frame-src 'self' about:; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
```

It also sends `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`. `img-src https:` is present only so the user's per-message opt-in can work, because srcdoc iframes inherit the parent's CSP.

### Threads paging
- `GET /api/threads` returns `{threads, nextCursor}`.
- An empty `threads` list with a non-null `nextCursor` means **keep fetching**.
- The client auto-fetches up to **5** consecutive empty pages. After that it shows a "Load older" button rather than spinning.

### Send
- Each compose session generates one ULID `clientId` and **reuses it on every retry** of that draft.
- A `stored:false` response shows "Sent, but not saved to Sent". It does not report an error and does not retry.
- Caps are 50 recipients and 19 attachments. Enforce them in the UI before calling the API.

### Push
- The service worker **always** shows a notification on `push`.
- If `/api/notifications/latest` is empty or fails, it shows "New mail".
- Notification click focuses or opens `/thread/<threadId>`, or `/` if there's no threadId.

### Accessibility
- Every interactive control is a real `<button>`, `<a>` or `<input>` with a visible label or `aria-label`.
- Use semantic landmarks (`header`, `nav`, `main`).
- Focus moves to the reader heading when a thread opens.

### Theming
- `<meta name="color-scheme" content="light dark">`.
- `:root { color-scheme: light dark }`.
- All colours are `light-dark()` tokens in `src/styles/tokens.css`.

### Types
`packages/web/src/api/types.ts` mirrors the Worker's response shapes exactly:
- `ThreadSummary` and `MessageMeta` from `packages/worker/src/api/threads.ts`
- `SentManifest` from `packages/worker/src/api/routes/send.ts`
- the `/api/me`, addresses, tags, passkeys and sessions JSON

Keep the field names identical. The e2e task catches drift.

## Review Focus

1. **A hostile HTML email** must execute nothing and load nothing remote until opted in. Hostile here means `<script>`, `onerror=`, `javascript:` links, `<meta http-equiv=refresh>`, `<form>`, `<base href>`, CSS `url(https://…)`, `srcset`, `<link rel=stylesheet>`, `<iframe>`, or an SVG with script. Tested in Task 4 (unit) and Task 9 (e2e, real browser).
2. **Paging past empty pages:** an empty page with a non-null cursor keeps fetching, up to 5 empties, then shows "Load older". There's no infinite spinner and no duplicates. Tested in Task 3.
3. **A send that fails mid-flight and is retried** reuses the same `clientId`. A `stored:false` response is shown as sent-but-unsaved, not as an error. Tested in Task 6.
4. **Session expiry mid-use:** any 401 sends the user to `/login?next=…`, and the user returns there after logging in, with no redirect loop. Tested in Task 1 and Task 2.
5. **Malformed or undecodable raw email** (garbage MIME, unknown charset, a parser throw) shows a readable fallback (plain text of the raw source plus a ".eml download") instead of a blank pane or a crash. Tested in Task 4.

---

## File Structure

```
packages/web/
  package.json  vite.config.ts  tsconfig.json  vitest.config.ts  index.html
  public/_headers  public/manifest.webmanifest  public/icons/*.png  public/sw.js
  src/
    main.ts  App.vue  router.ts
    styles/tokens.css  styles/base.css
    api/client.ts        fetch wrapper: ApiError, 401 handling, X-Slopmail
    api/types.ts         response types (mirror of worker)
    api/endpoints.ts     one typed function per route
    auth/passkey.ts      enroll(), login() using WebAuthn JSON helpers
    mail/paging.ts       createThreadPager()
    mail/parse.ts        parseRawMessage(), parseSentManifest()
    mail/render.ts       buildSrcdoc(), sanitizeEmailHtml()
    mail/compose.ts      createDraft(), sendDraft()
    push/subscribe.ts    enablePush(), pushState()
    views/LoginView.vue EnrollView.vue MailboxView.vue ThreadView.vue ComposeView.vue
          SearchView.vue AddressesView.vue TagsView.vue SettingsView.vue
    components/AppShell.vue ThreadRow.vue MessageCard.vue EmailFrame.vue
               NewAddressBanner.vue RuleDialog.vue AttachmentList.vue
  test/*.test.ts
  e2e/*.spec.ts  playwright.config.ts
packages/worker/wrangler.jsonc        (modify: assets block)
```

---

### Task 1: Scaffold, Worker asset serving, API client

**Files:**
- Create: `packages/web/{package.json,vite.config.ts,vitest.config.ts,tsconfig.json,index.html}`
- Create: `packages/web/src/{main.ts,App.vue,router.ts,styles/tokens.css,styles/base.css}`
- Create: `packages/web/src/api/{client.ts,types.ts,endpoints.ts}`, `packages/web/public/_headers`
- Modify: `packages/worker/wrangler.jsonc`, root `package.json` (scripts `build`, `test` covering both packages)
- Test: `packages/web/test/client.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // api/client.ts
  export class ApiError extends Error { status: number; code: string }
  export function onUnauthorized(handler: () => void): void;               // App registers the redirect
  export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T>;
  // adds X-Slopmail on non-GET, JSON body from `json`, parses JSON; non-2xx -> ApiError(status, body.error ?? "http_"+status);
  // 401 -> calls the onUnauthorized handler (unless path starts with /api/auth/), then throws.
  // endpoints.ts: me(), threads(view, cursor?), thread(id, {trash?}), rawMessage(id): Promise<Response>,
  //   patchMessages(ids, set), tagMessages(ids, add?, remove?), tags(), createTag(name,color?), renameTag(id,name,color?),
  //   deleteTag(id), addresses({cursor?, unreviewed?}), setAddressRule(local, rule), reviewAddress(local),
  //   search(q), upload(file, onProgress?): Promise<{id,filename,size}>, send(req): Promise<{id,threadId,stored}>,
  //   passkeys(), deletePasskey(id), sessions(), revokeSession(idHash), logout(),
  //   pushSubscribe(sub), pushUnsubscribe(endpoint), notificationsLatest()
  ```
- Worker `wrangler.jsonc` gains:
  ```jsonc
  "assets": { "directory": "../web/dist", "binding": "ASSETS",
              "not_found_handling": "single-page-application", "run_worker_first": ["/api/*"] }
  ```
- Router routes:
  - `/login`
  - `/enroll`
  - `/` (redirects to `/view/inbox`)
  - `/view/:view`
  - `/thread/:id`
  - `/search`
  - `/compose`
  - `/addresses`
  - `/tags`
  - `/settings`
  - A global guard calls `me()` once per app load. On 401 it redirects to `/login?next=`. `/login` and `/enroll` are exempt.

- [ ] **Step 1: Scaffold the package and wire it to the Worker.**
  - `npm create vite`-style files written by hand.
  - Dev deps: `vite`, `@vitejs/plugin-vue`, `vue-tsc`, `vitest@^4.1`, `@vue/test-utils`, `happy-dom`, `typescript`.
  - Deps: `vue@^3`, `vue-router@^4`, `postal-mime@^2`, `dompurify@^3`, `webauthn-polyfills`, `ulid@^3`.
  - Vite dev server proxies `/api` to `http://localhost:8787` (`wrangler dev`).
  - Put the exact CSP from Global Constraints in `public/_headers` under `/*`.
- [ ] **Step 2: Write the failing tests in `test/client.test.ts`.** Stub `fetch`.
  - A POST sends `X-Slopmail: 1` and a JSON body.
  - A GET does not send `X-Slopmail`.
  - A 404 with `{error:"not_found"}` throws an `ApiError` with status 404 and code `not_found`.
  - A non-JSON 500 throws code `http_500`.
  - A 401 on `/api/threads` calls the registered unauthorized handler exactly once.
  - A 401 on `/api/auth/login/verify` does not call it.
- [ ] **Step 3: Run the tests and see them fail.**
  - Run: `npm test -w packages/web`
  - Expected: FAIL.
- [ ] **Step 4: Implement `client.ts`, `endpoints.ts`, `types.ts`, the router guard and a minimal `App.vue`.**
  - Field names in `types.ts` must match the Worker types exactly. Copy them from the worker source.
- [ ] **Step 5: Run the tests and see them pass.**
  - Run: `npm test -w packages/web && npx vue-tsc --noEmit -p packages/web`
  - Expected: PASS and clean.
  - Also run `npm run build -w packages/web`. Expected: `packages/web/dist/index.html` exists.
- [ ] **Step 6: Commit.**
  - `git commit -m "feat(web): scaffold SPA, API client, worker asset serving"`

---

### Task 2: Passkey enroll and login

**Files:**
- Create: `packages/web/src/auth/passkey.ts`
- Create: `packages/web/src/views/{LoginView.vue,EnrollView.vue}`
- Test: `packages/web/test/passkey.test.ts`, `packages/web/test/login-view.test.ts`

**Interfaces:**
- Consumes: `api`, endpoints (Task 1). Worker routes:
  - `POST /api/auth/enroll/options {token}` returns creation options JSON plus `challengeId`.
  - `POST /api/auth/enroll/verify {token, challengeId, response, name?}`
  - `POST /api/auth/login/options` returns request options JSON plus `challengeId`.
  - `POST /api/auth/login/verify {challengeId, response}`
- Produces:
  ```ts
  export type PasskeyResult = { ok: true } | { ok: false; reason: "cancelled" | "unsupported" | "exists" | "server" | "invalid_token" };
  export async function enrollPasskey(token: string, name?: string): Promise<PasskeyResult>;
  export async function loginWithPasskey(): Promise<PasskeyResult>;
  ```
- Behaviour:
  - Import `webauthn-polyfills` first.
  - Split `challengeId` off the options. Pass the rest to `PublicKeyCredential.parseCreationOptionsFromJSON` / `parseRequestOptionsFromJSON`, then call `navigator.credentials.create`/`get`, then `credential.toJSON()`.
  - Map errors: `NotAllowedError`/`AbortError` → `cancelled`; `InvalidStateError` → `exists`; no `PublicKeyCredential` → `unsupported`; enroll options 403 → `invalid_token`; any other API failure → `server`.
  - When enroll verify fails and `PublicKeyCredential.signalUnknownCredential` exists, call it with `rpId: options.rp.id`. Never derive the RP ID from `location`.
- Views:
  - **EnrollView** reads the token from `location.hash` and removes it from the URL with `history.replaceState`. It offers a "Device name" field and a "Create passkey" button. On success it goes to `/`.
  - **LoginView** has one "Sign in with passkey" button. On success it goes to `next` if `next` is a same-origin path starting with `/`, otherwise `/`. It shows a friendly message per failure reason.
  - There's no username field, because the account is single-owner with discoverable credentials.

- [ ] **Step 1: Write the failing tests.** Mock `navigator.credentials` and the `PublicKeyCredential` statics.
  - **Enroll:** a happy path sends `toJSON()` output and `challengeId` to verify and returns `{ok:true}`.
  - **Cancel:** `NotAllowedError` gives `cancelled`, and verify is never called.
  - **Bad token:** enroll options 403 gives `invalid_token`.
  - **Login:** a happy path returns `{ok:true}`.
  - **LoginView redirects:**
    - With `next=/thread/abc`, the router ends at `/thread/abc`.
    - With `next=https://evil.example/` it ends at `/`.
    - With `next=//evil.example` it ends at `/`.
  - **EnrollView:** after mount, the token is gone from `location.hash`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `npm test -w packages/web -- passkey login-view`
  - Expected: FAIL.
- [ ] **Step 3: Implement `passkey.ts` and both views.**
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/web -- passkey login-view`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(web): passkey enrollment and login"`

---

### Task 3: App shell, mailbox list and paging

**Files:**
- Create: `packages/web/src/mail/paging.ts`
- Create: `packages/web/src/components/{AppShell.vue,ThreadRow.vue,NewAddressBanner.vue,RuleDialog.vue}`
- Create: `packages/web/src/views/MailboxView.vue`
- Test: `packages/web/test/paging.test.ts`, `packages/web/test/mailbox-view.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ThreadPager { threads: Readonly<Ref<ThreadSummary[]>>; loading: Ref<boolean>; done: Ref<boolean>;
    needsManualLoad: Ref<boolean>; loadMore(): Promise<void>; reset(): Promise<void>; }
  export function createThreadPager(fetchPage: (cursor?: string) => Promise<{ threads: ThreadSummary[]; nextCursor: string | null }>,
    opts?: { maxEmptyPages?: number /* default 5 */ }): ThreadPager;
  ```
- Behaviour of `loadMore()`:
  - It fetches pages until it gets at least one thread or `nextCursor` is null.
  - After `maxEmptyPages` consecutive empty pages it sets `needsManualLoad` and stops. A later `loadMore()` call resets that counter.
  - It de-duplicates by `threadId`.
  - It sets `done` when `nextCursor` is null.
  - Concurrent calls coalesce.
- **AppShell:**
  - Nav links: Inbox, Sent, Archive, Trash, Tags (a list from `tags()`), Addresses, Settings.
  - A search box that navigates to `/search?q=`.
  - A Compose button.
  - Desktop (≥ 900px, container query or media query): list and reader side by side.
  - Mobile: stacked layout.
- **MailboxView:**
  - Renders `ThreadRow`s for `/view/:view`, where view is `inbox | sent | archive | trash | tag:<id> | address:<local>`.
  - Infinite scroll uses an `IntersectionObserver` sentinel that calls `loadMore()`.
  - Row checkboxes and toolbar actions cover archive, trash, restore and read/unread. They act on **whole threads**: for each selected thread, fetch `GET /api/threads/:id` (with `?trash=1` in the trash view), then send one `PATCH /api/messages` with all of its message ids.
- **ThreadRow** shows:
  - participants
  - subject
  - snippet
  - date (`Intl.DateTimeFormat`, today shown as time)
  - unread weight
  - count
  - attachment icon
  - tag chips
  - `to: <local>@` (from `recipientLocal`)
- **NewAddressBanner:** when a row has `newAddress`, the banner offers three actions:
  - **Keep in inbox:** `POST /api/addresses/:local/review`.
  - **Tag…:** opens `RuleDialog`.
  - **Auto-delete:** opens `RuleDialog`.
- **RuleDialog:**
  - Built on native `<dialog>` with `showModal()`.
  - It asks "Also apply to the N existing messages?". The default is unchecked. N comes from the address's `messageCount`.
  - It calls `PUT /api/addresses/:local {action, tagId?, skipInbox?, applyToExisting}`.
  - For Auto-delete it states that existing messages go to Trash, not straight to deletion.

- [ ] **Step 1: Write the failing tests.**
  - **Pager draining empty pages:** pages `[[], c1] → [[], c2] → [[t1], null]` give one `loadMore()` result of `[t1]`, `done=true`, and exactly 3 fetches.
  - **Pager stopping at the cap:** 6 consecutive empty pages with cursors give `needsManualLoad=true` after 5 fetches. A second `loadMore()` makes progress.
  - **Pager de-dup:** a thread repeated across pages appears once.
  - **Pager coalescing:** two simultaneous `loadMore()` calls make one fetch sequence.
  - **MailboxView rows:** rows render the subject and `to: shop@`.
  - **Banner:** shows for `newAddress`. Clicking "Keep in inbox" calls the review endpoint.
  - **RuleDialog:** the confirm checkbox defaults to unchecked, and submitting sends `applyToExisting:false`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `npm test -w packages/web -- paging mailbox-view`
  - Expected: FAIL.
- [ ] **Step 3: Implement the pager, the shell, the view and the components.**
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/web -- paging mailbox-view`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(web): app shell, mailbox views with bounded paging, address rules UI"`

---

### Task 4: Message parsing and safe rendering

**Files:**
- Create: `packages/web/src/mail/{parse.ts,render.ts}`
- Test: `packages/web/test/parse.test.ts`, `packages/web/test/render.test.ts`
- Create: `packages/web/test/fixtures/{hostile.eml,cid-image.eml,garbage.eml,plain.eml,unknown-charset.eml}`

**Interfaces:**
- Produces:
  ```ts
  export interface ParsedAttachment { filename: string; mimeType: string; size: number; contentId: string | null; inline: boolean; blob(): Blob; }
  export interface ParsedMessage { ok: boolean; subject: string; from: { name: string | null; address: string } | null;
    to: string[]; cc: string[]; date: Date | null; html: string | null; text: string | null;
    attachments: ParsedAttachment[]; rawText?: string /* set when ok=false */ }
  export async function parseRawMessage(raw: ArrayBuffer): Promise<ParsedMessage>;   // never throws; ok=false + rawText on parser failure
  export function parseSentManifest(json: SentManifest): ParsedMessage;               // attachments fetched lazily via /api/uploads/:id
  export function sanitizeEmailHtml(html: string, inline: Map<string, string /* data: URL */>): { html: string; remoteCount: number };
  export function buildSrcdoc(sanitizedHtml: string, opts: { allowRemote: boolean }): string;
  export function textToHtml(text: string): string;   // escape + linkify http(s) URLs + preserve line breaks
  ```
- `sanitizeEmailHtml` uses DOMPurify with the Global Constraints config and these hooks:
  - **`uponSanitizeAttribute`:** move `http(s)` values of `src`, `srcset` and `background` into `data-sm-src`, `data-sm-srcset` and `data-sm-background`, and count them in `remoteCount`. Replace `cid:<id>` `src` with the matching data URL from `inline`, or remove it.
  - **`afterSanitizeAttributes`:** on `<a>`, set `target=_blank rel="noopener noreferrer"`, and remove the `href` unless its protocol is `http:`, `https:` or `mailto:`.
  - CSS `url(...)` inside `style` attributes is left alone, because the CSP `img-src` blocks remote loads unless opted in.
- `buildSrcdoc` output:
  - CSP meta per Global Constraints, with `https:` added to `img-src` only when `allowRemote` is set.
  - `<meta name="color-scheme" content="light">` and `<style>html{background:#fff;color:#111}</style>`.
  - The frame has no scripts, so it can't restore remote images itself. When `allowRemote` is set, `buildSrcdoc` rewrites `data-sm-src`/`-srcset`/`-background` back to the real attributes. It does this by parsing the sanitized string with `DOMParser`, which runs nothing, and re-serializing.

- [ ] **Step 1: Write the fixtures and failing tests.**
  - **`hostile.eml`** contains, in its HTML part:
    - `<script>`
    - `<img src=x onerror=alert(1)>`
    - `<a href="javascript:alert(1)">`
    - `<meta http-equiv="refresh" content="0;url=https://evil">`
    - `<form action=https://evil><input>`
    - `<base href="https://evil/">`
    - `<link rel=stylesheet href=https://evil/a.css>`
    - `<iframe src=https://evil>`
    - `<svg><script>alert(1)</script></svg>`
    - `<img src="https://tracker.example/p.gif" srcset="https://t/1x.png 1x">`
    - `<div style="background:url(https://evil/b.png)">`
    - `<a href="https://ok.example">ok</a>`
  - **Hostile assertions** on `sanitizeEmailHtml` output:
    - no `<script`, `onerror`, `javascript:`, `<meta`, `<form`, `<base`, `<link`, `<iframe`
    - no `src="https://` and no `srcset="https://`
    - `data-sm-src="https://tracker.example/p.gif"` is present and `remoteCount >= 2`
    - the ok link has `target="_blank"` and `rel="noopener noreferrer"`
  - **`buildSrcdoc` without remote:** contains `img-src data:;` (no `https:`) and `default-src 'none'`.
  - **`buildSrcdoc` with remote:** contains `img-src data: https:` and `src="https://tracker.example/p.gif"`.
  - **`cid-image.eml`:** the inline image `src` becomes `data:image/png;base64,`, and the attachment list marks it inline.
  - **`garbage.eml`** (bytes that make postal-mime throw; force it with a spy if needed): `ok=false` and `rawText` is non-empty.
  - **`unknown-charset.eml`:** text decodes without throwing.
  - **`textToHtml`:** `"<b>hi</b> https://x.example"` becomes `&lt;b&gt;hi&lt;/b&gt; <a href="https://x.example" target="_blank" rel="noopener noreferrer">https://x.example</a>`.
  - **`parseSentManifest`:** maps `to`, `subject` and `text`, with attachments listed by filename.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `npm test -w packages/web -- parse render`
  - Expected: FAIL.
- [ ] **Step 3: Implement `parse.ts` and `render.ts`.**
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/web -- parse render`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(web): client-side MIME parsing and sandboxed email rendering"`

---

### Task 5: Thread reader

**Files:**
- Create: `packages/web/src/views/ThreadView.vue`
- Create: `packages/web/src/components/{MessageCard.vue,EmailFrame.vue,AttachmentList.vue}`
- Test: `packages/web/test/thread-view.test.ts`, `packages/web/test/email-frame.test.ts`

**Interfaces:**
- Consumes: `thread()`, `rawMessage()`, `patchMessages()`, `tagMessages()` (Task 1), and `parseRawMessage`, `parseSentManifest`, `sanitizeEmailHtml`, `buildSrcdoc`, `textToHtml` (Task 4).
- **EmailFrame:**
  - Props: `{ html: string; remoteCount: number }`.
  - It renders `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" :srcdoc title="Email content">`. The sandbox value must be exactly this string.
  - When `remoteCount > 0` it shows a "Load N images" `<button>` that re-renders with `allowRemote:true`.
  - It auto-sizes the iframe height. With `allow-same-origin` absent the parent can't read the body, so use a fixed min-height of 60vh with internal scrolling. That's acceptable for the MVP.
- **MessageCard:**
  - Header with from, to and date.
  - An **auth warning** when `auth.spf`, `auth.dkim` or `auth.dmarc` is `fail`: "This sender failed authentication checks — it may be forged".
  - The body uses `EmailFrame` for HTML, or `textToHtml(text)` inside the same frame for text-only mail.
  - The fallback when `ok=false` is a `<pre>` of `rawText` plus a "Download .eml" link.
  - Attachments come from `AttachmentList`:
    - Inbound attachments download as `URL.createObjectURL(attachment.blob())` with a `download` attribute.
    - Sent attachments link to `/api/uploads/:id`.
- **ThreadView:**
  - Loads `GET /api/threads/:id`.
  - Renders every message in order. Earlier messages are collapsed to a summary line, and the last one is expanded.
  - Fetches raw lazily when a message is expanded.
  - Marks unread inbound messages read (`PATCH read:true`) on open.
  - Toolbar: Reply, Reply all, Forward (to `/compose?mode=…&id=…`), Archive, Trash, Tag.
  - Moves focus to the subject `<h1>` on load.
  - Caches raw bodies per message id in memory for the session. The server sends immutable cache headers too.

- [ ] **Step 1: Write the failing tests.**
  - **EmailFrame:**
    - The iframe `sandbox` attribute equals exactly `allow-popups allow-popups-to-escape-sandbox`.
    - `srcdoc` contains `default-src 'none'`.
    - The "Load 2 images" button appears, and after clicking it `srcdoc` contains `img-src data: https:`.
  - **ThreadView** with mocked endpoints:
    - renders 2 messages, with the last expanded
    - calls `patchMessages([unreadId], {read:true})` once
    - shows the auth warning for a message with `dkim:"fail"`
    - shows the fallback `<pre>` and a download link when parse returns `ok=false`
    - links sent-message attachments to `/api/uploads/<id>`
- [ ] **Step 2: Run them and see them fail.**
  - Run: `npm test -w packages/web -- thread-view email-frame`
  - Expected: FAIL.
- [ ] **Step 3: Implement the components and the view.**
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/web -- thread-view email-frame`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(web): thread reader with safe email frame, auth warnings, attachments"`

---

### Task 6: Compose, reply, forward, attachments

**Files:**
- Create: `packages/web/src/mail/compose.ts`, `packages/web/src/views/ComposeView.vue`
- Test: `packages/web/test/compose.test.ts`, `packages/web/test/compose-view.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface Draft { clientId: string; fromLocal: string; fromName: string; to: string[]; cc: string[]; bcc: string[];
    subject: string; text: string; replyToMessageId?: string; uploads: { id: string; filename: string; size: number }[] }
  export function createDraft(init: Partial<Draft>): Draft;                         // clientId = ulid(), once
  export function replyDraft(orig: MessageMeta & { text: string | null }, mode: "reply" | "replyAll" | "forward", ownDomain: string): Draft;
  export type SendOutcome = { kind: "sent"; id: string; threadId: string; stored: boolean } | { kind: "error"; message: string; retryable: boolean };
  export async function sendDraft(d: Draft): Promise<SendOutcome>;                  // POST /api/send with clientId = d.clientId
  export function validateDraft(d: Draft): string | null;                           // caps 50 recipients / 19 uploads, ≥1 recipient, fromLocal regex /^[a-z0-9._+-]{1,64}$/i
  ```
- **`replyDraft`:**
  - `fromLocal` = the original `recipientLocal`, so you reply from the address that was written to. Fall back to `me`.
  - `to` = the original sender. For `replyAll`, `cc` also gets the original `to`+`cc` minus our own addresses on `ownDomain`.
  - `subject` gets `Re: ` or `Fwd: ` prepended unless already present (case-insensitive).
  - `text` quotes the original with `> ` prefixed lines under an "On <date>, <from> wrote:" header.
  - `replyToMessageId` is set for reply and replyAll. Forward leaves it unset and starts a new thread.
  - Forward carries **no attachments** in the MVP, and the UI says so.
- **ComposeView:**
  - From field: a local-part input with a fixed `@<domain>` suffix.
  - To, Cc and Bcc accept comma- or space-separated addresses and render as chips.
  - Subject and plain-text body. HTML compose is out of scope.
  - Attachments: a file input that uploads each file immediately via `upload()` with a progress bar.
  - Send button.
  - When `/api/me` says `sendingEnabled:false`, the form is disabled with the explanation "Sending isn't set up for this domain — re-run `npx slopmail <domain>`".
  - On a retryable error it shows "Retry" and calls `sendDraft` again with the **same draft**, so the same `clientId` goes out.
  - On `stored:false` it shows a non-error notice and navigates to the thread.

- [ ] **Step 1: Write the failing tests.**
  - **`createDraft`:** produces a 26-character ULID `clientId`.
  - **Retry reuses the `clientId`:** `sendDraft` called twice on one draft after a simulated network `TypeError` posts the same `clientId` both times.
  - **Validation:** `validateDraft` rejects 51 recipients, 20 uploads, zero recipients and `fromLocal:"a b"`.
  - **Reply-all:** `replyDraft` excludes `me@example.test` and `shop@example.test` from cc when `ownDomain = "example.test"`. The subject becomes `Re: Hello` and never `Re: Re: Hello`.
  - **ComposeView sending disabled:** with `sendingEnabled:false` the Send button is disabled and the explanation is shown.
  - **ComposeView stored:false:** a `stored:false` response shows "not saved to Sent".
  - **ComposeView retry:** a 502 shows Retry, and clicking it re-sends the same `clientId`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `npm test -w packages/web -- compose`
  - Expected: FAIL.
- [ ] **Step 3: Implement `compose.ts` and the view.**
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/web -- compose`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(web): compose, reply, forward with idempotent retry and uploads"`

---

### Task 7: Search, tags, addresses and settings views

**Files:**
- Create: `packages/web/src/views/{SearchView.vue,TagsView.vue,AddressesView.vue,SettingsView.vue}`
- Test: `packages/web/test/secondary-views.test.ts`

**Interfaces:**
- Consumes the Task 1 endpoints, `RuleDialog` (Task 3), `ThreadRow` (Task 3) and `enablePush`/`pushState` (Task 8). Until Task 8 exists, SettingsView imports push functions behind a component that Task 8 fills in. Simplest is to create `src/push/subscribe.ts` here as stubs that return `"unsupported"`, and have Task 8 replace the bodies.
- **SearchView:**
  - Reads `?q=`, calls `search(q)`, and renders `ThreadRow`s.
  - Shows an empty state.
  - Re-queries when `q` changes, debounced 250 ms if typed in place.
- **TagsView:** lists tags and supports create, rename and delete. Delete uses a `<dialog>` confirm: "Messages keep their other tags; untagged ones return to the inbox".
- **AddressesView:**
  - Paginated via `nextCursor` with a "Load more" button.
  - An "Unreviewed only" toggle (`unreviewed=1`).
  - Each row shows the local part, first seen, message count, dropped count and current rule.
  - "Change rule" opens `RuleDialog`.
- **SettingsView:**
  - Passkeys list with delete. A 409 on deleting the last passkey shows "You can't remove your last passkey".
  - Sessions list with revoke, marking the current one. Revoking the current session logs out.
  - Notifications section using `pushState()`/`enablePush()`.
  - "Sign out" button.
  - Version from `/api/me`.

- [ ] **Step 1: Write the failing tests** with mocked endpoints.
  - **Search:** `/search?q=hello` calls `search("hello")` and renders a row.
  - **Tags:** delete shows a dialog, and confirming calls `deleteTag(id)`.
  - **Addresses:** "Load more" passes `nextCursor`, and "Unreviewed only" passes `unreviewed=1`.
  - **Settings:** deleting the last passkey (409) shows the message, and "Sign out" calls `logout()` and routes to `/login`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `npm test -w packages/web -- secondary-views`
  - Expected: FAIL.
- [ ] **Step 3: Implement the views.**
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/web -- secondary-views`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(web): search, tags, addresses and settings views"`

---

### Task 8: PWA — manifest, service worker, push

**Files:**
- Create: `packages/web/public/{manifest.webmanifest,sw.js,icons/icon-192.png,icons/icon-512.png,icons/maskable-512.png}`
- Replace the stubs in `packages/web/src/push/subscribe.ts`
- Modify: `index.html` (manifest link, theme-color, apple-touch-icon), `src/main.ts` (register SW)
- Test: `packages/web/test/sw.test.ts`, `packages/web/test/push.test.ts`

**Interfaces:**
- **Manifest:**
  - `name: "slopmail"`, `short_name: "slopmail"`, `start_url: "/"`, `scope: "/"`, `display: "standalone"`
  - `background_color` and `theme_color` from the tokens
  - icons at 192, 512 and maskable 512
  - generate the icons as simple flat PNGs with a script (`scripts/make-icons.mjs` using a canvas-free PNG encoder, or commit hand-made PNGs)
- **`public/sw.js`** (plain JS, no build step):
  - `install`: precache `/`, `/index.html`, `/manifest.webmanifest` and the built asset URLs. Vite emits `dist/.vite/manifest.json` when `build.manifest:true`. Add a tiny Vite plugin that writes `dist/sw-assets.json`, and have the SW fetch it at install.
  - `fetch`:
    - Navigation requests: network-first, falling back to the cached `/index.html`.
    - Same-origin `/assets/*`: cache-first.
    - **`/api/*`: never cached, passed through.**
  - `push`: `event.waitUntil(showLatest())`.
    - `showLatest` fetches `/api/notifications/latest` with `credentials: "include"`.
    - If there are items, it shows one notification per item, up to 3, with title = from name/address, body = subject, `tag` = threadId, and `data.url = "/thread/" + threadId`.
    - Otherwise it shows "New mail" with `data.url = "/"`.
    - **It always shows at least one notification.**
  - `notificationclick`: focus an existing client and navigate it to `data.url`, otherwise `clients.openWindow(data.url)`.
- **`subscribe.ts`:**
  ```ts
  export type PushState = "unsupported" | "needs-install" | "denied" | "off" | "on";
  export async function pushState(): Promise<PushState>;
  export async function enablePush(vapidPublicKey: string): Promise<PushState>;
  export async function disablePush(): Promise<PushState>;
  ```
  - `needs-install` means iOS Safari not running standalone: `navigator.standalone !== true` and the UA is iOS. The UI says "Add slopmail to your Home Screen to get notifications".
  - `enablePush` calls `Notification.requestPermission()` from the click, then `reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64urlToUint8Array(vapidPublicKey) })`, then `pushSubscribe(sub.toJSON())`.
  - A 400 from the server (endpoint not on the allowlist) returns `"unsupported"` with the reason logged.

- [ ] **Step 1: Write the failing tests.**
  - **`sw.test.ts`:** load `public/sw.js` into a fake `ServiceWorkerGlobalScope` (`self`, `clients`, `registration.showNotification`, `fetch`, and `caches` as simple mocks). Then:
    - A push where `latest` returns 2 items shows 2 notifications with the right `data.url`.
    - A push where `latest` returns `[]` shows exactly one "New mail".
    - A push where `latest` throws or returns 401 shows exactly one "New mail".
    - A fetch to `/api/threads` is not served from cache, and `cache.put` is never called for it.
  - **`push.test.ts`:**
    - `pushState` gives `needs-install` for an iOS UA without standalone.
    - `enablePush` with permission granted subscribes with the decoded key and posts `toJSON()`.
    - Permission denied gives `"denied"`.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `npm test -w packages/web -- sw push`
  - Expected: FAIL.
- [ ] **Step 3: Implement the manifest, icons, SW, asset-list plugin, registration and `subscribe.ts`.**
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/web -- sw push && npm run build -w packages/web`
  - Expected: PASS. `dist/sw.js`, `dist/sw-assets.json` and `dist/manifest.webmanifest` exist.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(web): installable PWA, offline shell, push notifications"`

---

### Task 9: End-to-end in a real browser

**Files:**
- Create: `packages/web/e2e/{playwright.config.ts,mail.spec.ts,global-setup.ts}`
- Create: `packages/web/e2e/fixtures/hostile.eml`, a copy of the Task 4 fixture
- Modify: `packages/web/package.json` (script `e2e`)

**Interfaces:**
- Consumes: the whole app plus the Worker running under `wrangler dev`.
- **`global-setup.ts`:**
  1. `npm run build -w packages/web`.
  2. In `packages/worker`, `wrangler d1 migrations apply DB --local`.
  3. Insert an enroll token, using the same SHA-256 scheme as `createEnrollToken`:
     `wrangler d1 execute DB --local --command "INSERT INTO enroll_tokens(token_hash, expires_at) VALUES ('<sha256hex>', <now+3600000>)"`.
  4. Start `wrangler dev --port 8787` (Playwright `webServer`) with vars `HOSTNAME=localhost` and `DOMAIN=example.test`.
- **Deliver mail** through wrangler's local email endpoint:
  `POST http://localhost:8787/cdn-cgi/handler/email?from=a%40b.example&to=me%40example.test`, with the raw `.eml` as the body.
- **Passkeys:** use a CDP virtual authenticator (`page.context().newCDPSession(page)`, `WebAuthn.enable`, `WebAuthn.addVirtualAuthenticator` with `protocol:"ctap2", transport:"internal", hasResidentKey:true, hasUserVerification:true, isUserVerified:true`). Chromium only.

- [ ] **Step 1: Write `mail.spec.ts`** with these flows:
  1. **Enroll:** visit `/enroll#<token>`, click "Create passkey", and expect the inbox at `/view/inbox`.
  2. **Login:** clear cookies, visit `/thread/x`, expect `/login?next=%2Fthread%2Fx`, click "Sign in with passkey", and expect `/thread/x` (or its not-found state).
  3. **Deliver and open:** deliver `plain.eml`, reload the inbox, see the subject, open it, and see the body text inside the frame (`frameLocator('iframe[title="Email content"]')`).
  4. **Hostile email:** deliver `hostile.eml` and open it.
     - Install a `page.on("dialog")` listener that fails the test if any dialog appears.
     - Record every request with `page.on("request")`. Assert none goes to a host other than `localhost` (no `tracker.example`, no `evil`).
     - The frame shows the "ok" link.
     - Click "Load 2 images" (or N). A request to `tracker.example` is then attempted. Route it with `page.route` to a 1×1 PNG so the test is hermetic.
  5. **Address rule:** the inbox shows the new-address banner for `me@`. Choose "Keep in inbox" and the banner disappears.
  6. **Compose:** when `RESEND_API_KEY` is unset, the compose page shows the sending-disabled explanation.
- [ ] **Step 2: Run the suite.**
  - Run: `npm run e2e -w packages/web` (first run: `npx playwright install chromium`)
  - Expected: all specs pass.
  - If wrangler's local email endpoint path differs in the installed wrangler, check `wrangler dev --help` and the Cloudflare docs, adapt, and note it in the report.
- [ ] **Step 3: Commit.**
  - `git commit -m "test(web): end-to-end flows in a real browser incl. hostile email"`

---

## Manual checklist (not CI; run on real devices after deploy in Plan 3)

- iPhone, Safari 17+:
  1. Add to Home Screen.
  2. Open the installed app.
  3. Enable notifications.
  4. Send a mail to the domain. A notification arrives. **This confirms whether iOS accepts payload-less push.** If it doesn't, switch the Worker's `notifyAll` to an aes128gcm payload `{id}`, per the Plan 1 note.
- Android Chrome: the install prompt works, push arrives, and tapping the notification opens the thread.
- Desktop Safari and Firefox: passkey login works, and an HTML email renders with images blocked until clicked.

## Not in this plan
- Deployment, DNS, Email Routing, the scheduler Worker and enrollment-link generation are Plan 3 (CLI).
- HTML compose, drafts persistence, offline mail and contacts are out of scope for the MVP (see the spec's non-goals).
