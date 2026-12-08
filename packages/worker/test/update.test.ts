import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { compareVersions, isNewer } from "../src/update/semver";
import { gunzip, untar } from "../src/update/tar";
import { OTA_SCHEMA, runStep, STEPS, updateStatus, UpdateError, workerName, type OtaManifest } from "../src/update/ota";
import type { Env } from "../src/env";
import { api, loginAs } from "./helpers";

const enc = new TextEncoder();

/** Minimal ustar writer (with a pax header for long paths) for building fake npm tarballs. */
function tar(files: Record<string, string | Uint8Array>): Uint8Array<ArrayBuffer> {
  const blocks: Uint8Array[] = [];
  const header = (name: string, size: number, type: string) => {
    const h = new Uint8Array(512);
    const put = (s: string, off: number, len: number) => h.set(enc.encode(s).subarray(0, len), off);
    put(name, 0, 100);
    put("0000644\0", 100, 8);
    put("0000000\0", 108, 8);
    put("0000000\0", 116, 8);
    put(size.toString(8).padStart(11, "0") + "\0", 124, 12);
    put("00000000000\0", 136, 12);
    put("        ", 148, 8);
    put(type, 156, 1);
    put("ustar\0", 257, 6);
    put("00", 263, 2);
    let sum = 0;
    for (const b of h) sum += b;
    put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    return h;
  };
  const pad = (n: number) => new Uint8Array((512 - (n % 512)) % 512);
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === "string" ? enc.encode(content) : content;
    if (name.length > 100) {
      const rec = ` path=${name}\n`;
      let len = rec.length + 2;
      if (String(len).length + rec.length !== len) len = String(len + 1).length + rec.length;
      const pax = enc.encode(`${len}${rec}`);
      blocks.push(header("PaxHeader", pax.length, "x"), pax, pad(pax.length));
    }
    blocks.push(header(name.slice(0, 100), data.length, "0"), data, pad(data.length));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let off = 0;
  for (const b of blocks) {
    out.set(b, off);
    off += b.length;
  }
  return out;
}

async function gzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function sri(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-512", bytes));
  return "sha512-" + btoa(String.fromCharCode(...d));
}

describe("semver", () => {
  it("orders versions", () => {
    expect(compareVersions("0.1.0", "0.2.0")).toBe(-1);
    expect(compareVersions("1.0.0", "0.9.9")).toBe(1);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
    expect(isNewer("0.2.0", "0.1.0")).toBe(true);
    expect(isNewer("0.1.0", "0.1.0")).toBe(false);
    expect(isNewer("junk", "0.1.0")).toBe(false);
    expect(isNewer(null, "0.1.0")).toBe(false);
    expect(isNewer("0.2.0", "0.0.0-dev")).toBe(true);
  });
});

describe("tar", () => {
  it("reads regular files, ustar prefixes and pax paths", async () => {
    const long = "package/" + "d/".repeat(60) + "file.txt";
    const gz = await gzip(tar({ "package/a.txt": "hello", [long]: "deep" }));
    const files = untar(await gunzip(gz));
    expect(new TextDecoder().decode(files.get("package/a.txt"))).toBe("hello");
    expect(new TextDecoder().decode(files.get(long))).toBe("deep");
  });
  it("filters and rejects truncated archives", () => {
    const t = tar({ "a.txt": "x".repeat(600), "b.txt": "y" });
    expect([...untar(t, (p) => p === "b.txt").keys()]).toEqual(["b.txt"]);
    expect(() => untar(t.slice(0, 700))).toThrow(/truncated/);
  });
});

describe("workerName", () => {
  it("matches the CLI's resource names", () => {
    expect(workerName("Example.co.uk")).toBe("slopmail-example-co-uk");
  });
});

// ---- A fake npm registry + Cloudflare API --------------------------------------------------

const ACCOUNT = "acc123";
const TOKEN = "cf-update-token";
const NEW = "0.2.0";

function manifest(overrides: Partial<OtaManifest> = {}): OtaManifest {
  return {
    otaSchema: OTA_SCHEMA,
    version: NEW,
    compatibility_date: "2026-12-01",
    compatibility_flags: ["nodejs_compat"],
    worker: { main: "index.js", modules: ["index.js"] },
    scheduler: { main: "index.js", crons: ["* * * * *"] },
    assets: {
      config: { not_found_handling: "single-page-application", run_worker_first: ["/api/*"], _headers: "/*\n  X: y\n" },
      files: {
        "/index.html": { hash: "h-index", size: 15, contentType: "text/html; charset=utf-8" },
        "/assets/app.js": { hash: "h-app", size: 9, contentType: "text/javascript; charset=utf-8" },
      },
    },
    migrations: [
      { name: "0001_init.sql", statements: ["CREATE TABLE messages (x)"] }, // already applied: must not run again
      { name: "0002_ota_test.sql", statements: ["CREATE TABLE ota_test (id INTEGER)", "INSERT INTO ota_test (id) VALUES (7)"] },
    ],
    ...overrides,
  };
}

async function release(m: OtaManifest | null) {
  const files: Record<string, string> = {
    "package/package.json": JSON.stringify({ name: "slopmail", version: NEW }),
    "package/dist/cli.js": "// cli",
    "package/dist/payload/worker/index.js": "export default { fetch() { return new Response('v2') } }",
    "package/dist/payload/scheduler/index.js": "export default { scheduled() {} }",
    "package/dist/payload/web/index.html": "<!doctype html>",
    "package/dist/payload/web/assets/app.js": "console.log",
  };
  if (m) files["package/dist/payload/ota.json"] = JSON.stringify(m);
  const tgz = await gzip(tar(files));
  return { tgz, integrity: await sri(tgz) };
}

interface Call {
  method: string;
  url: string;
  auth: string | null;
  body?: unknown;
  form?: Record<string, { type: string; text: string }>;
}

function fakeWorld(
  rel: { tgz: Uint8Array<ArrayBuffer>; integrity: string },
  opts: { latest?: string; schedulerExists?: boolean; single?: boolean; extraBindings?: Record<string, unknown>[] } = {},
) {
  const calls: Call[] = [];
  const jwtPayload = btoa(JSON.stringify(opts.single ? { wrangler_single_asset_uploads: true } : {}));
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const call: Call = { method: req.method, url: url.pathname + url.search, auth: req.headers.get("authorization") };
    calls.push(call);
    if (url.host === "registry.example") {
      if (url.pathname === "/slopmail/latest") return Response.json({ version: opts.latest ?? NEW, dist: { tarball: "https://registry.example/slopmail/-/slopmail.tgz", integrity: rel.integrity } });
      if (url.pathname === `/slopmail/${NEW}`) return Response.json({ version: NEW, dist: { tarball: "https://registry.example/slopmail/-/slopmail.tgz", integrity: rel.integrity } });
      if (url.pathname === "/slopmail/-/slopmail.tgz") return new Response(rel.tgz);
      return new Response("nope", { status: 404 });
    }
    expect(url.host).toBe("api.cloudflare.com");
    const p = url.pathname.replace("/client/v4", "");
    const ct = req.headers.get("content-type") ?? "";
    if (ct.startsWith("multipart/form-data")) {
      const fd = await req.formData();
      call.form = {};
      for (const [k, v] of fd.entries()) {
        const f = v as unknown as File;
        call.form[k] = typeof v === "string" ? { type: "string", text: v } : { type: f.type, text: await f.text() };
      }
    } else if (req.method !== "GET") {
      const t = await req.text();
      try {
        call.body = JSON.parse(t);
      } catch {
        call.body = t;
      }
    }
    const script = `/accounts/${ACCOUNT}/workers/scripts/`;
    if (p === `${script}slopmail-example-test/settings`)
      return ok({
        bindings: [
          { type: "plain_text", name: "DOMAIN", text: "example.test" },
          { type: "plain_text", name: "SLOPMAIL_VERSION", text: "0.1.0" },
          { type: "d1", name: "DB", id: "d1-id" },
          { type: "r2_bucket", name: "MAIL", bucket_name: "slopmail-example-test" },
          { type: "assets", name: "ASSETS" },
          { type: "secret_text", name: "SESSION_SECRET" },
          ...(opts.extraBindings ?? []),
        ],
        observability: { enabled: true },
      });
    if (p === `${script}slopmail-scheduler/settings`)
      return opts.schedulerExists === false
        ? Response.json({ success: false, errors: [{ code: 10007, message: "not found" }] }, { status: 404 })
        : ok({ bindings: [{ type: "service", name: "I_EXAMPLE_TEST", service: "slopmail-example-test", entrypoint: "SlopmailEntrypoint" }] });
    if (p === `${script}slopmail-example-test/assets-upload-session`) return ok({ jwt: `x.${jwtPayload}.y`, buckets: [["h-index", "h-app"]] });
    if (p.startsWith(`/accounts/${ACCOUNT}/workers/assets/upload`)) return ok({ jwt: "completion-jwt" });
    if (p === `${script}slopmail-example-test` && req.method === "PUT") return ok({ id: "slopmail-example-test" });
    if (p === `${script}slopmail-scheduler` && req.method === "PUT") return ok({ id: "slopmail-scheduler" });
    if (p === `${script}slopmail-scheduler/schedules`) return ok({ schedules: [] });
    return Response.json({ success: false, errors: [{ code: 1, message: `unexpected ${req.method} ${p}` }] }, { status: 400 });
  };
  return { calls, fetchFn };
}

const otaEnv = (extra: Partial<Env> = {}): Env =>
  ({ ...env, AI: {} as Ai, SLOPMAIL_VERSION: "0.1.0", CF_ACCOUNT_ID: ACCOUNT, CF_UPDATE_TOKEN: TOKEN, UPDATE_REGISTRY: "https://registry.example", ...extra }) as Env;

async function clearState() {
  await env.DB.prepare("DELETE FROM meta WHERE key IN ('update_check', 'update_blocked')").run();
  await env.DB.prepare("DROP TABLE IF EXISTS ota_test").run();
  await env.DB.prepare("DELETE FROM d1_migrations WHERE name = '0002_ota_test.sql'").run();
  const l = await env.MAIL.list({ prefix: "_ota/" });
  if (l.objects.length) await env.MAIL.delete(l.objects.map((o) => o.key));
}

describe("update status", () => {
  beforeEach(clearState);

  it("reports a newer release and caches the check", async () => {
    const w = fakeWorld(await release(manifest()));
    const e = otaEnv();
    const s = await updateStatus(e, { fetch: w.fetchFn, now: 1_000_000 });
    expect(s).toMatchObject({ current: "0.1.0", latest: NEW, updateAvailable: true, canApply: true, needsCli: false, repair: false, checkError: null });
    expect(s.cliCommand).toBe("npx slopmail@latest example.test");
    await updateStatus(e, { fetch: w.fetchFn, now: 1_000_000 + 3600_000 });
    expect(w.calls.filter((c) => c.url === "/slopmail/latest")).toHaveLength(1);
    await updateStatus(e, { fetch: w.fetchFn, now: 1_000_000 + 7 * 3600_000 });
    expect(w.calls.filter((c) => c.url === "/slopmail/latest")).toHaveLength(2);
  });

  it("force re-checks at most once a minute", async () => {
    const w = fakeWorld(await release(manifest()));
    const e = otaEnv();
    await updateStatus(e, { fetch: w.fetchFn, now: 5_000_000 });
    await updateStatus(e, { fetch: w.fetchFn, now: 5_000_000 + 10_000 }, { force: true });
    await updateStatus(e, { fetch: w.fetchFn, now: 5_000_000 + 61_000 }, { force: true });
    expect(w.calls.filter((c) => c.url === "/slopmail/latest")).toHaveLength(2);
  });

  it("keeps the last known version when the registry fails", async () => {
    const w = fakeWorld(await release(manifest()));
    const e = otaEnv();
    await updateStatus(e, { fetch: w.fetchFn, now: 1 });
    const broken = async () => new Response("down", { status: 503 });
    const s = await updateStatus(e, { fetch: broken, now: 1 + 7 * 3600_000 });
    expect(s.latest).toBe(NEW);
    expect(s.checkError).toMatch(/503/);
  });

  it("is not available when current or older, and can't apply without credentials", async () => {
    const w = fakeWorld(await release(manifest()), { latest: "0.1.0" });
    const s = await updateStatus(otaEnv({ CF_UPDATE_TOKEN: undefined }), { fetch: w.fetchFn, now: 1 });
    expect(s).toMatchObject({ updateAvailable: false, canApply: false });
  });
});

describe("over-the-air update", () => {
  beforeEach(clearState);

  async function runAll(e: Env, fetchFn: (i: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
    const results = [];
    for (const step of STEPS) results.push(await runStep(e, { fetch: fetchFn, now: Date.now() }, NEW, step));
    return results;
  }

  it("downloads, verifies, migrates, and deploys the release with the install's bindings", async () => {
    const w = fakeWorld(await release(manifest()));
    const e = otaEnv();
    const results = await runAll(e, w.fetchFn);
    expect(results.map((r) => r.next)).toEqual(["migrate", "scheduler", "deploy", null]);
    expect(results[1]!.migrations).toEqual(["0002_ota_test.sql"]);
    expect(await env.DB.prepare("SELECT id FROM ota_test").first()).toEqual({ id: 7 });

    // Every Cloudflare call uses the update token (or the asset session's own JWT); never anything else.
    for (const c of w.calls.filter((c) => c.url.startsWith("/client/v4"))) {
      expect(c.auth === `Bearer ${TOKEN}` || c.auth?.startsWith("Bearer x.")).toBe(true);
    }

    const session = w.calls.find((c) => c.url.endsWith("/assets-upload-session"))!;
    expect(session.body).toEqual({ manifest: { "/index.html": { hash: "h-index", size: 15 }, "/assets/app.js": { hash: "h-app", size: 9 } } });
    const upload = w.calls.find((c) => c.url.startsWith(`/client/v4/accounts/${ACCOUNT}/workers/assets/upload?base64=true`))!;
    expect(atob(upload.form!["h-index"]!.text)).toBe("<!doctype html>");
    expect(upload.form!["h-app"]!.type).toMatch(/^text\/javascript/);

    const put = w.calls.find((c) => c.method === "PUT" && c.url.endsWith("/scripts/slopmail-example-test"))!;
    const meta = JSON.parse(put.form!.metadata!.text);
    expect(meta).toMatchObject({
      main_module: "index.js",
      compatibility_date: "2026-12-01",
      compatibility_flags: ["nodejs_compat"],
      keep_bindings: ["secret_text", "secret_key"],
      assets: { jwt: "completion-jwt", config: { not_found_handling: "single-page-application", _headers: "/*\n  X: y\n" } },
    });
    expect(meta.bindings).toContainEqual({ type: "plain_text", name: "SLOPMAIL_VERSION", text: NEW });
    expect(meta.bindings).toContainEqual({ type: "d1", name: "DB", id: "d1-id" });
    expect(meta.bindings.some((b: { type: string }) => b.type === "secret_text")).toBe(false);
    expect(put.form!["index.js"]!.text).toContain("v2");
    expect(put.form!["index.js"]!.type).toBe("application/javascript+module");

    const sched = w.calls.find((c) => c.method === "PUT" && c.url.endsWith("/scripts/slopmail-scheduler"))!;
    expect(JSON.parse(sched.form!.metadata!.text).bindings).toEqual([
      { type: "service", name: "I_EXAMPLE_TEST", service: "slopmail-example-test", entrypoint: "SlopmailEntrypoint" },
    ]);
    expect(w.calls.find((c) => c.url.endsWith("/slopmail-scheduler/schedules"))!.body).toEqual([{ cron: "* * * * *" }]);

    // Staged files are cleaned up after deploy.
    expect((await env.MAIL.list({ prefix: "_ota/" })).objects).toHaveLength(0);
  });

  it("repeats steps safely: a staged download is reused, applied migrations are skipped", async () => {
    const w = fakeWorld(await release(manifest()));
    const e = otaEnv();
    const deps = { fetch: w.fetchFn, now: Date.now() };
    await runStep(e, deps, NEW, "download");
    await runStep(e, deps, NEW, "download");
    expect(w.calls.filter((c) => c.url.endsWith(".tgz"))).toHaveLength(1);
    expect((await runStep(e, deps, NEW, "migrate")).migrations).toEqual(["0002_ota_test.sql"]);
    expect((await runStep(e, deps, NEW, "migrate")).migrations).toEqual([]);
  });

  it("uploads one asset per request in single-upload mode", async () => {
    const w = fakeWorld(await release(manifest()), { single: true });
    await runAll(otaEnv(), w.fetchFn);
    const singles = w.calls.filter((c) => /\/workers\/assets\/upload\/h-/.test(c.url));
    expect(singles.map((c) => c.url.split("/").pop())).toEqual(["h-index", "h-app"]);
  });

  it("skips the scheduler when it isn't deployed", async () => {
    const w = fakeWorld(await release(manifest()), { schedulerExists: false });
    await runAll(otaEnv(), w.fetchFn);
    expect(w.calls.some((c) => c.method === "PUT" && c.url.endsWith("/scripts/slopmail-scheduler"))).toBe(false);
  });

  it("rejects a tarball that fails the integrity check, and stages nothing", async () => {
    const rel = await release(manifest());
    const other = await release(manifest({ compatibility_date: "2000-01-01" }));
    const w = fakeWorld({ tgz: other.tgz, integrity: rel.integrity });
    await expect(runStep(otaEnv(), { fetch: w.fetchFn, now: 1 }, NEW, "download")).rejects.toMatchObject({ code: "registry", message: expect.stringMatching(/integrity/) });
    expect((await env.MAIL.list({ prefix: "_ota/" })).objects).toHaveLength(0);
  });

  it("explains a release npm lists before its tarball can be downloaded", async () => {
    const rel = await release(manifest());
    const w = fakeWorld(rel);
    const fetchFn: typeof w.fetchFn = async (input, init) =>
      String(input instanceof Request ? input.url : input).endsWith(".tgz") ? new Response("Not found", { status: 404 }) : w.fetchFn(input, init);
    await expect(runStep(otaEnv(), { fetch: fetchFn, now: 1 }, NEW, "download")).rejects.toMatchObject({ code: "registry", message: expect.stringMatching(/still publishing/) });
  });

  it("refuses releases that need the CLI and reports it in the status", async () => {
    const w = fakeWorld(await release(manifest({ otaSchema: OTA_SCHEMA + 1 })));
    const e = otaEnv();
    await expect(runStep(e, { fetch: w.fetchFn, now: 1 }, NEW, "download")).rejects.toMatchObject({ code: "needs_cli" });
    expect((await updateStatus(e, { fetch: w.fetchFn, now: 1 })).needsCli).toBe(true);
  });

  it("adds bindings the release declares and keeps the install's secrets", async () => {
    const w = fakeWorld(await release(manifest({ bindings: [{ type: "ai", name: "AI" }, { type: "d1", name: "DB", id: "other" }] })));
    await runAll(otaEnv(), w.fetchFn);
    const put = w.calls.find((c) => c.method === "PUT" && c.url.endsWith("/scripts/slopmail-example-test"))!;
    const meta = JSON.parse(put.form!.metadata!.text);
    expect(meta.bindings).toContainEqual({ type: "ai", name: "AI" });
    // A binding the install already has is left as it is.
    expect(meta.bindings.filter((b: { name: string }) => b.name === "DB")).toEqual([{ type: "d1", name: "DB", id: "d1-id" }]);
    expect(meta.keep_bindings).toEqual(["secret_text", "secret_key"]);
    expect(meta.bindings.some((b: { type: string }) => b.type === "secret_text")).toBe(false);
  });

  it("installs releases with an older update schema", async () => {
    const w = fakeWorld(await release(manifest({ otaSchema: OTA_SCHEMA - 1 })));
    const results = await runAll(otaEnv(), w.fetchFn);
    expect(results.at(-1)!.next).toBeNull();
  });

  it("repairs an install that lacks a binding its version expects by redeploying the same version", async () => {
    const w = fakeWorld(await release(manifest({ bindings: [{ type: "ai", name: "AI" }] })), { latest: NEW });
    const e = otaEnv({ SLOPMAIL_VERSION: NEW, AI: undefined });
    const s = await updateStatus(e, { fetch: w.fetchFn, now: 1 });
    expect(s).toMatchObject({ updateAvailable: false, repair: true });
    expect((await updateStatus(otaEnv({ SLOPMAIL_VERSION: NEW, AI: undefined, CF_UPDATE_TOKEN: undefined }), { fetch: w.fetchFn, now: 1 })).repair).toBe(false);
    const results = await runAll(e, w.fetchFn);
    expect(results.at(-1)!.next).toBeNull();
    const put = w.calls.find((c) => c.method === "PUT" && c.url.endsWith("/scripts/slopmail-example-test"))!;
    expect(JSON.parse(put.form!.metadata!.text).bindings).toContainEqual({ type: "ai", name: "AI" });
  });

  it("adds MAILBOX_HUB and sends metadata.migrations when the existing script lacks MAILBOX_HUB", async () => {
    const w = fakeWorld(
      await release(
        manifest({
          durable_objects: [{ name: "MAILBOX_HUB", class_name: "MailboxHub" }],
          do_migrations: { new_tag: "v1", new_sqlite_classes: ["MailboxHub"] },
        }),
      ),
      { latest: NEW },
    );
    const e = otaEnv({ SLOPMAIL_VERSION: NEW, MAILBOX_HUB: undefined });
    const s = await updateStatus(e, { fetch: w.fetchFn, now: 1 });
    expect(s).toMatchObject({ updateAvailable: false, repair: true });
    const results = await runAll(e, w.fetchFn);
    expect(results.at(-1)!.next).toBeNull();
    const put = w.calls.find((c) => c.method === "PUT" && c.url.endsWith("/scripts/slopmail-example-test"))!;
    const meta = JSON.parse(put.form!.metadata!.text);
    expect(meta.bindings).toContainEqual({
      type: "durable_object_namespace",
      name: "MAILBOX_HUB",
      class_name: "MailboxHub",
    });
    expect(meta.migrations).toEqual({ new_tag: "v1", new_sqlite_classes: ["MailboxHub"] });
  });

  it("omits metadata.migrations when MAILBOX_HUB is already present on the script", async () => {
    const w = fakeWorld(
      await release(
        manifest({
          durable_objects: [{ name: "MAILBOX_HUB", class_name: "MailboxHub" }],
          do_migrations: { new_tag: "v1", new_sqlite_classes: ["MailboxHub"] },
        }),
      ),
      {
        extraBindings: [{ type: "durable_object_namespace", name: "MAILBOX_HUB", class_name: "MailboxHub" }],
      },
    );
    const results = await runAll(otaEnv(), w.fetchFn);
    expect(results.at(-1)!.next).toBeNull();
    const put = w.calls.find((c) => c.method === "PUT" && c.url.endsWith("/scripts/slopmail-example-test"))!;
    const meta = JSON.parse(put.form!.metadata!.text);
    expect(meta.bindings.filter((b: { name: string }) => b.name === "MAILBOX_HUB")).toEqual([
      { type: "durable_object_namespace", name: "MAILBOX_HUB", class_name: "MailboxHub" },
    ]);
    expect(meta.migrations).toBeUndefined();
  });

  it("refuses releases without an update manifest", async () => {
    const w = fakeWorld(await release(null));
    await expect(runStep(otaEnv(), { fetch: w.fetchFn, now: 1 }, NEW, "download")).rejects.toMatchObject({ code: "needs_cli" });
  });

  it("refuses downgrades, unconfigured installs, and steps before download", async () => {
    const w = fakeWorld(await release(manifest()));
    const deps = { fetch: w.fetchFn, now: 1 };
    await expect(runStep(otaEnv({ SLOPMAIL_VERSION: NEW }), deps, NEW, "download")).rejects.toMatchObject({ code: "not_newer" });
    await expect(runStep(otaEnv({ CF_ACCOUNT_ID: undefined }), deps, NEW, "download")).rejects.toMatchObject({ code: "not_configured", status: 412 });
    await expect(runStep(otaEnv(), deps, NEW, "deploy")).rejects.toMatchObject({ code: "not_downloaded" });
    await expect(runStep(otaEnv(), deps, "nope", "download")).rejects.toBeInstanceOf(UpdateError);
  });

  it("turns Cloudflare auth failures into a clear error", async () => {
    const w = fakeWorld(await release(manifest()));
    const deps = { fetch: w.fetchFn, now: 1 };
    const e = otaEnv();
    await runStep(e, deps, NEW, "download");
    const denied = async (i: RequestInfo | URL, init?: RequestInit) =>
      String(i).includes("api.cloudflare.com")
        ? Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 })
        : w.fetchFn(i, init);
    const err = await runStep(e, { fetch: denied, now: 1 }, NEW, "deploy").catch((x) => x);
    expect(err).toMatchObject({ code: "cloudflare", status: 502 });
    expect(err.message).toMatch(/Authentication error.*token/);
    expect(err.message).not.toContain(TOKEN);
  });
});

describe("update routes", () => {
  beforeEach(clearState);

  it("need a session", async () => {
    expect((await api("/api/update")).status).toBe(401);
    expect((await api("/api/update/apply", { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("validate apply requests and report step errors as JSON", async () => {
    const cookie = await loginAs();
    expect((await api("/api/update/apply", { method: "POST", cookie, body: JSON.stringify({ version: NEW, step: "rm -rf" }) })).status).toBe(400);
    const res = await api("/api/update/apply", { method: "POST", cookie, body: JSON.stringify({ version: NEW, step: "download" }) });
    expect(res.status).toBe(412);
    expect(await res.json()).toMatchObject({ error: "not_configured" });
  });

  it("GET /api/update returns the status", async () => {
    const cookie = await loginAs();
    await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('update_check', ?)")
      .bind(JSON.stringify({ latest: "9.9.9", checkedAt: Date.now(), error: null }))
      .run();
    const res = await api("/api/update", { cookie });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ current: "0.0.0-dev", latest: "9.9.9", updateAvailable: true, canApply: false });
  });
});
