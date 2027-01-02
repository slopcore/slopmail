import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  WranglerError,
  applyMigrations,
  deployInstall,
  deployScheduler,
  installConfig,
  schedulerConfig,
  type WranglerCtx,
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
        run_worker_first: ["/api/*", "/mcp", "/oauth/*", "/.well-known/*"],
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

interface Call {
  method: string;
  url: URL;
  auth: string | null;
  headers: Headers;
  body: unknown;
}

/** A fake Cloudflare API: `routes` maps "METHOD /path" (path after /client/v4) to a result or a Response. */
function fakeApi(routes: Record<string, unknown | ((c: Call) => unknown)>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      auth: headers.get("Authorization"),
      headers,
      body: init?.body,
    };
    calls.push(call);
    const key = `${call.method} ${url.pathname.replace("/client/v4", "")}`;
    if (!(key in routes)) {
      return new Response(JSON.stringify({ success: false, errors: [{ code: 10007, message: "not found" }] }), {
        status: 404,
      });
    }
    let r = routes[key];
    if (typeof r === "function") r = (r as (c: Call) => unknown)(call);
    if (r instanceof Response) return r;
    return new Response(JSON.stringify({ success: true, errors: [], result: r ?? null }), { status: 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function payload(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "slopmail-deploy-test-"));
  mkdirSync(path.join(dir, "worker"));
  mkdirSync(path.join(dir, "web/assets"), { recursive: true });
  mkdirSync(path.join(dir, "scheduler"));
  mkdirSync(path.join(dir, "migrations"));
  writeFileSync(path.join(dir, "worker/index.js"), "export default {};");
  writeFileSync(path.join(dir, "worker/README.md"), "not a module");
  writeFileSync(path.join(dir, "scheduler/index.js"), "export default { scheduled() {} };");
  writeFileSync(path.join(dir, "web/index.html"), "<!doctype html>");
  writeFileSync(path.join(dir, "web/assets/app.js"), "console.log(1)");
  writeFileSync(path.join(dir, "migrations/0001_init.sql"), "CREATE TABLE a(x);");
  writeFileSync(path.join(dir, "migrations/0002_more.sql"), "CREATE TABLE b(y);\r\n");
  writeFileSync(
    path.join(dir, "ota.json"),
    JSON.stringify({
      assets: {
        config: { not_found_handling: "single-page-application", run_worker_first: ["/api/*"], _headers: "/*\n  X: y" },
        files: {
          "/index.html": { hash: "h-index", size: 15, contentType: "text/html; charset=utf-8" },
          "/assets/app.js": { hash: "h-app", size: 14, contentType: "application/javascript" },
        },
      },
    }),
  );
  return dir;
}

const TOKEN = "cf-token-SECRET";
const SCRIPT = "/accounts/acc-1/workers/scripts/slopmail-example-com";

function cfgFor(dir: string) {
  return installConfig({
    domain: "example.com",
    hostname: "mail.example.com",
    d1Id: "d1-uuid",
    r2Bucket: "slopmail-example-com",
    vars: { DOMAIN: "example.com", SLOPMAIL_VERSION: "1.0.0" },
    payloadDir: dir,
  });
}

async function metadataOf(call: Call): Promise<Record<string, unknown>> {
  const form = call.body as FormData;
  return JSON.parse(String(form.get("metadata"))) as Record<string, unknown>;
}

describe("deployInstall", () => {
  it("uploads missing assets, then the script with bindings, secrets and the first DO migration", async () => {
    const dir = payload();
    const api = fakeApi({
      [`POST ${SCRIPT}/assets-upload-session`]: { jwt: "session-jwt", buckets: [["h-app"]] },
      "POST /accounts/acc-1/workers/assets/upload": { jwt: "done-jwt" },
      [`PUT ${SCRIPT}`]: {},
      [`POST ${SCRIPT}/subdomain`]: { enabled: false, previews_enabled: false },
    });
    const ctx: WranglerCtx = { token: TOKEN, accountId: "acc-1", fetchImpl: api.fetchImpl };

    await deployInstall(ctx, cfgFor(dir), { SESSION_SECRET: "s3cret" });

    const session = api.calls.find((c) => c.url.pathname.endsWith("/assets-upload-session"))!;
    expect(JSON.parse(String(session.body))).toEqual({
      manifest: { "/index.html": { hash: "h-index", size: 15 }, "/assets/app.js": { hash: "h-app", size: 14 } },
    });
    const upload = api.calls.find((c) => c.url.pathname.endsWith("/workers/assets/upload"))!;
    expect(upload.auth).toBe("Bearer session-jwt");
    expect(upload.url.searchParams.get("base64")).toBe("true");
    const part = (upload.body as FormData).get("h-app") as File;
    expect(Buffer.from(await part.text(), "base64").toString()).toBe("console.log(1)");
    expect(part.type).toBe("application/javascript");

    const put = api.calls.find((c) => c.method === "PUT" && c.url.pathname === `/client/v4${SCRIPT}`)!;
    expect(put.auth).toBe(`Bearer ${TOKEN}`);
    const meta = await metadataOf(put);
    expect(meta).toEqual({
      main_module: "index.js",
      bindings: [
        { name: "DOMAIN", type: "plain_text", text: "example.com" },
        { name: "SLOPMAIL_VERSION", type: "plain_text", text: "1.0.0" },
        { name: "SESSION_SECRET", type: "secret_text", text: "s3cret" },
        { name: "MAILBOX_HUB", type: "durable_object_namespace", class_name: "MailboxHub" },
        { name: "MAIL", type: "r2_bucket", bucket_name: "slopmail-example-com" },
        { name: "DB", type: "d1", database_id: "d1-uuid" },
        { name: "AI", type: "ai" },
        { name: "ASSETS", type: "assets" },
      ],
      compatibility_date: "2026-12-01",
      compatibility_flags: ["nodejs_compat"],
      migrations: { new_tag: "v1", steps: [{ new_sqlite_classes: ["MailboxHub"] }] },
      keep_bindings: ["secret_text", "secret_key"],
      assets: {
        jwt: "done-jwt",
        config: { not_found_handling: "single-page-application", run_worker_first: ["/api/*"], _headers: "/*\n  X: y" },
      },
      observability: { enabled: true },
    });
    const form = put.body as FormData;
    expect([...form.keys()]).toEqual(["metadata", "index.js"]);
    expect((form.get("index.js") as File).type).toBe("application/javascript+module");

    const sub = api.calls.find((c) => c.url.pathname.endsWith("/subdomain"))!;
    expect(JSON.parse(String(sub.body))).toEqual({ enabled: false, previews_enabled: false });
    expect(sub.headers.get("Cloudflare-Workers-Script-Api-Date")).toBe("2025-08-01");
    expect(api.calls.some((c) => c.url.pathname.endsWith("/schedules"))).toBe(false);
  });

  it("skips the upload when Cloudflare has every asset, and sends no DO migration once v1 is applied", async () => {
    const dir = payload();
    const api = fakeApi({
      [`POST ${SCRIPT}/assets-upload-session`]: { jwt: "session-jwt", buckets: [] },
      "GET /accounts/acc-1/workers/services/slopmail-example-com": {
        default_environment: { script: { migration_tag: "v1" } },
      },
      [`PUT ${SCRIPT}`]: {},
      [`POST ${SCRIPT}/subdomain`]: {},
    });
    await deployInstall({ token: TOKEN, accountId: "acc-1", fetchImpl: api.fetchImpl }, cfgFor(dir));

    expect(api.calls.some((c) => c.url.pathname.includes("/workers/assets/upload"))).toBe(false);
    const meta = await metadataOf(api.calls.find((c) => c.method === "PUT")!);
    expect(meta.migrations).toBeUndefined();
    expect((meta.assets as { jwt: string }).jwt).toBe("session-jwt");
    expect((meta.bindings as { type: string }[]).some((b) => b.type === "secret_text")).toBe(false);
  });

  it("uploads one asset per request when the session asks for it", async () => {
    const dir = payload();
    const claims = Buffer.from(JSON.stringify({ wrangler_single_asset_uploads: true })).toString("base64url");
    const jwt = `x.${claims}.y`;
    const api = fakeApi({
      [`POST ${SCRIPT}/assets-upload-session`]: { jwt, buckets: [["h-index", "h-app"]] },
      "POST /accounts/acc-1/workers/assets/upload/h-index": null,
      "POST /accounts/acc-1/workers/assets/upload/h-app": { jwt: "done-jwt" },
      [`PUT ${SCRIPT}`]: {},
      [`POST ${SCRIPT}/subdomain`]: {},
    });
    await deployInstall({ token: TOKEN, accountId: "acc-1", fetchImpl: api.fetchImpl }, cfgFor(dir));

    const uploads = api.calls.filter((c) => c.url.pathname.includes("/workers/assets/upload/"));
    expect(uploads.map((c) => c.url.pathname.split("/").pop())).toEqual(["h-index", "h-app"]);
    expect(await (uploads[0]!.body as Blob).text()).toBe("<!doctype html>");
    const meta = await metadataOf(api.calls.find((c) => c.method === "PUT")!);
    expect((meta.assets as { jwt: string }).jwt).toBe("done-jwt");
  });

  it("throws a WranglerError without the token or secret values", async () => {
    const dir = payload();
    const api = fakeApi({
      [`POST ${SCRIPT}/assets-upload-session`]: { jwt: "j", buckets: [] },
      [`PUT ${SCRIPT}`]: () =>
        new Response(
          JSON.stringify({ success: false, errors: [{ code: 10021, message: `bad s3cret ${TOKEN}` }] }),
          { status: 400 },
        ),
    });
    const err = await deployInstall(
      { token: TOKEN, accountId: "acc-1", fetchImpl: api.fetchImpl },
      cfgFor(dir),
      { RESEND_API_KEY: "s3cret" },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(WranglerError);
    const msg = (err as Error).message;
    expect(msg).toContain("Deploying slopmail-example-com failed");
    expect(msg).not.toContain("s3cret");
    expect(msg).not.toContain(TOKEN);
  });
});

describe("deployScheduler", () => {
  it("deploys the scheduler with service bindings and sets its cron", async () => {
    const dir = payload();
    const S = "/accounts/acc-1/workers/scripts/slopmail-scheduler";
    const api = fakeApi({ [`PUT ${S}`]: {}, [`PUT ${S}/schedules`]: [], [`POST ${S}/subdomain`]: {} });

    await deployScheduler(
      { token: TOKEN, accountId: "acc-1", fetchImpl: api.fetchImpl },
      schedulerConfig([{ domain: "example.com" }], dir),
    );

    const meta = await metadataOf(api.calls.find((c) => c.method === "PUT" && c.url.pathname.endsWith("slopmail-scheduler"))!);
    expect(meta).toEqual({
      main_module: "index.js",
      bindings: [
        { name: "I_EXAMPLE_COM", type: "service", service: "slopmail-example-com", entrypoint: "SlopmailEntrypoint" },
      ],
      compatibility_date: "2026-12-01",
      keep_bindings: ["secret_text", "secret_key"],
    });
    const sched = api.calls.find((c) => c.url.pathname.endsWith("/schedules"))!;
    expect(JSON.parse(String(sched.body))).toEqual([{ cron: "* * * * *" }]);
    expect(api.calls.some((c) => c.url.pathname.includes("assets"))).toBe(false);
  });
});

describe("applyMigrations", () => {
  it("creates the bookkeeping table and applies only the pending files, each with its row", async () => {
    const dir = payload();
    const Q = "/accounts/acc-1/d1/database/d1-uuid/query";
    const sqls: string[] = [];
    const api = fakeApi({
      [`POST ${Q}`]: (c: Call) => {
        const sql = (JSON.parse(String(c.body)) as { sql: string }).sql;
        sqls.push(sql);
        if (sql.startsWith("SELECT")) return [{ success: true, results: [{ name: "0001_init.sql" }] }];
        return [{ success: true, results: [] }];
      },
    });

    await applyMigrations({ token: TOKEN, accountId: "acc-1", fetchImpl: api.fetchImpl }, cfgFor(dir));

    expect(sqls).toHaveLength(3);
    expect(sqls[0]).toMatch(/^CREATE TABLE IF NOT EXISTS d1_migrations\(/);
    expect(sqls[1]).toBe("SELECT * FROM d1_migrations ORDER BY id");
    expect(sqls[2]).toBe("CREATE TABLE b(y);\n\nINSERT INTO d1_migrations (name)\nvalues ('0002_more.sql');");
  });

  it("fails when D1 reports a failed statement", async () => {
    const dir = payload();
    const api = fakeApi({
      "POST /accounts/acc-1/d1/database/d1-uuid/query": (c: Call) =>
        String(c.body).includes("SELECT") ? [{ success: true, results: [] }] : [{ success: false }],
    });
    await expect(
      applyMigrations({ token: TOKEN, accountId: "acc-1", fetchImpl: api.fetchImpl }, cfgFor(dir)),
    ).rejects.toBeInstanceOf(WranglerError);
  });
});
