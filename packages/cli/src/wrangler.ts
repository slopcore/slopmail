import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import settings from "./deploy-settings.json" with { type: "json" };
import { resourceNames } from "./names.js";

/** Shared with the OTA manifest (scripts/build.mjs) so a self-update deploys the same settings. */
const COMPATIBILITY_DATE = settings.compatibility_date;
const STDERR_TAIL_LINES = 40;

const activeTempDirs = new Set<string>();
let exitHookRegistered = false;

export function cleanupWranglerTempDirs(): void {
  for (const dir of activeTempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup on exit/SIGINT
    }
    activeTempDirs.delete(dir);
  }
}

function ensureExitHook(): void {
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.on("exit", cleanupWranglerTempDirs);
  }
}

export interface InstallConfigInput {
  domain: string;
  hostname: string;
  d1Id: string;
  r2Bucket: string;
  vars: Record<string, string>;
  payloadDir: string;
}

export function installConfig(i: InstallConfigInput): object {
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
): object {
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

export interface WranglerRun {
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

export type Spawn = (
  r: WranglerRun,
) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface WranglerCtx {
  token: string;
  accountId: string;
  spawn?: Spawn;
}

export class WranglerError extends Error {
  readonly code: number;

  constructor(message: string, code: number) {
    super(message);
    this.name = "WranglerError";
    this.code = code;
  }
}

export function resolveWranglerBin(): string {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve("wrangler/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    bin?: string | Record<string, string>;
  };
  const binRel =
    typeof pkg.bin === "string"
      ? pkg.bin
      : (pkg.bin?.wrangler ?? "./bin/wrangler.js");
  return path.resolve(path.dirname(pkgPath), binRel);
}

async function defaultSpawn(
  run: WranglerRun,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const wranglerBin = resolveWranglerBin();
  return await new Promise((resolve, reject) => {
    const child = nodeSpawn(process.execPath, [wranglerBin, ...run.args], {
      cwd: run.cwd,
      env: run.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({
        code: code ?? (signal ? 1 : 0),
        stdout,
        stderr,
      });
    });
  });
}

function buildEnv(token: string, accountId: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      env[k] = v;
    }
  }
  env.CLOUDFLARE_API_TOKEN = token;
  env.CLOUDFLARE_ACCOUNT_ID = accountId;
  env.WRANGLER_SEND_METRICS = "false";
  return env;
}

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

function tailLines(text: string, maxLines: number): string {
  const normalized = text.replace(/\r?\n$/, "");
  if (normalized.length === 0) {
    return "";
  }
  return normalized.split(/\r?\n/).slice(-maxLines).join("\n");
}

async function runWrangler(
  ctx: WranglerCtx,
  cfg: object,
  buildArgs: (paths: { configPath: string; secretsPath?: string }) => string[],
  secrets?: Record<string, string>,
): Promise<void> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "slopmail-wrangler-"));
  ensureExitHook();
  activeTempDirs.add(tmpDir);
  try {
    const configPath = path.join(tmpDir, "wrangler.json");
    await writeFile(configPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });

    let secretsPath: string | undefined;
    if (secrets && Object.keys(secrets).length > 0) {
      secretsPath = path.join(tmpDir, "secrets.json");
      await writeFile(secretsPath, JSON.stringify(secrets, null, 2), {
        mode: 0o600,
      });
    }

    const args = buildArgs({ configPath, secretsPath });
    const spawnFn = ctx.spawn ?? defaultSpawn;
    const result = await spawnFn({
      args,
      env: buildEnv(ctx.token, ctx.accountId),
      cwd: tmpDir,
    });

    if (result.code !== 0) {
      const sensitive = [ctx.token, ...Object.values(secrets ?? {})];
      const tail = redactSecrets(
        tailLines(result.stderr, STDERR_TAIL_LINES),
        sensitive,
      );
      const message =
        tail.length > 0
          ? `wrangler exited with code ${result.code}:\n${tail}`
          : `wrangler exited with code ${result.code}`;
      throw new WranglerError(message, result.code);
    }
  } finally {
    activeTempDirs.delete(tmpDir);
    await rm(tmpDir, { recursive: true, force: true });
  }
}

export async function deployInstall(
  ctx: WranglerCtx,
  cfg: object,
  secrets?: Record<string, string>,
): Promise<void> {
  await runWrangler(
    ctx,
    cfg,
    ({ configPath, secretsPath }) => {
      const args = ["deploy", "--config", configPath];
      if (secretsPath) {
        args.push("--secrets-file", secretsPath);
      }
      return args;
    },
    secrets,
  );
}

export async function applyMigrations(
  ctx: WranglerCtx,
  cfg: object,
): Promise<void> {
  await runWrangler(ctx, cfg, ({ configPath }) => [
    "d1",
    "migrations",
    "apply",
    "DB",
    "--remote",
    "--config",
    configPath,
  ]);
}

export async function deployScheduler(
  ctx: WranglerCtx,
  cfg: object,
): Promise<void> {
  await runWrangler(ctx, cfg, ({ configPath }) => [
    "deploy",
    "--config",
    configPath,
  ]);
}
