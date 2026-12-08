import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createBLAKE3 } from "hash-wasm";
import { lookup } from "mime-types";
import { unstable_splitSqlQuery } from "wrangler";
import { buildOtaManifest } from "./ota-manifest.mjs";
import { buildShrinkwrap } from "./shrinkwrap.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliDir, "../..");
const distDir = path.join(cliDir, "dist");
const payloadDir = path.join(distDir, "payload");

const pkg = JSON.parse(readFileSync(path.join(cliDir, "package.json"), "utf8"));

rmSync(distDir, { recursive: true, force: true });
mkdirSync(payloadDir, { recursive: true });

// 1. Build web first (packages/worker/wrangler.jsonc references ../web/dist)
execFileSync("npm", ["run", "build", "-w", "packages/web"], {
  cwd: repoRoot,
  stdio: "inherit",
});
cpSync(path.join(repoRoot, "packages/web/dist"), path.join(payloadDir, "web"), {
  recursive: true,
});

// 2. Build worker bundle via wrangler deploy --dry-run --outdir
const workerOutDir = path.join(payloadDir, "worker");
mkdirSync(workerOutDir, { recursive: true });
const wranglerBin = path.join(repoRoot, "node_modules/.bin/wrangler");
execFileSync(wranglerBin, ["deploy", "--dry-run", "--outdir", workerOutDir], {
  cwd: path.join(repoRoot, "packages/worker"),
  stdio: "inherit",
});
// Source maps are never uploaded (no_bundle, no upload_source_maps) and would double the npm tarball,
// which a Worker downloads when it updates itself.
for (const entry of readdirSync(workerOutDir)) {
  if (entry.endsWith(".map")) rmSync(path.join(workerOutDir, entry));
}

// 3. Copy SQL migrations
const migrationsSrc = path.join(repoRoot, "packages/worker/migrations");
const migrationsDest = path.join(payloadDir, "migrations");
mkdirSync(migrationsDest, { recursive: true });
for (const entry of readdirSync(migrationsSrc)) {
  if (entry.endsWith(".sql")) {
    cpSync(path.join(migrationsSrc, entry), path.join(migrationsDest, entry));
  }
}

// 4. Bundle scheduler worker with esbuild
await build({
  entryPoints: [path.join(repoRoot, "packages/scheduler/src/index.ts")],
  outfile: path.join(payloadDir, "scheduler/index.js"),
  bundle: true,
  format: "esm",
  target: "es2022",
});

// 5. Write payload version.json
writeFileSync(
  path.join(payloadDir, "version.json"),
  JSON.stringify({ version: pkg.version }, null, 2) + "\n",
);

// 6. OTA manifest: lets an install update itself from the web app (packages/worker/src/update).
const settings = JSON.parse(readFileSync(path.join(cliDir, "src/deploy-settings.json"), "utf8"));
const blake3 = await createBLAKE3();
const ota = buildOtaManifest({
  payloadDir,
  version: pkg.version,
  settings,
  splitSql: unstable_splitSqlQuery,
  // Same as wrangler: blake3(base64(contents) + extension), first 32 hex chars.
  hashAsset: (bytes, ext) => blake3.init().update(bytes.toString("base64")).update(ext).digest("hex").slice(0, 32),
  lookupType: lookup,
});
writeFileSync(path.join(payloadDir, "ota.json"), JSON.stringify(ota, null, 2) + "\n");

// 7. Bundle CLI entry point with esbuild (wrangler external)
const cliOutfile = path.join(distDir, "cli.js");
await build({
  entryPoints: [path.join(cliDir, "src/cli.ts")],
  outfile: cliOutfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  banner: { js: "#!/usr/bin/env node" },
  external: ["wrangler"],
});
chmodSync(cliOutfile, 0o755);

// 8. Pin what `npx slopmail` installs to the exact versions and hashes in the repo lockfile.
const lock = JSON.parse(readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"));
writeFileSync(
  path.join(cliDir, "npm-shrinkwrap.json"),
  JSON.stringify(buildShrinkwrap(lock, pkg), null, 2) + "\n",
);
