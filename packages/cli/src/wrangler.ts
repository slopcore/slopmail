// Deploys installs and the scheduler, and applies D1 migrations, by calling the Cloudflare API directly.
// These used to shell out to `wrangler deploy` and `wrangler d1 migrations apply`; the requests below
// are the ones wrangler 4.171 sends for the configs built here (the same ones the Worker's over-the-air
// updater in packages/worker/src/update already sends). Doing it here means `npx slopmail` installs no
// dependencies at all. The configs keep wrangler.json's shape so they stay easy to read and compare.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { CfError, createClient, type CfClient } from "./cf/client.js";
import settings from "./deploy-settings.json" with { type: "json" };
import { resourceNames } from "./names.js";

/** Shared with the OTA manifest (scripts/build.mjs) so a self-update deploys the same settings. */
const COMPATIBILITY_DATE = settings.compatibility_date;

export interface InstallConfigInput {
  domain: string;
  hostname: string;
  d1Id: string;
  r2Bucket: string;
  vars: Record<string, string>;
  payloadDir: string;
}

export function installConfig(i: InstallConfigInput): WorkerConfig {
  const { worker, d1 } = resourceNames(i.domain);
  return {
    name: worker,
    main: path.join(i.payloadDir, "worker", "index.js"),
    no_bundle: true,
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: [...settings.compatibility_flags],
    d1_databases: [
      {
        binding: "DB",
        database_name: d1,
        database_id: i.d1Id,
        migrations_dir: path.join(i.payloadDir, "migrations"),
      },
    ],
    r2_buckets: [
      {
        binding: "MAIL",
        bucket_name: i.r2Bucket,
      },
    ],
    // Workers AI, for the spam filter. The Worker treats a missing binding as "spam checking off".
    // Over-the-air updates add it from deploy-settings.json `bindings` (a test keeps the two in step).
    ai: { binding: "AI" },
    durable_objects: {
      bindings: settings.durable_objects.map((d) => ({ ...d })),
    },
    migrations: [
      {
        tag: settings.do_migrations.new_tag,
        new_sqlite_classes: [...settings.do_migrations.new_sqlite_classes],
      },
    ],
    assets: {
      directory: path.join(i.payloadDir, "web"),
      binding: "ASSETS",
      not_found_handling: settings.assets.not_found_handling,
      run_worker_first: [...settings.assets.run_worker_first],
    },
    vars: i.vars,
    workers_dev: false,
    observability: { enabled: true },
  };
}

export function schedulerConfig(
  installs: { domain: string }[],
  payloadDir: string,
): WorkerConfig {
  return {
    name: "slopmail-scheduler",
    main: path.join(payloadDir, "scheduler", "index.js"),
    no_bundle: true,
    compatibility_date: COMPATIBILITY_DATE,
    triggers: { crons: [...settings.scheduler.crons] },
    services: installs.map((i) => {
      const { binding, worker } = resourceNames(i.domain);
      return {
        binding,
        service: worker,
        entrypoint: "SlopmailEntrypoint",
      };
    }),
    workers_dev: false,
  };
}

/** The subset of wrangler.json that installConfig and schedulerConfig produce. */
export interface WorkerConfig {
  name: string;
  main: string;
  no_bundle: true;
  compatibility_date: string;
  compatibility_flags?: string[];
  d1_databases?: { binding: string; database_name: string; database_id: string; migrations_dir: string }[];
  r2_buckets?: { binding: string; bucket_name: string }[];
  ai?: { binding: string };
  durable_objects?: { bindings: { name: string; class_name: string }[] };
  migrations?: { tag: string; new_sqlite_classes?: string[] }[];
  assets?: {
    directory: string;
    binding: string;
    not_found_handling: string;
    run_worker_first: string[];
  };
  vars?: Record<string, string>;
  triggers?: { crons: string[] };
  services?: { binding: string; service: string; entrypoint: string }[];
  workers_dev: boolean;
  observability?: { enabled: boolean };
}

export interface WranglerCtx {
  token: string;
  accountId: string;
  fetchImpl?: typeof fetch;
}

/** A deploy or migration step failed. The message never contains the token or a secret value. */
export class WranglerError extends Error {
  readonly code: number;

  constructor(message: string, code: number) {
    super(message);
    this.name = "WranglerError";
    this.code = code;
  }
}

const SECRET_TYPES = ["secret_text", "secret_key"];

function redactSecrets(text: string, sensitiveValues: string[]): string {
  const unique = [...new Set(sensitiveValues.filter((v) => v.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  let out = text;
  for (const secret of unique) {
    out = out.split(secret).join("***");
  }
  return out;
}

/** Runs `fn` and turns any failure into a WranglerError with the token and secrets scrubbed out. */
async function step(what: string, sensitive: string[], fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = err instanceof CfError ? err.status : 1;
    throw new WranglerError(redactSecrets(`${what} failed: ${msg}`, sensitive), status || 1);
  }
}

function client(ctx: WranglerCtx, token = ctx.token): Promise<CfClient> {
  return createClient(token, { accountId: ctx.accountId, fetchImpl: ctx.fetchImpl });
}

const scriptPath = (cf: CfClient, name: string) =>
  `/accounts/${cf.accountId}/workers/scripts/${encodeURIComponent(name)}`;

interface OtaAssets {
  config: Record<string, unknown>;
  files: Record<string, { hash: string; size: number; contentType: string }>;
}

/** payload/ota.json, written by the build: wrangler-compatible asset hashes and the asset config. */
function readAssetManifest(payloadDir: string): OtaAssets {
  const ota = JSON.parse(readFileSync(path.join(payloadDir, "ota.json"), "utf8")) as { assets?: OtaAssets };
  if (!ota.assets?.files) throw new Error(`${path.join(payloadDir, "ota.json")} has no asset list`);
  return ota.assets;
}

function jwtClaims(jwt: string): Record<string, unknown> {
  try {
    const part = jwt.split(".")[1] ?? "";
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Uploads the web assets Cloudflare doesn't have yet; returns the completion token for the script upload. */
async function uploadAssets(ctx: WranglerCtx, cf: CfClient, name: string, dir: string, assets: OtaAssets): Promise<string> {
  const manifest: Record<string, { hash: string; size: number }> = {};
  const byHash = new Map<string, { path: string; contentType: string }>();
  for (const [p, f] of Object.entries(assets.files)) {
    manifest[p] = { hash: f.hash, size: f.size };
    byHash.set(f.hash, { path: p, contentType: f.contentType });
  }
  const session = await cf.request<{ jwt?: string; buckets?: string[][] }>(
    "POST",
    `${scriptPath(cf, name)}/assets-upload-session`,
    { body: { manifest } },
  );
  if (!session?.jwt) throw new Error("Cloudflare returned no asset upload token");
  const hashes = (session.buckets ?? []).flat();
  if (hashes.length === 0) return session.jwt;

  const read = (hash: string) => {
    const entry = byHash.get(hash);
    if (!entry) throw new Error(`Cloudflare asked for an unknown asset ${hash}`);
    return { ...entry, bytes: readFileSync(path.join(dir, ...entry.path.split("/").filter(Boolean))) };
  };
  const upload = await client(ctx, session.jwt);
  const base = `/accounts/${cf.accountId}/workers/assets/upload`;
  const single = jwtClaims(session.jwt).wrangler_single_asset_uploads === true;
  let completion = "";
  if (single) {
    for (const hash of hashes) {
      const a = read(hash);
      const r = await upload.request<{ jwt?: string } | null>("POST", `${base}/${hash}`, {
        body: new Blob([a.bytes], { type: a.contentType }),
      });
      if (r?.jwt) completion = r.jwt;
    }
  } else {
    for (const bucket of session.buckets ?? []) {
      if (bucket.length === 0) continue;
      const form = new FormData();
      for (const hash of bucket) {
        const a = read(hash);
        form.append(hash, new File([a.bytes.toString("base64")], hash, { type: a.contentType }), hash);
      }
      const r = await upload.request<{ jwt?: string } | null>("POST", base, { query: { base64: "true" }, body: form });
      if (r?.jwt) completion = r.jwt;
    }
  }
  if (!completion) throw new Error("Cloudflare returned no asset completion token");
  return completion;
}

/** Which Durable Object migrations to send, given the deployed script's migration tag (as wrangler does). */
async function migrationsToUpload(cf: CfClient, cfg: WorkerConfig): Promise<object | undefined> {
  const list = cfg.migrations ?? [];
  if (list.length === 0) return undefined;
  let tag: string | undefined;
  try {
    const svc = await cf.request<{ default_environment?: { script?: { migration_tag?: string } } }>(
      "GET",
      `/accounts/${cf.accountId}/workers/services/${encodeURIComponent(cfg.name)}`,
    );
    tag = svc?.default_environment?.script?.migration_tag || undefined;
  } catch (err) {
    if (!(err instanceof CfError && err.status === 404)) throw err;
  }
  const steps = (from: number) => list.slice(from).map(({ tag: _tag, ...rest }) => rest);
  const newTag = list[list.length - 1]!.tag;
  if (!tag) return { new_tag: newTag, steps: steps(0) };
  const i = list.findIndex((m) => m.tag === tag);
  if (i === -1) return { old_tag: tag, new_tag: newTag, steps: steps(0) };
  if (i === list.length - 1) return undefined;
  return { old_tag: tag, new_tag: newTag, steps: steps(i + 1) };
}

function bindingsFor(cfg: WorkerConfig, secrets: Record<string, string>): object[] {
  const out: object[] = [];
  for (const [name, text] of Object.entries(cfg.vars ?? {})) out.push({ name, type: "plain_text", text });
  for (const [name, text] of Object.entries(secrets)) out.push({ name, type: "secret_text", text });
  for (const d of cfg.durable_objects?.bindings ?? []) {
    out.push({ name: d.name, type: "durable_object_namespace", class_name: d.class_name });
  }
  for (const r of cfg.r2_buckets ?? []) out.push({ name: r.binding, type: "r2_bucket", bucket_name: r.bucket_name });
  for (const d of cfg.d1_databases ?? []) out.push({ name: d.binding, type: "d1", database_id: d.database_id });
  for (const s of cfg.services ?? []) {
    out.push({ name: s.binding, type: "service", service: s.service, entrypoint: s.entrypoint });
  }
  if (cfg.ai) out.push({ name: cfg.ai.binding, type: "ai" });
  if (cfg.assets) out.push({ name: cfg.assets.binding, type: "assets" });
  return out;
}

/** The equivalent of `wrangler deploy --config <cfg> [--secrets-file <secrets>]` for a no_bundle Worker. */
async function deploy(ctx: WranglerCtx, cfg: WorkerConfig, secrets: Record<string, string> = {}): Promise<void> {
  const cf = await client(ctx);
  const moduleDir = path.dirname(cfg.main);
  const main = path.basename(cfg.main);
  const modules = [main, ...readdirSync(moduleDir).filter((f) => f !== main && /\.m?js$/.test(f)).sort()];

  let assets: { jwt: string; config: Record<string, unknown> } | undefined;
  if (cfg.assets) {
    const manifest = readAssetManifest(path.dirname(cfg.assets.directory));
    const jwt = await uploadAssets(ctx, cf, cfg.name, cfg.assets.directory, manifest);
    assets = { jwt, config: manifest.config };
  }
  const migrations = await migrationsToUpload(cf, cfg);

  const metadata = {
    main_module: main,
    bindings: bindingsFor(cfg, secrets),
    compatibility_date: cfg.compatibility_date,
    ...(cfg.compatibility_flags && { compatibility_flags: cfg.compatibility_flags }),
    ...(migrations && { migrations }),
    keep_bindings: SECRET_TYPES,
    ...(assets && { assets }),
    ...(cfg.observability && { observability: cfg.observability }),
  };
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  for (const m of modules) {
    form.set(m, new File([readFileSync(path.join(moduleDir, m))], m, { type: "application/javascript+module" }));
  }
  await cf.request<unknown>("PUT", scriptPath(cf, cfg.name), { body: form });

  if (cfg.triggers?.crons) {
    await cf.request<unknown>("PUT", `${scriptPath(cf, cfg.name)}/schedules`, {
      body: cfg.triggers.crons.map((cron) => ({ cron })),
    });
  }
  // Preview URLs follow workers.dev when not configured, so both go off together.
  await cf.request<unknown>("POST", `${scriptPath(cf, cfg.name)}/subdomain`, {
    body: { enabled: cfg.workers_dev, previews_enabled: cfg.workers_dev },
    headers: { "Cloudflare-Workers-Script-Api-Date": "2025-08-01" },
  });
}

export async function deployInstall(
  ctx: WranglerCtx,
  cfg: WorkerConfig,
  secrets?: Record<string, string>,
): Promise<void> {
  await step(`Deploying ${cfg.name}`, [ctx.token, ...Object.values(secrets ?? {})], () =>
    deploy(ctx, cfg, secrets),
  );
}

export async function deployScheduler(ctx: WranglerCtx, cfg: WorkerConfig): Promise<void> {
  await step(`Deploying ${cfg.name}`, [ctx.token], () => deploy(ctx, cfg));
}

const MIGRATIONS_TABLE = "d1_migrations";

/** The equivalent of `wrangler d1 migrations apply DB --remote`: each pending file plus its bookkeeping row in one query. */
export async function applyMigrations(ctx: WranglerCtx, cfg: WorkerConfig): Promise<void> {
  await step("Applying D1 migrations", [ctx.token], async () => {
    const db = cfg.d1_databases?.find((d) => d.binding === "DB");
    if (!db) throw new Error("no DB binding in the config");
    const cf = await client(ctx);
    const query = async (sql: string) => {
      const results = await cf.request<{ success?: boolean; results?: { name?: string }[] }[]>(
        "POST",
        `/accounts/${cf.accountId}/d1/database/${encodeURIComponent(db.database_id)}/query`,
        { body: { sql: sql.replace(/\r\n/g, "\n") } },
      );
      if ((results ?? []).some((r) => r.success === false)) throw new Error("D1 reported a failed statement");
      return results ?? [];
    };
    await query(
      `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE}(
\t\tid         INTEGER PRIMARY KEY AUTOINCREMENT,
\t\tname       TEXT UNIQUE,
\t\tapplied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);`,
    );
    const applied = new Set(
      ((await query(`SELECT * FROM ${MIGRATIONS_TABLE} ORDER BY id`))[0]?.results ?? []).map((r) => r.name),
    );
    const pending = readdirSync(db.migrations_dir)
      .filter((f) => f.endsWith(".sql") && !applied.has(f))
      .sort();
    for (const name of pending) {
      const sql = readFileSync(path.join(db.migrations_dir, name), "utf8");
      await query(`${sql}\nINSERT INTO ${MIGRATIONS_TABLE} (name)\nvalues ('${name.replace(/'/g, "''")}');`);
    }
  });
}
