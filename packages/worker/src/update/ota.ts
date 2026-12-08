import type { Env } from "../env";
import {
  type Binding,
  type CfCtx,
  CloudflareError,
  type Fetch,
  getScriptSettings,
  putSchedules,
  putScript,
  startAssetSession,
  uploadAssets,
  type AssetEntry,
} from "./cloudflare";
import { downloadVerified, publishedVersion, RegistryError } from "./registry";
import { isNewer, isVersion } from "./semver";
import { gunzip, untar } from "./tar";

/**
 * Must equal OTA_SCHEMA in packages/cli/scripts/ota-manifest.mjs. A release whose manifest has a higher
 * schema can't be installed over the air. Installs up to 0.5.0 compare with `!==`, so bumping this strands
 * them: only bump it for something the update token can't do (new D1/R2 resources, routes, secrets).
 * New bindings that need no resource (like Workers AI) go in the manifest's `bindings` instead.
 */
export const OTA_SCHEMA = 1;

/**
 * Bindings this build of the Worker expects that an update can add by itself (the CLI sets the same ones
 * up; a test checks this matches deploy-settings.json). An install that lacks one, e.g. after an update
 * from a release that didn't know about it, repairs itself by redeploying its own version.
 */
export const WANTED_BINDINGS: readonly Binding[] = [
  { type: "ai", name: "AI" },
  { type: "durable_object_namespace", name: "MAILBOX_HUB", class_name: "MailboxHub" },
];
export const STEPS = ["download", "migrate", "scheduler", "deploy"] as const;
export type Step = (typeof STEPS)[number];

export const CHECK_TTL_MS = 6 * 3600_000;
const CHECK_RETRY_MS = 30 * 60_000;
const FORCE_MIN_MS = 60_000;
const STAGE = "_ota/";
const PAYLOAD = "package/dist/payload/";
const SCHEDULER = "slopmail-scheduler";
const SECRET_TYPES = new Set(["secret_text", "secret_key"]);

export interface Deps {
  fetch: Fetch;
  now: number;
}

export class UpdateError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 409 | 412 | 502 = 409,
  ) {
    super(message);
    this.name = "UpdateError";
  }
}

export interface OtaManifest {
  otaSchema: number;
  version: string;
  compatibility_date: string;
  compatibility_flags: string[];
  worker: { main: string; modules: string[] };
  scheduler: { main: string; crons: string[] };
  assets: { config: Record<string, unknown>; files: Record<string, AssetEntry> };
  migrations: { name: string; statements: string[] }[];
  /** Bindings the release needs that need no resource of their own; deploy adds any that are missing. */
  bindings?: Binding[];
  /** Durable Object bindings kept separate from `bindings` so older OTA_SCHEMA=1 updaters ignore them on pass 1. */
  durable_objects?: { name: string; class_name: string }[];
  /** SQLite DO migrations to attach to script metadata when adding missing Durable Object bindings. */
  do_migrations?: { new_tag: string; new_sqlite_classes: string[] };
}

export interface UpdateStatus {
  current: string;
  latest: string | null;
  checkedAt: number | null;
  updateAvailable: boolean;
  /** The Worker holds a Cloudflare token, so the web app can install updates itself. */
  canApply: boolean;
  /** The latest release changes the install in ways only the CLI can (new resources, secrets…). */
  needsCli: boolean;
  /** This install lacks a binding its version expects; redeploying `current` adds it (see WANTED_BINDINGS). */
  repair: boolean;
  cliCommand: string;
  checkError: string | null;
}

/** Same as the CLI's names.ts. */
export function workerName(domain: string): string {
  const slug = domain.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return `slopmail-${slug}`;
}

async function metaGet<T>(env: Env, key: string): Promise<T | null> {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first<{ value: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

async function metaPut(env: Env, key: string, value: unknown): Promise<void> {
  await env.DB.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, JSON.stringify(value))
    .run();
}

interface CheckCache {
  latest: string | null;
  checkedAt: number;
  error: string | null;
}

function canApply(env: Env): boolean {
  return Boolean(env.CF_UPDATE_TOKEN && env.CF_ACCOUNT_ID);
}

/** Names of WANTED_BINDINGS this running Worker doesn't have. */
export function missingBindings(env: Env): string[] {
  const e = env as unknown as Record<string, unknown>;
  return WANTED_BINDINGS.filter((b) => e[b.name] == null).map((b) => b.name);
}

/** The cached update check, refreshed from npm when stale (or when `force`d, at most once a minute). */
export async function updateStatus(env: Env, deps: Deps, opts: { force?: boolean } = {}): Promise<UpdateStatus> {
  let cache = await metaGet<CheckCache>(env, "update_check");
  const age = cache ? deps.now - cache.checkedAt : Infinity;
  const stale = !cache || age >= (cache.error ? CHECK_RETRY_MS : CHECK_TTL_MS) || age < 0;
  if (stale || (opts.force && age >= FORCE_MIN_MS)) {
    try {
      const pv = await publishedVersion(deps.fetch, env.UPDATE_REGISTRY, "latest");
      cache = { latest: pv.version, checkedAt: deps.now, error: null };
    } catch (e) {
      cache = { latest: cache?.latest ?? null, checkedAt: deps.now, error: e instanceof Error ? e.message : String(e) };
    }
    await metaPut(env, "update_check", cache);
  }
  const current = env.SLOPMAIL_VERSION;
  const latest = cache?.latest ?? null;
  const blocked = await metaGet<{ version: string }>(env, "update_blocked");
  return {
    current,
    latest,
    checkedAt: cache?.checkedAt ?? null,
    updateAvailable: isNewer(latest, current),
    canApply: canApply(env),
    needsCli: Boolean(latest && blocked?.version === latest),
    repair: canApply(env) && missingBindings(env).length > 0,
    cliCommand: `npx slopmail@latest ${env.DOMAIN}`,
    checkError: cache?.error ?? null,
  };
}

function cfCtx(env: Env, deps: Deps): CfCtx {
  return { accountId: env.CF_ACCOUNT_ID!, token: env.CF_UPDATE_TOKEN!, fetch: deps.fetch };
}

async function r2Bytes(env: Env, key: string): Promise<Uint8Array<ArrayBuffer>> {
  const obj = await env.MAIL.get(key);
  if (!obj) throw new UpdateError("not_downloaded", `staged file missing: ${key}`);
  return new Uint8Array(await obj.arrayBuffer());
}

async function loadManifest(env: Env, version: string): Promise<OtaManifest> {
  const obj = await env.MAIL.get(`${STAGE}${version}/ota.json`);
  if (!obj) throw new UpdateError("not_downloaded", "the update hasn't been downloaded yet");
  return (await obj.json()) as OtaManifest;
}

function safeName(p: string): boolean {
  return p.length > 0 && !p.split("/").some((s) => s === ".." || s === ".") && !p.includes("\\");
}

function validateManifest(m: OtaManifest, version: string): void {
  const ok =
    m &&
    m.version === version &&
    typeof m.compatibility_date === "string" &&
    Array.isArray(m.compatibility_flags) &&
    m.worker &&
    Array.isArray(m.worker.modules) &&
    m.worker.modules.includes(m.worker.main) &&
    m.worker.modules.every((n) => typeof n === "string" && safeName(n)) &&
    m.scheduler &&
    typeof m.scheduler.main === "string" &&
    m.assets &&
    m.assets.files &&
    Object.keys(m.assets.files).every((p) => p.startsWith("/") && safeName(p.slice(1))) &&
    Array.isArray(m.migrations) &&
    m.migrations.every((x) => typeof x.name === "string" && Array.isArray(x.statements)) &&
    (m.bindings === undefined ||
      (Array.isArray(m.bindings) && m.bindings.every((b) => b && typeof b.type === "string" && typeof b.name === "string"))) &&
    (m.durable_objects === undefined ||
      (Array.isArray(m.durable_objects) &&
        m.durable_objects.every((d) => d && typeof d.name === "string" && typeof d.class_name === "string"))) &&
    (m.do_migrations === undefined ||
      (typeof m.do_migrations === "object" &&
        m.do_migrations !== null &&
        typeof m.do_migrations.new_tag === "string" &&
        Array.isArray(m.do_migrations.new_sqlite_classes) &&
        m.do_migrations.new_sqlite_classes.every((c) => typeof c === "string")));
  if (!ok) throw new UpdateError("bad_release", `the ${version} release has an unreadable update manifest`, 502);
}

/** Fetches the release from npm, verifies it, and stages the files the other steps need in R2. */
async function download(env: Env, deps: Deps, version: string): Promise<void> {
  const prefix = `${STAGE}${version}/`;
  if (await env.MAIL.head(`${prefix}ota.json`)) return;
  const pv = await publishedVersion(deps.fetch, env.UPDATE_REGISTRY, version);
  if (pv.version !== version) throw new UpdateError("bad_release", `npm returned ${pv.version} for ${version}`, 502);
  const files = untar(await gunzip(await downloadVerified(deps.fetch, pv)), (p) => p.startsWith(PAYLOAD));
  const otaBytes = files.get(`${PAYLOAD}ota.json`);
  let ota: OtaManifest | null = null;
  try {
    ota = otaBytes ? (JSON.parse(new TextDecoder().decode(otaBytes)) as OtaManifest) : null;
  } catch {
    ota = null;
  }
  if (!ota || typeof ota.otaSchema !== "number" || ota.otaSchema > OTA_SCHEMA) {
    await metaPut(env, "update_blocked", { version });
    throw new UpdateError("needs_cli", `${version} can't be installed from the web app; run npx slopmail@latest ${env.DOMAIN}`);
  }
  validateManifest(ota, version);

  const want: [string, string][] = [
    ...ota.worker.modules.map((m): [string, string] => [`worker/${m}`, `worker/${m}`]),
    [`scheduler/${ota.scheduler.main}`, `scheduler/${ota.scheduler.main}`],
    ...Object.keys(ota.assets.files).map((p): [string, string] => [`web${p}`, `web${p}`]),
  ];
  for (const [src, dst] of want) {
    const bytes = files.get(PAYLOAD + src);
    if (!bytes) throw new UpdateError("bad_release", `the ${version} release is missing ${src}`, 502);
    await env.MAIL.put(prefix + dst, bytes);
  }
  // Written last: its presence means the stage is complete.
  await env.MAIL.put(`${prefix}ota.json`, otaBytes!);
}

/** Applies pending D1 migrations the way `wrangler d1 migrations apply` does, each in one atomic batch. */
async function migrate(env: Env, version: string): Promise<string[]> {
  const ota = await loadManifest(env, version);
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
  ).run();
  const applied = new Set(
    (await env.DB.prepare("SELECT name FROM d1_migrations").all<{ name: string }>()).results.map((r) => r.name),
  );
  const ran: string[] = [];
  for (const m of [...ota.migrations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (applied.has(m.name)) continue;
    const stmts = m.statements.filter((s) => s.trim().length > 0).map((s) => env.DB.prepare(s));
    stmts.push(env.DB.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(m.name));
    await env.DB.batch(stmts);
    ran.push(m.name);
  }
  return ran;
}

function keepNonSecret(bindings: Binding[] | undefined): Binding[] {
  return (bindings ?? []).filter((b) => !SECRET_TYPES.has(b.type));
}

/** Redeploys the account-wide scheduler with its current bindings (it may serve several installs). */
async function scheduler(env: Env, deps: Deps, version: string): Promise<void> {
  const ota = await loadManifest(env, version);
  const cf = cfCtx(env, deps);
  const settings = await getScriptSettings(cf, SCHEDULER);
  if (!settings) return; // never deployed (or removed): nothing to update
  const body = await r2Bytes(env, `${STAGE}${version}/scheduler/${ota.scheduler.main}`);
  await putScript(
    cf,
    SCHEDULER,
    {
      main_module: ota.scheduler.main,
      compatibility_date: ota.compatibility_date,
      bindings: keepNonSecret(settings.bindings),
      keep_bindings: [...SECRET_TYPES],
    },
    [{ name: ota.scheduler.main, body }],
  );
  await putSchedules(cf, SCHEDULER, ota.scheduler.crons?.length ? ota.scheduler.crons : ["* * * * *"]);
}

async function clearStage(env: Env): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.MAIL.list({ prefix: STAGE, cursor });
    if (page.objects.length) await env.MAIL.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/** Uploads the new web assets and Worker, keeping every binding and secret; the new version serves from here on. */
async function deploy(env: Env, deps: Deps, version: string): Promise<void> {
  const ota = await loadManifest(env, version);
  const cf = cfCtx(env, deps);
  const name = workerName(env.DOMAIN);
  const prefix = `${STAGE}${version}/`;

  const settings = await getScriptSettings(cf, name);
  if (!settings) throw new UpdateError("cloudflare", `Worker ${name} was not found in the Cloudflare account`, 502);

  const manifest: Record<string, { hash: string; size: number }> = {};
  const byHash = new Map<string, AssetEntry & { path: string }>();
  for (const [path, f] of Object.entries(ota.assets.files)) {
    manifest[path] = { hash: f.hash, size: f.size };
    byHash.set(f.hash, { ...f, path });
  }
  const session = await startAssetSession(cf, name, manifest);
  const jwt = await uploadAssets(cf, session, byHash, (hash) => r2Bytes(env, `${prefix}web${byHash.get(hash)!.path}`));

  const bindings = keepNonSecret(settings.bindings).map((b) =>
    b.type === "plain_text" && b.name === "SLOPMAIL_VERSION" ? { ...b, text: version } : b,
  );
  if (!bindings.some((b) => b.type === "plain_text" && b.name === "SLOPMAIL_VERSION")) {
    bindings.push({ type: "plain_text", name: "SLOPMAIL_VERSION", text: version });
  }
  const have = new Set((settings.bindings ?? []).map((b) => b.name));
  for (const b of ota.bindings ?? []) if (!have.has(b.name)) bindings.push({ ...b });
  let addedDo = false;
  for (const d of ota.durable_objects ?? []) {
    if (!have.has(d.name)) {
      bindings.push({ type: "durable_object_namespace", name: d.name, class_name: d.class_name });
      addedDo = true;
    }
  }
  const modules = [];
  for (const m of ota.worker.modules) modules.push({ name: m, body: await r2Bytes(env, `${prefix}worker/${m}`) });

  await putScript(
    cf,
    name,
    {
      main_module: ota.worker.main,
      compatibility_date: ota.compatibility_date,
      compatibility_flags: ota.compatibility_flags,
      bindings,
      keep_bindings: [...SECRET_TYPES],
      assets: { jwt, config: ota.assets.config },
      observability: settings.observability ?? { enabled: true },
      ...(addedDo && ota.do_migrations ? { migrations: ota.do_migrations } : {}),
    },
    modules,
  );
  try {
    await clearStage(env);
  } catch (e) {
    console.error("update: staged files not cleared", e instanceof Error ? e.message : String(e));
  }
}

/**
 * Runs one step of an over-the-air update. The web app calls the steps in order (each is a separate
 * request, which keeps every invocation inside the Workers Free CPU and subrequest limits).
 * Every step is safe to repeat.
 */
export async function runStep(env: Env, deps: Deps, version: string, step: Step): Promise<{ next: Step | null; migrations?: string[] }> {
  if (!canApply(env)) throw new UpdateError("not_configured", "updates from the web app aren't turned on for this install", 412);
  if (!isVersion(version)) throw new UpdateError("bad_request", "invalid version", 400);
  // The running version may be redeployed to add bindings it expects but doesn't have (see WANTED_BINDINGS).
  const repair = version === env.SLOPMAIL_VERSION && missingBindings(env).length > 0;
  if (!repair && !isNewer(version, env.SLOPMAIL_VERSION)) throw new UpdateError("not_newer", `${version} is not newer than ${env.SLOPMAIL_VERSION}`);
  const i = STEPS.indexOf(step);
  if (i < 0) throw new UpdateError("bad_request", "invalid step", 400);
  const next = STEPS[i + 1] ?? null;
  try {
    switch (step) {
      case "download":
        await download(env, deps, version);
        return { next };
      case "migrate":
        return { next, migrations: await migrate(env, version) };
      case "scheduler":
        await scheduler(env, deps, version);
        return { next };
      case "deploy":
        await deploy(env, deps, version);
        return { next };
    }
  } catch (e) {
    if (e instanceof UpdateError) throw e;
    if (e instanceof RegistryError) throw new UpdateError("registry", e.message, 502);
    if (e instanceof CloudflareError) {
      const hint = e.status === 401 || e.status === 403 ? " — the update token may have expired or lost Workers Scripts · Edit" : "";
      throw new UpdateError("cloudflare", e.message + hint, 502);
    }
    throw e;
  }
}
