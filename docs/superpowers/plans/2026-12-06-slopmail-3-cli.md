# slopmail Plan 3 of 3: `npx slopmail` CLI and scheduler

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the `slopmail` npm package. Running `npx slopmail [domain]` installs, upgrades, exports or removes a slopmail install for one domain in the user's own Cloudflare account. It also manages the single account-wide scheduler Worker.

**Architecture:**
- **`packages/cli`** is a Node CLI, TypeScript compiled to ESM with `@clack/prompts`. It ships a prebuilt **payload**:
  - the bundled Worker JS
  - the built web `dist/`
  - the D1 migrations
  - the scheduler Worker JS
  - `version.json`
- **Cloudflare REST API** handles zones, DNS, Email Routing, Worker domains, D1 queries, R2 objects and Worker settings, through a small typed client.
- **`wrangler`** (a pinned dependency) runs only `deploy` and `d1 migrations apply --remote`. Each run uses a generated per-install config in a temp directory. The token is passed to it **only through the child process's environment**.
- **`packages/scheduler`** is a ~30-line Worker. Its every-minute cron calls `tick()` on every install through service bindings.

**Tech Stack:** Node ≥ 20, TypeScript, `@clack/prompts`, `wrangler@^4` (pinned), `esbuild` (CLI bundle), Vitest, `node:crypto` (secrets, VAPID, hashing).

**Spec:** `docs/superpowers/specs/2026-12-06-slopmail-design.md`. Read the **CLI** section, "Constraints and facts" (scheduler and domain cap), and "API as built". The Worker (Plan 1) and web app (Plan 2) are on `main`.

## Global Constraints

### Secrets and safety
- **The Cloudflare API token is never written to disk and never logged.** It comes from `CLOUDFLARE_API_TOKEN` or a masked prompt. It is passed to wrangler only via `env` (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`).
- Secret files for `wrangler deploy --secrets-file` are written to an `fs.mkdtemp` directory with mode `0600` and deleted in `finally`. The same applies to generated configs.
- **No destructive action without explicit confirmation.** This covers:
  - replacing MX or a catch-all
  - deleting routing rules
  - removing an install
  - deleting the Resend domain

  Remove additionally requires **typing the domain**.

### Install shape
- **Idempotent steps.** Every step checks current state first, so re-running `npx slopmail <domain>` resumes a partial install. A step that fails prints exactly what exists and what doesn't.
- **Domains are zone apexes only.** If the input isn't a zone in the account, explain how to add it and stop.
- **Names**, with slug = domain lowercased and `.` → `-` (`example.com` → `example-com`):
  - Worker `slopmail-<slug>`
  - D1 `slopmail-<slug>`
  - R2 `slopmail-<slug>`
  - scheduler Worker `slopmail-scheduler`
- **Hostname:** default `mail.<domain>`; configurable when taken.
- **Worker vars** (supplied in full on every deploy, read back from the live Worker on upgrade):
  - `DOMAIN`, `HOSTNAME`, `SLOPMAIL_VERSION`
  - `INDEX_MAX_BYTES`: `262144` on free, `26214400` on Workers Paid
  - `VAPID_PUBLIC_KEY`
  - `MX_SNAPSHOT`: JSON array of the previous MX records, `[]` if none
- **Worker secrets:**
  - `SESSION_SECRET`: 32 random bytes, base64url
  - `VAPID_PRIVATE_KEY`: P-256 private key as a JWK JSON string
  - `RESEND_API_KEY`: optional; a Resend **sending-only** key restricted to the domain
- **Secrets are generated once and never regenerated on upgrade.** Regenerating them would log users out and break push.
- **VAPID public key:** the uncompressed P-256 point (65 bytes, `0x04…`), base64url without padding.
- **Enroll link:** exactly `https://<HOSTNAME>/enroll#<token>`.
  - Token: 32 random bytes, base64url.
  - Stored in D1 `enroll_tokens(token_hash, expires_at)` as the **SHA-256 hex** of the token string. Expiry is now + 3,600,000 ms.
  - Inserted via the D1 REST query endpoint.

### Scheduler
- One `slopmail-scheduler` Worker per account.
- Cron `* * * * *`.
- One service binding per install: `{ binding: "I_<SLUG_UPPER>", service: "slopmail-<slug>", entrypoint: "SlopmailEntrypoint" }`.
- It is redeployed after every add, remove and upgrade.
- If no installs remain, it is deleted.

### Versioning
- `SLOPMAIL_VERSION` equals the CLI package version.
- Upgrade order:
  1. Apply D1 migrations (`--remote`).
  2. Deploy.
- **Downgrade is refused:** installed version > CLI version gives a message and no action.

### Everything else
- **Resend:** API base `https://api.resend.com`, `Authorization: Bearer <key>`.
  - The setup key is used only in memory.
  - A domain-restricted `sending_access` key is created and stored as the Worker secret.
- **Plain language:** every prompt and message speaks to a non-expert ("Mail for example.com currently goes to Google Workspace (MX: …). Moving it to slopmail means…").
- **No telemetry, no network calls** other than Cloudflare, Resend and npm via `npx`.

## Review Focus

1. **A re-run after a failure partway through**, for example after D1 was created but the deploy failed, resumes without creating duplicates or regenerating secrets. Tested in Task 6.
2. **An existing mail setup:** a third-party MX, an existing catch-all, specific routing rules, or a taken `mail.` hostname. Nothing changes without explicit confirmation, and declining leaves the zone exactly as it was. Tested in Task 6.
3. **A token missing a permission** produces a plain-words list of what to add, before any change is made. Tested in Task 2.
4. **The token or a secret never appears** in stdout, stderr, thrown error messages, or any file left on disk after a run, including after a crash. Tested in Task 5 and Task 6.
5. **Remove on a zone with other routing rules** keeps Email Routing on and those rules intact. Declining the MX restore leaves DNS as is. Tested in Task 9.

---

## File Structure

```
packages/scheduler/
  package.json  src/index.ts  test/scheduler.test.ts  tsconfig.json
packages/cli/
  package.json            name "slopmail", bin { "slopmail": "dist/cli.js" }, files ["dist"]
  tsconfig.json  vitest.config.ts
  scripts/build.mjs       builds web + worker bundle + scheduler bundle + copies migrations → dist/payload; bundles CLI → dist/cli.js
  src/
    cli.ts                entry: parse argv, dispatch
    version.ts            CLI_VERSION (from package.json at build), compareVersions()
    names.ts              slug(), resourceNames(domain), isApexCandidate()
    ui.ts                 thin wrapper over @clack/prompts (confirm, text, select, password, spinner, note) — injectable for tests
    cf/client.ts          CfClient: request<T>(), paginate<T>(), CfError
    cf/preflight.ts       requiredPermissions, checkToken(), tokenTemplateUrl()
    cf/zones.ts           findZone(), listDns(), createDns(), deleteDns()
    cf/email.ts           routingStatus(), enableRouting(), disableRouting(), listRules(), getCatchAll(), setCatchAllWorker(), deleteRule()
    cf/workers.ts         listInstalls(), getSettings(), attachDomain(), deleteWorker()
    cf/storage.ts         ensureD1(), ensureR2(), d1Query(), r2List(), r2Get(), emptyR2(), deleteD1(), deleteR2()
    cf/plan.ts            detectWorkersPaid()
    resend.ts             ResendClient: createDomain(), getDomain(), verifyDomain(), createSendingKey(), deleteDomain(), listDomains()
    secrets.ts            newSessionSecret(), newVapidKeys(), newEnrollToken()
    wrangler.ts           installConfig(), schedulerConfig(), runWrangler(), deployInstall(), applyMigrations(), deployScheduler(), deleteScheduler()
    flows/install.ts      installDomain()
    flows/upgrade.ts      upgradeInstall()
    flows/enroll.ts       printEnrollLink()
    flows/export.ts       exportInstall()
    flows/remove.ts       removeInstall()
    flows/menu.ts         mainMenu(), domainMenu()
  test/*.test.ts
```

---

### Task 1: Scheduler Worker and CLI package skeleton with payload build

**Files:**
- Create: `packages/scheduler/{package.json,tsconfig.json,src/index.ts,test/scheduler.test.ts,vitest.config.ts}`
- Create: `packages/cli/{package.json,tsconfig.json,vitest.config.ts,scripts/build.mjs,src/cli.ts,src/version.ts,src/names.ts}`
- Test: `packages/cli/test/names.test.ts`, `packages/cli/test/build.test.ts`
- Modify: the root `package.json` scripts: `test` adds the scheduler and cli packages; `build` builds the cli, which builds the rest.

**Interfaces:**
- Scheduler, `src/index.ts`:
  ```ts
  export interface TickTarget { tick(): Promise<unknown> }
  export async function tickAll(env: Record<string, unknown>): Promise<{ ok: string[]; failed: Record<string, string> }>;
  // every env value that has a function `tick` is called; Promise.allSettled; never throws
  export default { scheduled(_c, env, ctx) { ctx.waitUntil(tickAll(env)); } };
  ```
- CLI:
  ```ts
  // names.ts
  export function slug(domain: string): string;                       // "Example.COM" → "example-com"
  export function resourceNames(domain: string): { worker: string; d1: string; r2: string; binding: string };
  // binding = "I_" + slug.toUpperCase().replace(/-/g,"_")
  export function normaliseDomain(input: string): string | null;      // trims, lowercases, strips scheme/path/trailing dot; null if not a hostname
  // version.ts
  export const CLI_VERSION: string;
  export function compareVersions(a: string, b: string): -1 | 0 | 1; // semver core only; "0.0.0-dev" < "0.0.0"
  ```
- `scripts/build.mjs` produces `packages/cli/dist/payload/`:
  - `worker/index.js`, from `wrangler deploy --dry-run --outdir` run in `packages/worker`
  - `web/`, a copy of `packages/web/dist` after `npm run build -w packages/web`
  - `migrations/*.sql`
  - `scheduler/index.js`, bundled with esbuild
  - `version.json` `{ "version": <cli version> }`

  It also produces `dist/cli.js`, bundled with esbuild (platform node, ESM) with a `#!/usr/bin/env node` banner. `wrangler` stays external, as a dependency.

- [ ] **Step 1: Write the failing tests.**
  - `tickAll` with two targets where one rejects returns `ok:["I_A"]` and `failed:{I_B:"boom"}`. Non-target env values (strings) are ignored. It never throws.
  - `slug("Example.COM") === "example-com"`.
  - `resourceNames("example.org").binding === "I_EXAMPLE_ORG"`.
  - `normaliseDomain`:
    - `"https://Mail.Example.com/"` → `"mail.example.com"`
    - `"example.com."` → `"example.com"`
    - `"not a domain"` → `null`
  - `compareVersions`: `("0.2.1","0.3.0") === -1` and `("1.0.0","1.0.0") === 0`.
  - `build.test.ts`, gated by the env `SLOPMAIL_BUILD_TEST=1` because it's slow: after `npm run build -w packages/cli`, the payload files listed above exist. `node dist/cli.js --version` prints the package version.
- [ ] **Step 2: Run them and see them fail.**
  - Run: `npm test -w packages/scheduler && npm test -w packages/cli`
  - Expected: FAIL.
- [ ] **Step 3: Implement the scheduler, names, version, a `cli.ts` that handles `--version`/`--help`, and the build script.**
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/scheduler && npm test -w packages/cli && SLOPMAIL_BUILD_TEST=1 npm test -w packages/cli -- build`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(cli): package skeleton, payload build, scheduler worker"`

---

### Task 2: Cloudflare client and token preflight

**Files:**
- Create: `packages/cli/src/cf/{client.ts,preflight.ts}`
- Test: `packages/cli/test/cf-client.test.ts`, `packages/cli/test/preflight.test.ts`

**Interfaces:**
```ts
export class CfError extends Error { status: number; codes: number[]; path: string }   // message never includes headers or token
export interface CfClient {
  accountId: string;
  request<T>(method: string, path: string, opts?: { query?: Record<string, string | number>; body?: unknown; raw?: boolean }): Promise<T>; // unwraps envelope .result; raw returns Response
  paginate<T>(path: string, query?: Record<string, string | number>): Promise<T[]>;   // page/per_page=50 until total_pages, or cursor-based when result_info.cursor present
}
export async function createClient(token: string, fetchImpl?: typeof fetch): Promise<CfClient>;
// GET /accounts → exactly one account: use it; several: caller picks (createClient returns accounts via a separate listAccounts())
export async function listAccounts(token: string, fetchImpl?: typeof fetch): Promise<{ id: string; name: string }[]>;

export interface PermissionCheck { name: string; why: string; ok: boolean }   // name = human label shown to user e.g. "Account · Workers Scripts · Edit"
export async function checkToken(cf: CfClient, zoneId?: string): Promise<PermissionCheck[]>;
export function tokenTemplateUrl(): string;
```

**`checkToken`** makes only read-only probes, one per required permission. A 403 means "missing", a 2xx means "ok". The probes:

| Probe | Permission |
|---|---|
| `GET /accounts/{a}/workers/scripts` | Workers Scripts Edit (read probe; edit is verified at first deploy) |
| `GET /accounts/{a}/d1/database` | D1 Edit |
| `GET /accounts/{a}/r2/buckets` | Workers R2 Storage Edit |
| `GET /accounts/{a}/workers/domains` | Workers Routes Edit |
| `GET /zones?per_page=1` | Zone Read |
| `GET /zones/{z}/dns_records?per_page=1` | DNS Edit (only when `zoneId` is given) |
| `GET /zones/{z}/email/routing` | Zone Settings Edit |
| `GET /zones/{z}/email/routing/rules` | Email Routing Rules Edit |

Optional checks are reported but not required:
- `GET /accounts/{a}/subscriptions` (Billing Read), used for plan detection
- `GET /user` (User Details Read), used for the 2FA check

**`tokenTemplateUrl()`** builds `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=<encoded JSON>&accountId=*&zoneId=all&name=slopmail`. The keys are `workers_scripts`, `d1`, `workers_r2`, `workers_routes`, `zone`, `dns`, `zone_settings` and `billing`, with edit/read as appropriate. The keys for Email Routing Rules and User Details are **not documented**, so the CLI always prints the full human-readable permission list next to the link. Preflight is the source of truth.

- [ ] **Step 1: Write the failing tests** with a fake `fetch`:
  - **Envelope:** `request` unwraps `result`. On `success:false` or a non-2xx it throws `CfError` with `status` and `codes`. The `Authorization` header value never appears in `err.message` or `String(err)`.
  - **Pagination:** `paginate` follows `total_pages` across 3 pages.
  - **Preflight, missing permissions:** with 403 on `/email/routing/rules` and `/workers/domains`, `checkToken` returns exactly those two as `ok:false`, with their human names.
  - **Preflight, optional checks:** a 403 on `/user` is reported as optional and doesn't fail.
  - **Template URL:** `tokenTemplateUrl()` decodes to valid JSON containing `{"key":"workers_scripts","type":"edit"}`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/cli -- cf-client preflight`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(cli): Cloudflare API client and token preflight"`

---

### Task 3: Cloudflare resource helpers

**Files:**
- Create: `packages/cli/src/cf/{zones.ts,email.ts,workers.ts,storage.ts,plan.ts}`
- Test: `packages/cli/test/cf-resources.test.ts`

**Interfaces** (all take `cf: CfClient` first):
```ts
// zones.ts
findZone(cf, domain): Promise<{ id: string; name: string } | null>            // GET /zones?name=<domain>&account.id=<a>
listDns(cf, zoneId, q?: { type?: string; name?: string }): Promise<DnsRecord[]>
createDns(cf, zoneId, r: { type; name; content; priority?; ttl?; proxied?: false; comment: "slopmail" }): Promise<DnsRecord>
deleteDns(cf, zoneId, id): Promise<void>
// email.ts
routingStatus(cf, zoneId): Promise<{ enabled: boolean; status: string }>      // GET /zones/{z}/email/routing
enableRouting(cf, zoneId, domain): Promise<void>                             // POST /zones/{z}/email/routing/dns {name}
disableRouting(cf, zoneId): Promise<void>                                    // DELETE /zones/{z}/email/routing/dns
listRules(cf, zoneId): Promise<RoutingRule[]>                                // excludes catch-all
getCatchAll(cf, zoneId): Promise<RoutingRule>
setCatchAllWorker(cf, zoneId, worker: string): Promise<void>                 // PUT catch_all {actions:[{type:"worker",value:[worker]}], matchers:[{type:"all"}], enabled:true, name:"slopmail"}
setCatchAllDrop(cf, zoneId): Promise<void>                                   // used by remove: {actions:[{type:"drop"}], enabled:false}
deleteRule(cf, zoneId, id): Promise<void>
// workers.ts
interface Install { domain: string; worker: string; version: string; hostname: string; d1Id: string; r2Bucket: string; vars: Record<string, string> }
listInstalls(cf): Promise<Install[]>        // GET /accounts/{a}/workers/scripts, names ^slopmail-(?!scheduler$); for each GET .../settings → bindings: plain_text vars, d1 database_id, r2 bucket_name
getInstall(cf, domain): Promise<Install | null>
attachDomain(cf, worker, hostname, zoneId): Promise<void>                     // PUT /accounts/{a}/workers/domains {hostname, service: worker, zone_id}; idempotent
listDomainsFor(cf, worker): Promise<{ id: string; hostname: string }[]>
detachDomain(cf, id): Promise<void>
deleteWorker(cf, name): Promise<void>                                        // DELETE /accounts/{a}/workers/scripts/{name}?force=true
// storage.ts
ensureD1(cf, name): Promise<{ id: string; created: boolean }>                // find by name in list else POST
ensureR2(cf, name): Promise<{ created: boolean }>
d1Query<T>(cf, dbId, sql, params?: (string | number | null)[]): Promise<T[]> // POST .../query; returns result[0].results
r2List(cf, bucket, prefix?): AsyncIterable<{ key: string; size: number }>     // cursor paging
r2Get(cf, bucket, key): Promise<Uint8Array>                                   // GET .../objects/{encodeURIComponent(key)} raw
emptyR2(cf, bucket): Promise<number>                                          // deletes all objects (batch DELETE .../objects with keys ≤ 1000)
deleteR2(cf, bucket), deleteD1(cf, id)
// plan.ts
detectWorkersPaid(cf): Promise<boolean | "unknown">                           // subscriptions list contains a Workers Paid/Bundled rate plan; 403 → "unknown"
```

- [ ] **Step 1: Write the failing tests.** Use a fake `CfClient` that records calls and replays fixtures.
  - **`listInstalls` from fixture settings:** returns one install with `version`, `hostname`, `d1Id` and `r2Bucket`, and skips `slopmail-scheduler` and non-slopmail scripts.
  - **`ensureD1` is idempotent:** with an existing name it returns `created:false` and doesn't POST.
  - **`setCatchAllWorker` request body:** sends exactly the body in the Interfaces block.
  - **`attachDomain` on an existing domain:** doesn't throw when the domain is already attached to the same worker. A different worker raises `CfError`.
  - **`emptyR2` batches:** 2,500 objects produce 3 DELETE calls.
  - **`detectWorkersPaid`:**
    - a 403 → `"unknown"`
    - a fixture containing a Workers Paid plan → `true`
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement it.**
  - Each endpoint's exact request and response shape must be checked against the Cloudflare OpenAPI spec: <https://developers.cloudflare.com/api/>, or the `cloudflare/api-schemas` repository on GitHub.
  - In particular, check the `workers/domains` PUT body, the `email/routing/dns` POST, the R2 objects batch DELETE body, and the script `settings` bindings shape.
  - Record anything that differs from this plan in the report.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/cli -- cf-resources`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(cli): Cloudflare zone, email routing, workers and storage helpers"`

---

### Task 4: Secrets and the Resend client

**Files:**
- Create: `packages/cli/src/{secrets.ts,resend.ts}`
- Test: `packages/cli/test/secrets.test.ts`, `packages/cli/test/resend.test.ts`

**Interfaces:**
```ts
// secrets.ts
export function newSessionSecret(): string;                                   // 32 bytes base64url
export async function newVapidKeys(): Promise<{ publicKey: string; privateJwk: string }>; // WebCrypto ECDSA P-256; publicKey = base64url(raw uncompressed 65 bytes)
export function newEnrollToken(now: number): { token: string; hash: string; expiresAt: number }; // hash = sha256 hex of token; expires now+3600000
// resend.ts
export class ResendError extends Error { status: number; name_: string }      // never includes the key
export interface ResendDomain { id: string; name: string; status: string; records: { record: string; name: string; type: string; value: string; priority?: number; ttl?: string }[] }
export class ResendClient {
  constructor(key: string, fetchImpl?: typeof fetch);
  listDomains(): Promise<ResendDomain[]>;
  createDomain(name: string): Promise<ResendDomain>;                           // POST /domains {name}
  getDomain(id: string): Promise<ResendDomain>;
  verifyDomain(id: string): Promise<void>;                                     // POST /domains/{id}/verify
  createSendingKey(name: string, domainId: string): Promise<string>;           // POST /api-keys {name, permission:"sending_access", domain_id} → token
  deleteDomain(id: string): Promise<void>;
}
```

- [ ] **Step 1: Write the failing tests.**
  - **VAPID pair:** sign a test JWT with `importKey("jwk", privateJwk)`, then verify it with the public key imported as raw from the base64url string. The decoded public key has 65 bytes and starts with `0x04`.
  - **Enroll token:** `newEnrollToken` gives a 43-character base64url `token`, `hash === sha256hex(token)` (computed independently in the test), and `expiresAt === now + 3600000`.
  - **`ResendClient`** with a fake `fetch`:
    - it sends `Authorization: Bearer <key>`
    - `createSendingKey` posts `permission:"sending_access"` and `domain_id`
    - a 422 throws `ResendError` whose message doesn't contain the key
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement it.**
  - Check the Resend request and response shapes against <https://resend.com/docs/api-reference>: domains create/get/verify/delete, and api-keys create.
  - Record any differences in the report.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/cli -- secrets resend`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(cli): secrets generation and Resend client"`

---

### Task 5: Wrangler runner and generated configs

**Files:**
- Create: `packages/cli/src/wrangler.ts`
- Test: `packages/cli/test/wrangler.test.ts`

**Interfaces:**
```ts
export interface InstallConfigInput { domain: string; hostname: string; d1Id: string; r2Bucket: string; vars: Record<string, string>; payloadDir: string }
export function installConfig(i: InstallConfigInput): object;
// { name: worker, main: <payload>/worker/index.js, no_bundle: true, compatibility_date: "2026-12-01", compatibility_flags: ["nodejs_compat"],
//   d1_databases: [{ binding: "DB", database_name: d1, database_id, migrations_dir: <payload>/migrations }],
//   r2_buckets: [{ binding: "MAIL", bucket_name }],
//   assets: { directory: <payload>/web, binding: "ASSETS", not_found_handling: "single-page-application", run_worker_first: ["/api/*"] },
//   vars, workers_dev: false, observability: { enabled: true } }   — NO triggers, NO routes (custom domain attached via API)
export function schedulerConfig(installs: { domain: string }[], payloadDir: string): object;
// { name: "slopmail-scheduler", main: <payload>/scheduler/index.js, no_bundle: true, compatibility_date, triggers: { crons: ["* * * * *"] },
//   services: installs.map(i => ({ binding, service: worker, entrypoint: "SlopmailEntrypoint" })), workers_dev: false }
export interface WranglerRun { args: string[]; env: Record<string, string>; cwd: string }
export type Spawn = (r: WranglerRun) => Promise<{ code: number; stdout: string; stderr: string }>;
export async function deployInstall(ctx: { token: string; accountId: string; spawn?: Spawn }, cfg: object, secrets?: Record<string, string>): Promise<void>;
export async function applyMigrations(ctx, cfg: object): Promise<void>;          // wrangler d1 migrations apply DB --remote --config <tmp>
export async function deployScheduler(ctx, cfg: object): Promise<void>;
```
- Every run:
  1. writes the config (and the secrets JSON, if any) into a fresh `mkdtemp` directory with mode `0600`
  2. runs the pinned wrangler binary (resolved from the CLI's own `node_modules`) with `--config <tmp>/wrangler.json`
  3. passes `env = { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId, WRANGLER_SEND_METRICS: "false" }`
  4. **removes the temp directory in `finally`**
- On a non-zero exit, it throws `WranglerError` with the last 40 lines of stderr. **Before throwing, any occurrence of the token or a secret value in that output is replaced with `***`.**

- [ ] **Step 1: Write the failing tests** with a fake `Spawn`.
  - **Install config:** `installConfig` output matches the Interfaces block, with no `triggers`.
  - **Scheduler config:** `schedulerConfig` for two domains has two `services`, each with `entrypoint:"SlopmailEntrypoint"`, and cron `* * * * *`.
  - **Deploy call:** `deployInstall` passes `--secrets-file` and `--config` args, and the token appears only in `env`, never in `args`.
  - **Temp cleanup:** after `deployInstall` resolves **and** after it rejects, the temp directory no longer exists.
  - **Redaction:** when the fake spawn exits 1 with stderr containing the token and a secret value, the thrown error's message contains neither.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement it** with `node:child_process` `spawn` as the default.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/cli -- wrangler`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(cli): wrangler runner with generated configs and secret hygiene"`

---

### Task 6: Install flow (`npx slopmail <domain>` for a new domain)

**Files:**
- Create: `packages/cli/src/ui.ts`, `packages/cli/src/flows/{install.ts,enroll.ts}`
- Test: `packages/cli/test/install.test.ts`

**Interfaces:**
```ts
export interface Ui { note(msg: string, title?: string): void; confirm(msg: string, dflt?: boolean): Promise<boolean>; text(msg: string, opts?: { initial?: string; validate?: (v: string) => string | undefined }): Promise<string>;
  password(msg: string): Promise<string>; select<T>(msg: string, options: { value: T; label: string; hint?: string }[]): Promise<T>; spinner(): { start(m: string): void; stop(m: string): void }; cancelled(v: unknown): boolean }
export interface Deps { cf: CfClient; ui: Ui; wrangler: { deployInstall; applyMigrations; deployScheduler }; resend?: (key: string) => ResendClient; payloadDir: string; now(): number; token: string }
export async function installDomain(deps: Deps, domain: string): Promise<{ hostname: string; enrollUrl: string }>;
export async function printEnrollLink(deps: Deps, install: Install): Promise<string>;   // inserts token via d1Query, returns URL
```

**`installDomain` steps.** Each step checks current state first and reuses what already exists.

1. **Find the zone.** Call `findZone`. If there's none, explain ("Add example.com to your Cloudflare account first: …") and stop.
2. **Check 2FA (best effort).** Call `GET /user`. If `two_factor_authentication_enabled === false`, warn and ask to continue. If the endpoint isn't available, note that it can't check.
3. **Check for an existing install.** If `getInstall(domain)` exists **and** has `SLOPMAIL_VERSION`, hand over to `domainMenu` (Task 7; until then return an "already installed" result).
4. **Existing mail setup:**
   - **MX records:** call `listDns` for type `MX` on the apex. If any MX exists that isn't Cloudflare Email Routing's (`route*.mx.cloudflare.net`), show it and get an explicit `confirm`, default **false**. If declined, stop with "nothing changed". Save a snapshot as `MX_SNAPSHOT`: a JSON array of `{content, priority}`.
   - **Routing rules:** if Email Routing is already enabled, list the specific rules. Keep them by default, and warn that they take priority over the catch-all. Offer to delete them; `confirm` defaults to false.
   - **Existing catch-all:** if one exists that isn't our worker and isn't the default drop, `confirm` replacing it. If declined, stop.
   - **Hostname:** default `mail.<domain>`. If any DNS record exists at that name, or a worker domain is attached there, show it and ask for another subdomain label (validated as a single DNS label). Loop until a free one is given.
5. **Detect the plan.** Call `detectWorkersPaid`.
   - `true` → `INDEX_MAX_BYTES=26214400`.
   - `false` → `262144`.
   - `"unknown"` → ask "Are you on the Workers Paid plan?" with a default of no.
6. **Create storage.** Call `ensureD1` and `ensureR2`.
7. **Secrets.** On a re-run of a partial install, where the worker exists but `SLOPMAIL_VERSION` is unset or the deploy failed, **reuse the existing secrets**. If the worker exists, deploy without a secrets file (secrets persist). Otherwise generate `SESSION_SECRET` and the VAPID pair.
8. **Migrate and deploy.**
   1. `applyMigrations`.
   2. `deployInstall` with the vars `{DOMAIN, HOSTNAME, SLOPMAIL_VERSION: CLI_VERSION, INDEX_MAX_BYTES, VAPID_PUBLIC_KEY, MX_SNAPSHOT}`.
   3. `attachDomain(hostname)`.
   4. Mark completion last: the `SLOPMAIL_VERSION` var is what makes it count as an install. It's set in this same deploy, so an install that failed before this point has no `SLOPMAIL_VERSION`.
9. **Enable routing.** Call `enableRouting` if it's not already enabled, then `setCatchAllWorker(worker)`.
10. **Resend (skippable).** `confirm` "Set up sending with Resend?"
    1. Ask for a Resend API key (`password`) with full access, used only for setup.
    2. Run `createDomain(domain)`, or reuse the domain from `listDomains` if it's already there.
    3. For each record, create it in Cloudflare DNS (skip ones that already exist) with comment `slopmail`.
    4. Run `verifyDomain`, then poll `getDomain` 6 times, 5 s apart, and report the status. Pending is fine: "verification can take a few minutes".
    5. Run `createSendingKey`, then redeploy with the secret `RESEND_API_KEY`.
    6. Explain Resend's free plan: 3 domains, 100 emails a day.
11. **Scheduler.** `deployScheduler(schedulerConfig(await listInstalls(cf)))`.
12. **Passkey link.** Call `printEnrollLink`, then a `note` with next steps:
    - open the link on your phone
    - add it to your Home Screen
    - turn on notifications in Settings

- [ ] **Step 1: Write the failing tests.** Use a scripted fake `Ui`, an in-memory fake `CfClient` that models zone, DNS, routing, workers, D1 and R2 state, and a fake wrangler.
  - **Happy path on an empty zone:**
    - resources are created
    - the deploy vars include `SLOPMAIL_VERSION` and `HOSTNAME=mail.<domain>`
    - the catch-all goes to the worker
    - the scheduler is deployed with 1 service
    - the enroll URL matches `^https://mail\.example\.com/enroll#[A-Za-z0-9_-]{43}$`
    - an `enroll_tokens` insert ran with `sha256(token)`
  - **Third-party MX, declined:** no DNS, routing or worker changes at all (assert the fake's mutation log is empty), and the result says nothing changed.
  - **Third-party MX, accepted:** the deploy vars' `MX_SNAPSHOT` contains the old records.
  - **Existing catch-all forwarding to an address, declined:** stops with no mutations.
  - **Specific routing rules:**
    - kept by default, so no delete calls
    - when the user chooses to delete them, they're deleted
  - **`mail.` taken:** an A record at `mail.example.com` makes the user get asked, and `webmail.example.com` is used for `HOSTNAME`, the domain attach and the enroll URL.
  - **Resume after a failed deploy:**
    1. The first run's fake `deployInstall` throws after `ensureD1`/`ensureR2`.
    2. On the second run, `ensureD1` and `ensureR2` return `created:false`.
    3. A worker without `SLOPMAIL_VERSION` exists, so **no new secrets file is sent**.
    4. The install completes.
  - **Plan unknown:** the user is asked, and their answer sets `INDEX_MAX_BYTES`.
  - **Resend:**
    - with an existing Resend domain, it's reused and not created again
    - DNS records are created once
    - `createSendingKey` is called with the domain id
    - the redeploy includes the `RESEND_API_KEY` secret
  - **Secret hygiene (Review Focus 4):** capture all `ui.note` and console output plus all thrown error messages. Assert none contain the token, the Resend setup key, `SESSION_SECRET` or the VAPID private key.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement `ui.ts` (clack-backed), `installDomain` and `printEnrollLink`.**
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/cli -- install`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(cli): idempotent install flow with mail-setup safeguards"`

---

### Task 7: CLI entry, auth prompt and menus

**Files:**
- Create: `packages/cli/src/flows/menu.ts`
- Modify: `packages/cli/src/cli.ts`
- Test: `packages/cli/test/menu.test.ts`

**Interfaces:**
```ts
export async function main(argv: string[], io?: { env: NodeJS.ProcessEnv; ui?: Ui; fetch?: typeof fetch }): Promise<number>; // exit code
export async function mainMenu(deps: Deps): Promise<void>;
export async function domainMenu(deps: Deps, install: Install): Promise<void>;
```

**Behaviour of `main`:**
1. `--version` and `--help` work.
2. Get the token from `CLOUDFLARE_API_TOKEN`, otherwise:
   1. show `tokenTemplateUrl()` and the full permission list
   2. `password()` prompt
3. `listAccounts`. If there are several, `select` one.
4. `checkToken`. If any required permission is missing, print the plain list and exit 1 **before any change**.
5. Dispatch:
   - **A domain argument:** `normaliseDomain`. If an install exists, `domainMenu`, otherwise `installDomain`.
   - **No argument:** `mainMenu`.
6. Ctrl-C or a cancelled prompt exits 130 with "Cancelled — nothing else was changed".

**`mainMenu`:**
- It lists the installs as a table: domain, version, status. The status is "update available" when the install's version is older than `CLI_VERSION`, and "newer than this CLI" when it's newer.
- Options:
  - Add a new domain (prompts for the domain)
  - Upgrade all (shown only when some installs are out of date)
  - Upgrade one…
  - Export a domain…
  - Remove a domain…
  - Print a passkey setup link…
  - Quit

**`domainMenu`** offers Upgrade (only when out of date), Print a passkey setup link, Export, Remove, and Quit.

- [ ] **Step 1: Write the failing tests.**
  - **Missing permissions:** `main(["example.com"])` with a token missing Email Routing Rules exits 1 and prints "Email Routing Rules". The fake records no mutating calls.
  - **Domain dispatch:**
    - an existing install for the domain → `domainMenu` is shown
    - none → `installDomain` runs
  - **Bare menu:**
    - it lists 2 installs, with "update available" on the older one
    - "Upgrade all" calls the upgrade for out-of-date installs only
  - **Version:** `--version` prints the version and exits 0 without asking for a token.
  - **Cancel:** a cancelled prompt exits 130.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement it.**
  - The upgrade, export and remove flows are called through `Deps` and can be stubs that throw `"not implemented"` until Tasks 8–9.
  - The tests inject fakes for them.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/cli -- menu`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(cli): entry point, token prompt and preflight, menus"`

---

### Task 8: Upgrade

**Files:**
- Create: `packages/cli/src/flows/upgrade.ts`
- Test: `packages/cli/test/upgrade.test.ts`

**Interfaces:**
```ts
export async function upgradeInstall(deps: Deps, install: Install, opts?: { redeployScheduler?: boolean /* default true */ }): Promise<"upgraded" | "current" | "refused-downgrade">;
export async function upgradeAll(deps: Deps): Promise<Record<string, string>>;   // one scheduler deploy at the end
```

**Behaviour:**
1. **Compare versions** with `CLI_VERSION`:
   - Equal → `current`, with no calls.
   - The install is newer → `refused-downgrade`, with a message: "example.com runs 0.4.0; this CLI is 0.3.0 — run `npx slopmail@latest`".
2. **Upgrade:**
   1. `applyMigrations`.
   2. `deployInstall` with the **existing vars read from the install** (`DOMAIN`, `HOSTNAME`, `INDEX_MAX_BYTES`, `VAPID_PUBLIC_KEY`, `MX_SNAPSHOT`) and only `SLOPMAIL_VERSION` replaced. **No secrets file**, because secrets persist.
3. **Redeploy the scheduler.**
4. **On failure:**
   - If migrations fail, the deploy is not attempted. Print that the old version is still running.
   - If the deploy fails after migrations, print that the old Worker is still serving on a schema it's compatible with, and that re-running will retry.

- [ ] **Step 1: Write the failing tests.**
  - **Upgrading 0.1.0 → CLI version:** migrations run before deploy (call order). The deploy vars equal the old vars except `SLOPMAIL_VERSION`. No secrets file. The scheduler is redeployed.
  - **Equal versions:** no calls.
  - **Newer install:** `refused-downgrade`, and no calls.
  - **Migration failure:** no deploy.
  - **`upgradeAll` over 3 installs (2 out of date):** 2 upgrades and exactly 1 scheduler deploy.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement it** and wire it into the menus.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/cli -- upgrade menu`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(cli): upgrade one/all with migrations-first and downgrade refusal"`

---

### Task 9: Export and Remove

**Files:**
- Create: `packages/cli/src/flows/{export.ts,remove.ts}`
- Test: `packages/cli/test/export.test.ts`, `packages/cli/test/remove.test.ts`

**Interfaces:**
```ts
export async function exportInstall(deps: Deps, install: Install, dir: string): Promise<{ messages: number; bytes: number }>;
// writes <dir>/raw/<id>.eml for every inbound raw/<id>.eml object; for sent/<id>.json manifests writes <dir>/sent/<id>.eml
//   (RFC 822 built locally: headers From/To/Cc/Subject/Date/Message-ID/In-Reply-To/References, text/plain body, attachments fetched from uploads/<uploadId> as base64 MIME parts);
// writes <dir>/metadata.json = { exportedAt, domain, version, messages: [{id, direction, threadId, read, archived, trashedAt, tags: string[], recipientLocal}], tags: [{id,name,color}], addresses: [...] }
// via d1Query with LIMIT/OFFSET paging (500 rows). Refuses a non-empty dir unless confirmed. Progress spinner with counts.
export async function removeInstall(deps: Deps, install: Install): Promise<"removed" | "cancelled">;
```

**`removeInstall` steps:**
1. **Show what will be deleted:** the Worker, D1, R2 (with object count and approximate size), the custom domain, and the catch-all rule.
2. **Offer to export first.** The default is yes. Ask for a directory and default it to `./slopmail-export-<domain>-<date>`.
3. **Require typing the domain exactly.** Anything else gives `cancelled`, with no changes.
4. **Detach routing.** Set the catch-all to disabled/drop.
   - If there are **no other** routing rules, `disableRouting`. Otherwise keep routing on and say why.
   - If `MX_SNAPSHOT` is non-empty, offer to restore the old MX records. The default is **no**, with the explanation. If yes, recreate them **after** routing is disabled.
5. **Delete the resources:**
   - `detachDomain`
   - `deleteWorker`
   - `emptyR2`, then `deleteR2`
   - `deleteD1`
6. **Resend (optional).** If `RESEND_API_KEY` was set, offer to delete the Resend domain (asks for a full-access key) and the DNS records with comment `slopmail`. The default is no.
7. **Scheduler.** Redeploy it with the remaining installs, or delete `slopmail-scheduler` if none remain.

- [ ] **Step 1: Write the failing tests.**
  - **Export from the fake R2/D1:**
    - It writes N `.eml` files with byte-identical raw content, plus `sent/<id>.eml` files.
    - The sent `.eml` parses with `postal-mime` (a dev dependency) to the right subject and recipients, and its attachment bytes match.
    - `metadata.json` contains tags per message.
    - Paging covers 1,200 rows.
  - **Remove, wrong domain typed:** `cancelled` and zero mutations.
  - **Remove on a zone with another routing rule:** routing is **not** disabled, the other rule is untouched, and the catch-all is set to drop.
  - **Remove with `MX_SNAPSHOT`, user says yes:** the MX records are recreated after `disableRouting` (check the call order).
  - **Remove with `MX_SNAPSHOT`, user says no:** no DNS writes.
  - **Remove the last install:** the scheduler Worker is deleted. With 2 installs, the scheduler is redeployed with 1 service.
  - **R2 emptied before delete:** `emptyR2` runs before `deleteR2`.
- [ ] **Step 2: Run them and see them fail.**
- [ ] **Step 3: Implement it** and wire it into the menus.
- [ ] **Step 4: Run them and see them pass.**
  - Run: `npm test -w packages/cli -- export remove menu`
  - Expected: PASS.
- [ ] **Step 5: Commit.**
  - `git commit -m "feat(cli): export to .eml + metadata, safe remove"`

---

### Task 10: Package polish and a local smoke test

**Files:**
- Create: `packages/cli/README.md`. It is the npm page: what slopmail is, requirements, `npx slopmail <domain>`, what gets created, costs and free tiers, privacy notes, how to remove.
- Create: root `README.md`, a short pointer.
- Modify: `packages/cli/package.json` (`engines`, `files`, `keywords`, `license`, `repository`, `prepublishOnly: build`).
- Test: `packages/cli/test/pack.test.ts`

- [ ] **Step 1: Write the failing test.**
  - `npm pack --dry-run --json -w packages/cli` lists `dist/cli.js` and every payload file.
  - It lists no `src/`, test files, `.env`, or files over 20 MB.
  - The total size is below 15 MB, excluding wrangler, which is a dependency.
- [ ] **Step 2: Run it and see it fail.**
- [ ] **Step 3: Implement the package fields and README.** Use `files`, not `.npmignore`.
- [ ] **Step 4: Run the smoke tests.**
  - Run: `npm run build -w packages/cli && npm pack -w packages/cli`
  - Install the tarball into a temp directory: `npm i ./slopmail-*.tgz`.
  - Run `npx slopmail --version` and `npx slopmail --help`.
  - Run `CLOUDFLARE_API_TOKEN=invalid npx slopmail example.com`. Expected: it exits non-zero with a plain "token was rejected" message and no stack trace.
- [ ] **Step 5: Commit.**
  - `git commit -m "chore(cli): package metadata, README, pack checks"`

---

## Not in this plan (requires the owner's explicit go-ahead)

- **Running the CLI against the owner's real Cloudflare account and domain** (e.g. `example.com`). This makes real changes: MX, Email Routing, Workers, D1, R2 and DNS. It needs the owner present to answer the prompts. After that comes the Plan 2 manual device checklist: iOS payload-less push, Android, and desktop Safari/Firefox.
- **Checking the Resend idempotency replay behaviour** against the live API, on the first real send.
- **`npm publish`** of `slopmail`. The name is currently unclaimed on npm. Publishing is public and needs the owner's npm account.
