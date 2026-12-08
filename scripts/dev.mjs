// Local web app for manual testing: `npm run dev` (see docs/local-dev.md).
// Runs the Worker (wrangler dev, local D1/R2) and the Vite dev server, and prints a passkey enroll link.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const workerDir = resolve(root, "packages/worker");
const webDir = resolve(root, "packages/web");
// Wrangler's default local state. The e2e tests use their own (packages/web/e2e/.state).
const stateDir = resolve(workerDir, ".wrangler/state");
const seeded = resolve(stateDir, ".seeded");
const API = "http://localhost:8787";
const APP = "http://localhost:5173";

const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== "--reset");
if (unknown.length) fail(`unknown argument: ${unknown.join(" ")} (only --reset is supported)`);

function fail(message) {
  console.error(`dev: ${message}`);
  process.exit(1);
}

/** @param {string[]} cmd @param {string} cwd */
function run([bin, ...rest], cwd) {
  const r = spawnSync(bin, rest, { cwd, stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) fail(`${bin} ${rest.join(" ")} failed`);
}

/** @param {number} port */
async function assertPortFree(port) {
  for (const host of ["127.0.0.1", "::1"]) {
    await new Promise((done) => {
      const srv = createServer();
      srv.once("error", (e) => {
        if ("code" in e && e.code === "EADDRINUSE") fail(`port ${port} is already in use; stop whatever is on it and retry`);
        done(undefined);
      });
      srv.listen(port, host, () => srv.close(done));
    });
  }
}

await assertPortFree(8787);
await assertPortFree(5173);

if (args.includes("--reset")) rmSync(stateDir, { recursive: true, force: true });

// wrangler.jsonc serves ../web/dist as assets, so it has to exist even though you browse the Vite server.
if (!existsSync(resolve(webDir, "dist/index.html"))) run(["npm", "run", "build", "-w", "packages/web"], root);

run(["npx", "wrangler", "d1", "migrations", "apply", "DB", "--local"], workerDir);

const token = randomBytes(32).toString("base64url");
const hash = createHash("sha256").update(token).digest("hex");
run(
  ["npx", "wrangler", "d1", "execute", "DB", "--local", "--command",
    `INSERT INTO enroll_tokens(token_hash, expires_at) VALUES ('${hash}', ${Date.now() + 24 * 3_600_000})`],
  workerDir,
);

const children = [];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    try {
      process.kill(-child.pid, "SIGTERM"); // the whole group: npx, wrangler/vite, workerd
    } catch {
      // already gone
    }
  }
  process.exitCode = code;
}

/** @param {string[]} cmd @param {string} cwd */
function start([bin, ...rest], cwd) {
  const child = spawn(bin, rest, { cwd, stdio: ["ignore", "inherit", "inherit"], detached: true });
  child.on("exit", () => stop(1));
  children.push(child);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop());

start(["npx", "wrangler", "dev", "--port", "8787"], workerDir);
start(["npx", "vite", "--port", "5173", "--strictPort"], webDir);

async function waitFor(url) {
  const deadline = Date.now() + 90_000;
  while (!stopping) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  stop(1);
  throw new Error(`${url} did not become ready`);
}

await waitFor(`${API}/api/health`);
await waitFor(APP);

// Sample mail, once per fresh database.
if (!existsSync(seeded)) {
  for (const file of ["plain.eml", "hostile.eml"]) {
    const r = await fetch(`${API}/cdn-cgi/local/email?from=sender%40example.com&to=me%40example.test`, {
      method: "POST",
      body: readFileSync(resolve(webDir, "e2e/fixtures", file)),
    });
    if (!r.ok) {
      stop(1);
      throw new Error(`delivering ${file} failed: ${r.status} ${await r.text()}`);
    }
  }
  writeFileSync(seeded, "");
}

console.log(`
  slopmail is running at ${APP}
  Add a passkey (new database or new browser): ${APP}/enroll#${token}
  Ctrl+C to stop.
`);
