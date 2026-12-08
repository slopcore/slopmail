// Builds payload/ota.json: everything a deployed Worker needs to update itself from the npm tarball
// (see packages/worker/src/update). Kept free of wrangler/esbuild imports so tests can load it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Bump only when a release needs install changes the update token can't make (new D1/R2 resources,
 * secrets, routes). Installs up to 0.5.0 refuse any other value, so a bump strands them on the CLI.
 * Bindings that need no resource (Workers AI) go in deploy-settings.json `bindings`: updates add them.
 */
export const OTA_SCHEMA = 1;

/** Files wrangler never uploads as assets: they configure the asset router instead. */
const ASSET_CONFIG_FILES = new Set(["/_headers", "/_redirects", "/.assetsignore"]);

function walk(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile()) out.push("/" + path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

/** Mirrors wrangler's asset content type: text types get an explicit utf-8 charset. */
export function assetContentType(lookup, file) {
  const t = lookup(file) || "application/null";
  return t.startsWith("text/") && !t.includes("charset") ? `${t}; charset=utf-8` : t;
}

/**
 * @param {object} o
 * @param {string} o.payloadDir   dist/payload (web/, worker/, scheduler/, migrations/ already built)
 * @param {string} o.version
 * @param {object} o.settings     src/deploy-settings.json
 * @param {(sql: string) => string[]} o.splitSql   wrangler's own splitter, so statements match `d1 migrations apply`
 * @param {(bytes: Buffer, ext: string) => string} o.hashAsset   wrangler's asset hash
 * @param {(file: string) => string | false} o.lookupType
 */
export function buildOtaManifest({ payloadDir, version, settings, splitSql, hashAsset, lookupType }) {
  const webDir = path.join(payloadDir, "web");
  const files = {};
  for (const rel of walk(webDir)) {
    if (ASSET_CONFIG_FILES.has(rel)) continue;
    const bytes = readFileSync(path.join(webDir, rel));
    files[rel] = {
      hash: hashAsset(bytes, path.extname(rel).slice(1)),
      size: bytes.length,
      contentType: assetContentType(lookupType, rel),
    };
  }
  const headersPath = path.join(webDir, "_headers");
  const config = { ...settings.assets };
  try {
    if (statSync(headersPath).isFile()) config._headers = readFileSync(headersPath, "utf8");
  } catch {
    // no _headers
  }

  const migrationsDir = path.join(payloadDir, "migrations");
  const migrations = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, statements: splitSql(readFileSync(path.join(migrationsDir, name), "utf8")) }));

  const workerModules = readdirSync(path.join(payloadDir, "worker"))
    .filter((f) => f.endsWith(".js") || f.endsWith(".mjs"))
    .sort();
  if (!workerModules.includes("index.js")) throw new Error("ota: payload/worker/index.js is missing");

  return {
    otaSchema: OTA_SCHEMA,
    version,
    compatibility_date: settings.compatibility_date,
    compatibility_flags: settings.compatibility_flags,
    worker: { main: "index.js", modules: workerModules },
    scheduler: { main: "index.js", crons: settings.scheduler.crons },
    assets: { config, files },
    migrations,
    bindings: settings.bindings ?? [],
    durable_objects: settings.durable_objects ?? [],
    do_migrations: settings.do_migrations,
  };
}
