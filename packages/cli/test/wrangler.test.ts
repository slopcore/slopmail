import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  WranglerError,
  applyMigrations,
  cleanupWranglerTempDirs,
  deployInstall,
  deployScheduler,
  installConfig,
  resolveWranglerBin,
  schedulerConfig,
  type Spawn,
  type WranglerRun,
} from "../src/wrangler.js";

describe("installConfig", () => {
  it("matches the expected worker config shape with no triggers or routes", () => {
    const cfg = installConfig({
      domain: "example.com",
      hostname: "mail.example.com",
      d1Id: "d1-uuid-1234",
      r2Bucket: "slopmail-example-com",
      vars: {
        DOMAIN: "example.com",
        HOSTNAME: "mail.example.com",
        SLOPMAIL_VERSION: "0.1.0",
      },
      payloadDir: "/opt/slopmail/payload",
    });

    expect(cfg).toEqual({
      name: "slopmail-example-com",
      main: path.join("/opt/slopmail/payload", "worker", "index.js"),
      no_bundle: true,
      compatibility_date: "2026-12-01",
      compatibility_flags: ["nodejs_compat"],
      d1_databases: [
        {
          binding: "DB",
          database_name: "slopmail-example-com",
          database_id: "d1-uuid-1234",
          migrations_dir: path.join("/opt/slopmail/payload", "migrations"),
        },
      ],
      r2_buckets: [
        {
          binding: "MAIL",
          bucket_name: "slopmail-example-com",
        },
      ],
      ai: { binding: "AI" },
      durable_objects: {
        bindings: [{ name: "MAILBOX_HUB", class_name: "MailboxHub" }],
      },
      migrations: [
        {
          tag: "v1",
          new_sqlite_classes: ["MailboxHub"],
        },
      ],
      assets: {
        directory: path.join("/opt/slopmail/payload", "web"),
        binding: "ASSETS",
        not_found_handling: "single-page-application",
        run_worker_first: ["/api/*"],
      },
      vars: {
        DOMAIN: "example.com",
        HOSTNAME: "mail.example.com",
        SLOPMAIL_VERSION: "0.1.0",
      },
      workers_dev: false,
      observability: { enabled: true },
    });

    expect(cfg).not.toHaveProperty("triggers");
    expect(cfg).not.toHaveProperty("routes");
  });
});

describe("schedulerConfig", () => {
  it("generates two service bindings with SlopmailEntrypoint and every-minute cron", () => {
    const cfg = schedulerConfig(
      [{ domain: "alpha.example" }, { domain: "beta.org" }],
      "/opt/slopmail/payload",
    );

    expect(cfg).toEqual({
      name: "slopmail-scheduler",
      main: path.join("/opt/slopmail/payload", "scheduler", "index.js"),
      no_bundle: true,
      compatibility_date: "2026-12-01",
      triggers: { crons: ["* * * * *"] },
      services: [
        {
          binding: "I_ALPHA_EXAMPLE",
          service: "slopmail-alpha-example",
          entrypoint: "SlopmailEntrypoint",
        },
        {
          binding: "I_BETA_ORG",
          service: "slopmail-beta-org",
          entrypoint: "SlopmailEntrypoint",
        },
      ],
      workers_dev: false,
    });
  });
});

describe("deployInstall", () => {
  it("passes --config and --secrets-file, writes 0600 files, and puts token only in env", async () => {
    const token = "cf_secret_token_abc123";
    const accountId = "acct_999";
    const cfg = { name: "slopmail-example-com", workers_dev: false };
    const secrets = {
      SESSION_SECRET: "sess_super_secret",
      VAPID_PRIVATE_KEY: "vapid_priv_secret",
    };

    let capturedRun: WranglerRun | undefined;
    let configContents = "";
    let secretsContents = "";
    let configMode = 0;
    let secretsMode = 0;

    const fakeSpawn: Spawn = async (run) => {
      capturedRun = run;
      const configIdx = run.args.indexOf("--config");
      const secretsIdx = run.args.indexOf("--secrets-file");
      const configPath = run.args[configIdx + 1];
      const secretsPath = run.args[secretsIdx + 1];

      configContents = await readFile(configPath, "utf8");
      secretsContents = await readFile(secretsPath, "utf8");
      configMode = (await stat(configPath)).mode & 0o777;
      secretsMode = (await stat(secretsPath)).mode & 0o777;

      return { code: 0, stdout: "ok", stderr: "" };
    };

    await deployInstall({ token, accountId, spawn: fakeSpawn }, cfg, secrets);

    expect(capturedRun).toBeDefined();
    expect(capturedRun!.args[0]).toBe("deploy");
    expect(capturedRun!.args).toContain("--config");
    expect(capturedRun!.args).toContain("--secrets-file");
    expect(capturedRun!.args.join(" ")).not.toContain(token);
    expect(capturedRun!.args.join(" ")).not.toContain(secrets.SESSION_SECRET);
    expect(capturedRun!.args.join(" ")).not.toContain(secrets.VAPID_PRIVATE_KEY);

    expect(capturedRun!.env.CLOUDFLARE_API_TOKEN).toBe(token);
    expect(capturedRun!.env.CLOUDFLARE_ACCOUNT_ID).toBe(accountId);
    expect(capturedRun!.env.WRANGLER_SEND_METRICS).toBe("false");

    expect(JSON.parse(configContents)).toEqual(cfg);
    expect(JSON.parse(secretsContents)).toEqual(secrets);
    expect(configMode).toBe(0o600);
    expect(secretsMode).toBe(0o600);
  });

  it("omits --secrets-file when no secrets are provided", async () => {
    let capturedArgs: string[] = [];
    const fakeSpawn: Spawn = async (run) => {
      capturedArgs = run.args;
      return { code: 0, stdout: "", stderr: "" };
    };

    await deployInstall(
      { token: "tok", accountId: "acct", spawn: fakeSpawn },
      { name: "slopmail-example-com" },
    );

    expect(capturedArgs[0]).toBe("deploy");
    expect(capturedArgs).toContain("--config");
    expect(capturedArgs).not.toContain("--secrets-file");
  });

  it("removes the temp directory after both success and failure", async () => {
    let successDir = "";
    const okSpawn: Spawn = async (run) => {
      successDir = path.dirname(run.args[run.args.indexOf("--config") + 1]);
      expect(existsSync(successDir)).toBe(true);
      return { code: 0, stdout: "", stderr: "" };
    };

    await deployInstall(
      { token: "tok", accountId: "acct", spawn: okSpawn },
      { name: "slopmail-ok" },
      { SECRET: "val" },
    );
    expect(successDir).not.toBe("");
    expect(existsSync(successDir)).toBe(false);

    let failDir = "";
    const failSpawn: Spawn = async (run) => {
      failDir = path.dirname(run.args[run.args.indexOf("--config") + 1]);
      expect(existsSync(failDir)).toBe(true);
      return { code: 1, stdout: "", stderr: "deploy failed" };
    };

    await expect(
      deployInstall(
        { token: "tok", accountId: "acct", spawn: failSpawn },
        { name: "slopmail-fail" },
        { SECRET: "val" },
      ),
    ).rejects.toThrow(WranglerError);

    expect(failDir).not.toBe("");
    expect(existsSync(failDir)).toBe(false);
  });

  it("cleanupWranglerTempDirs synchronously removes active temp dirs including secrets.json", async () => {
    let activeDir = "";
    let secretsPath = "";
    const interruptSpawn: Spawn = async (run) => {
      const configPath = run.args[run.args.indexOf("--config") + 1];
      secretsPath = run.args[run.args.indexOf("--secrets-file") + 1];
      activeDir = path.dirname(configPath);
      expect(existsSync(activeDir)).toBe(true);
      expect(existsSync(secretsPath)).toBe(true);

      // Simulate SIGINT handler calling cleanupWranglerTempDirs() synchronously before exit
      cleanupWranglerTempDirs();

      expect(existsSync(secretsPath)).toBe(false);
      expect(existsSync(activeDir)).toBe(false);
      return { code: 0, stdout: "", stderr: "" };
    };

    await deployInstall(
      { token: "tok", accountId: "acct", spawn: interruptSpawn },
      { name: "slopmail-sigint" },
      { SESSION_SECRET: "super-secret" },
    );

    expect(activeDir).not.toBe("");
    expect(existsSync(activeDir)).toBe(false);
  });

  it("redacts token and secret values from WranglerError and keeps only last 40 lines of stderr", async () => {
    const token = "cf_token_super_sensitive_123";
    const secretVal = "my_very_secret_session_value";
    const lines = Array.from({ length: 55 }, (_, i) =>
      i === 50
        ? `line ${i + 1}: auth failed for ${token} with secret ${secretVal}`
        : `line ${i + 1}: output`,
    );

    const failSpawn: Spawn = async () => ({
      code: 1,
      stdout: "",
      stderr: lines.join("\n") + "\n",
    });

    let thrown: unknown;
    try {
      await deployInstall(
        { token, accountId: "acct", spawn: failSpawn },
        { name: "slopmail-example-com" },
        { SESSION_SECRET: secretVal },
      );
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(WranglerError);
    const message = (thrown as WranglerError).message;
    expect(message).not.toContain(token);
    expect(message).not.toContain(secretVal);
    expect(message).toContain("***");
    // Line 15 should be dropped (55 - 40 = 15), line 16 kept, line 55 kept
    expect(message).not.toContain("line 15:");
    expect(message).toContain("line 16:");
    expect(message).toContain("line 55:");
  });
});

describe("applyMigrations and deployScheduler", () => {
  it("applyMigrations invokes d1 migrations apply DB --remote --config <tmp>", async () => {
    let capturedRun: WranglerRun | undefined;
    const fakeSpawn: Spawn = async (run) => {
      capturedRun = run;
      return { code: 0, stdout: "", stderr: "" };
    };

    await applyMigrations(
      { token: "tok", accountId: "acct", spawn: fakeSpawn },
      { name: "slopmail-example-com" },
    );

    expect(capturedRun).toBeDefined();
    expect(capturedRun!.args.slice(0, 5)).toEqual([
      "d1",
      "migrations",
      "apply",
      "DB",
      "--remote",
    ]);
    expect(capturedRun!.args[5]).toBe("--config");
    expect(capturedRun!.args[6]).toMatch(/wrangler\.json$/);
    expect(existsSync(path.dirname(capturedRun!.args[6]))).toBe(false);
  });

  it("deployScheduler invokes deploy --config <tmp>", async () => {
    let capturedRun: WranglerRun | undefined;
    const fakeSpawn: Spawn = async (run) => {
      capturedRun = run;
      return { code: 0, stdout: "", stderr: "" };
    };

    await deployScheduler(
      { token: "tok", accountId: "acct", spawn: fakeSpawn },
      { name: "slopmail-scheduler" },
    );

    expect(capturedRun).toBeDefined();
    expect(capturedRun!.args[0]).toBe("deploy");
    expect(capturedRun!.args[1]).toBe("--config");
    expect(capturedRun!.args[2]).toMatch(/wrangler\.json$/);
    expect(existsSync(path.dirname(capturedRun!.args[2]))).toBe(false);
  });
});

describe("resolveWranglerBin", () => {
  it("resolves the pinned wrangler bin from the CLI module graph", () => {
    const binPath = resolveWranglerBin();
    expect(existsSync(binPath)).toBe(true);
    expect(binPath).toMatch(/wrangler\.js$/);
  });
});
