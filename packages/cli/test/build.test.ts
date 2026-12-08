import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(cliDir, "../..");
const pkg = JSON.parse(readFileSync(path.join(cliDir, "package.json"), "utf8")) as { version: string };

describe.runIf(process.env.SLOPMAIL_BUILD_TEST === "1")("payload build", () => {
  it("builds dist/cli.js and dist/payload/* and runs --version", () => {
    execFileSync("npm", ["run", "build", "-w", "packages/cli"], {
      cwd: repoRoot,
      stdio: "pipe",
    });

    const distDir = path.join(cliDir, "dist");
    const payloadDir = path.join(distDir, "payload");

    expect(existsSync(path.join(payloadDir, "worker/index.js"))).toBe(true);
    expect(existsSync(path.join(payloadDir, "web/index.html"))).toBe(true);

    const migrationsDir = path.join(payloadDir, "migrations");
    expect(existsSync(migrationsDir)).toBe(true);
    const sqlFiles = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql"));
    expect(sqlFiles.length).toBeGreaterThan(0);

    expect(existsSync(path.join(payloadDir, "scheduler/index.js"))).toBe(true);

    const versionJsonPath = path.join(payloadDir, "version.json");
    expect(existsSync(versionJsonPath)).toBe(true);
    const versionJson = JSON.parse(readFileSync(versionJsonPath, "utf8")) as { version: string };
    expect(versionJson).toEqual({ version: pkg.version });

    const cliBundlePath = path.join(distDir, "cli.js");
    expect(existsSync(cliBundlePath)).toBe(true);
    const cliSource = readFileSync(cliBundlePath, "utf8");
    expect(cliSource.startsWith("#!/usr/bin/env node")).toBe(true);

    const stdout = execFileSync(process.execPath, [cliBundlePath, "--version"], {
      cwd: cliDir,
      encoding: "utf8",
    });
    expect(stdout.trim()).toBe(pkg.version);
  }, 120_000);
});
