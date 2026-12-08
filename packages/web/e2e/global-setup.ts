import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(here, "..");
const workerDir = resolve(webDir, "../worker");
const stateDir = resolve(here, ".state");
const PORT = 8787;

export const ENROLL_TOKEN = "e2e-enroll-token-" + "x".repeat(24);

function run(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status})`);
}

export default async function globalSetup() {
  run("npm", ["run", "build", "-w", "packages/web"], resolve(webDir, "../.."));

  // Hermetic state: wipe, migrate, seed an enroll token (sha256 hex, same as worker sha256Hex).
  rmSync(stateDir, { recursive: true, force: true });
  const persist = ["--local", "--persist-to", stateDir];
  run("npx", ["wrangler", "d1", "migrations", "apply", "DB", ...persist], workerDir);
  const hash = createHash("sha256").update(ENROLL_TOKEN).digest("hex");
  run(
    "npx",
    ["wrangler", "d1", "execute", "DB", ...persist, "--command",
      `INSERT INTO enroll_tokens(token_hash, expires_at) VALUES ('${hash}', ${Date.now() + 3_600_000})`],
    workerDir,
  );
  process.env.E2E_ENROLL_TOKEN = ENROLL_TOKEN;

  await assertPortFree();

  const child: ChildProcess = spawn(
    "npx",
    ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", stateDir,
      "--var", "HOSTNAME:localhost", "--var", "DOMAIN:example.test", "--var", "RESEND_API_KEY:"],
    { cwd: workerDir, stdio: ["ignore", "inherit", "inherit"], detached: true },
  );
  let exited = false;
  let exitInfo = "";
  const exitP = new Promise<void>((res) => {
    child.on("exit", (code, sig) => { exited = true; exitInfo = `code=${code} signal=${sig}`; res(); });
  });
  const stop = async () => {
    if (exited) return;
    try { process.kill(-child.pid!, "SIGTERM"); } catch { /* already gone */ }
    const t = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 10_000));
    if ((await Promise.race([exitP, t])) === "timeout") {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ }
      await exitP;
    }
  };

  const deadline = Date.now() + 90_000;
  for (;;) {
    if (exited) throw new Error(`wrangler dev exited during startup (${exitInfo})`);
    try {
      const r = await fetch(`http://localhost:${PORT}/api/me`);
      if (r.status < 500) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) { await stop(); throw new Error("wrangler dev did not become ready"); }
    await new Promise((r) => setTimeout(r, 500));
  }
  return stop;
}

async function assertPortFree() {
  for (const host of ["127.0.0.1", "::1"]) {
    await new Promise<void>((res, rej) => {
      const srv = createServer();
      srv.once("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT") res();
        else rej(new Error(`Port ${PORT} is already in use (${e.code}); stop the stale server (e.g. a leftover wrangler dev) and retry.`));
      });
      srv.listen(PORT, host, () => srv.close(() => res()));
    });
  }
}
