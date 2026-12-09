import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CfError, type CfClient } from "../src/cf/client.js";
import { updateTokenTemplateUrl } from "../src/cf/preflight.js";
import type { Install } from "../src/cf/workers.js";
import { domainMenu, type MenuDeps } from "../src/flows/menu.js";
import { enableWebUpdates, ensureWebUpdates, turnOnWebUpdates } from "../src/flows/webUpdates.js";
import type { Ui } from "../src/ui.js";
// @ts-expect-error plain .mjs build helper
import { assetContentType, buildOtaManifest, OTA_SCHEMA } from "../scripts/ota-manifest.mjs";

function fakeUi(answers: { password?: string[]; confirm?: boolean[]; select?: unknown[] }) {
  const notes: { title?: string; msg: string }[] = [];
  const links: string[] = [];
  const selects: { msg: string; labels: string[] }[] = [];
  const pw = [...(answers.password ?? [])];
  const cf = [...(answers.confirm ?? [])];
  const sel = [...(answers.select ?? [])];
  const ui: Ui = {
    note: (msg, title) => void notes.push({ msg, title }),
    confirm: async (msg) => {
      if (!cf.length) throw new Error(`unexpected confirm: ${msg}`);
      return cf.shift()!;
    },
    text: async (msg) => {
      throw new Error(`unexpected text: ${msg}`);
    },
    password: async (msg) => {
      if (!pw.length) throw new Error(`unexpected password: ${msg}`);
      return pw.shift()!;
    },
    select: async <T,>(msg: string, options: { value: T; label: string }[]) => {
      selects.push({ msg, labels: options.map((o) => o.label) });
      if (!sel.length) throw new Error(`unexpected select: ${msg}`);
      return sel.shift() as T;
    },
    spinner: () => ({ start() {}, stop() {} }),
    cancelled: () => false,
    link: (url) => void links.push(url),
  };
  return { ui, notes, links, selects };
}

const install = (over: Partial<Install> = {}): Install => ({
  domain: "example.com",
  worker: "slopmail-example-com",
  version: "0.1.0",
  hostname: "mail.example.com",
  d1Id: "d1",
  r2Bucket: "slopmail-example-com",
  hasResendKey: false,
  hasAi: false,
  webUpdates: false,
  vars: {},
  ...over,
});

type TokenStub = { id: string; name: string; policies?: { permission_groups: { id: string }[] }[] };

function deps(ui: Ui, opts: { probeStatus?: number; canMint?: boolean; analytics?: boolean; tokens?: TokenStub[] } = {}) {
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const cf: CfClient = {
    accountId: "acc-1",
    request: async <T,>(method: string, p: string, o?: { body?: unknown; query?: Record<string, string | number> }) => {
      if (p.includes("/tokens")) {
        if (!opts.canMint) throw new CfError("Unauthorized", 403, [9109], p);
        if (p.endsWith("/permission_groups"))
          return [
            { id: "pg-ws", name: "Workers Scripts Write" },
            { id: "pg-ai", name: "Workers AI Read" },
            ...(opts.analytics ? [{ id: "pg-an", name: "Account Analytics Read" }] : []),
          ].filter((g) => g.name === o?.query?.name) as T;
      }
      requests.push({ method, path: p, body: o?.body });
      if (method === "POST" && p.endsWith("/tokens")) return { id: "tok-new", value: "minted-token" } as T;
      return {} as T;
    },
    paginate: async <T,>(p: string) => {
      if (!opts.canMint) throw new CfError("Unauthorized", 403, [9109], p);
      return (opts.tokens ?? []) as T[];
    },
  };
  const probes: { url: string; auth: string | null }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    probes.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    const status = opts.probeStatus ?? 200;
    return Response.json(
      status === 200 ? { success: true, result: [] } : { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
      { status },
    );
  }) as typeof fetch;
  const d = { cf, ui, token: "main-token", fetchImpl, payloadDir: "/x", now: () => 0, wrangler: {} } as unknown as MenuDeps;
  return { d, requests, probes };
}

describe("web updates", () => {
  it("swaps an old CLI-made update token for one that can read analytics, saving the new one first", async () => {
    const { ui } = fakeUi({});
    const { d, requests } = deps(ui, {
      canMint: true,
      analytics: true,
      tokens: [{ id: "tok-old", name: "slopmail-updates example.com", policies: [{ permission_groups: [{ id: "pg-ws" }] }] }],
    });
    const inst = install({ webUpdates: true });
    expect(await ensureWebUpdates(d, inst)).toBe("already");
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /accounts/acc-1/tokens",
      "PUT /accounts/acc-1/workers/scripts/slopmail-example-com/secrets",
      "PUT /accounts/acc-1/workers/scripts/slopmail-example-com/secrets",
      "DELETE /accounts/acc-1/tokens/tok-old",
    ]);
    expect((requests[0]!.body as { policies: { permission_groups: unknown }[] }).policies[0]!.permission_groups).toEqual([
      { id: "pg-ws" },
      { id: "pg-ai" },
      { id: "pg-an" },
    ]);
  });

  it("leaves an update token alone when it can already read analytics, or wasn't made by the CLI", async () => {
    const { ui } = fakeUi({});
    const has = deps(ui, {
      canMint: true,
      analytics: true,
      tokens: [{ id: "t", name: "slopmail-updates example.com", policies: [{ permission_groups: [{ id: "pg-ws" }, { id: "pg-an" }] }] }],
    });
    expect(await ensureWebUpdates(has.d, install({ webUpdates: true }))).toBe("already");
    expect(has.requests).toEqual([]);
    const pasted = deps(ui, { canMint: true, analytics: true, tokens: [] });
    expect(await ensureWebUpdates(pasted.d, install({ webUpdates: true }))).toBe("already");
    expect(pasted.requests).toEqual([]);
  });

  it("asks for a token at most once per run when it can't create one", async () => {
    const { ui, notes } = fakeUi({ password: [""], select: ["upgrade", "quit"] });
    const { d } = deps(ui);
    const upgrade = vi.fn(async (dd: MenuDeps, i: Install) => {
      await turnOnWebUpdates(dd, i);
      return "upgraded" as const;
    });
    const md: MenuDeps = { ...d, upgradeInstall: upgrade };
    await domainMenu(md, install({ version: "0.0.1" }));
    expect(upgrade).toHaveBeenCalledOnce();
    expect(md.webUpdatesDeclined).toBe(true);
    // A second password prompt would throw in fakeUi and show up as this note.
    expect(notes.map((n) => n.title)).not.toContain("Couldn't turn on updates from the web app");
  });

  it("creates its own Workers-Scripts-only token when the CLI's token can, replacing an old one", async () => {
    const { ui, notes } = fakeUi({});
    const { d, requests } = deps(ui, { canMint: true, tokens: [{ id: "tok-old", name: "slopmail-updates example.com" }, { id: "x", name: "other" }] });
    const inst = install();
    expect(await ensureWebUpdates(d, inst)).toBe("enabled");
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "DELETE /accounts/acc-1/tokens/tok-old",
      "POST /accounts/acc-1/tokens",
      "PUT /accounts/acc-1/workers/scripts/slopmail-example-com/secrets",
      "PUT /accounts/acc-1/workers/scripts/slopmail-example-com/secrets",
    ]);
    expect(requests[1]!.body).toEqual({
      name: "slopmail-updates example.com",
      policies: [{ effect: "allow", resources: { "com.cloudflare.api.account.acc-1": "*" }, permission_groups: [{ id: "pg-ws" }, { id: "pg-ai" }] }],
    });
    expect(requests[3]!.body).toEqual({ name: "CF_UPDATE_TOKEN", text: "minted-token", type: "secret_text" });
    expect(inst.webUpdates).toBe(true);
    expect(notes.map((n) => n.msg).join("\n")).not.toContain("minted-token");
    expect(await ensureWebUpdates(d, inst)).toBe("already");
  });

  it("checks the new token, then stores account id and token as Worker secrets", async () => {
    const { ui, links, notes } = fakeUi({ password: ["  upd-token  "] });
    const { d, requests, probes } = deps(ui);
    const inst = install();
    expect(await enableWebUpdates(d, inst)).toBe("enabled");
    expect(links).toEqual([updateTokenTemplateUrl("acc-1")]);
    expect(probes).toEqual([{ url: "https://api.cloudflare.com/client/v4/accounts/acc-1/workers/scripts", auth: "Bearer upd-token" }]);
    expect(requests).toEqual([
      { method: "PUT", path: "/accounts/acc-1/workers/scripts/slopmail-example-com/secrets", body: { name: "CF_ACCOUNT_ID", text: "acc-1", type: "secret_text" } },
      { method: "PUT", path: "/accounts/acc-1/workers/scripts/slopmail-example-com/secrets", body: { name: "CF_UPDATE_TOKEN", text: "upd-token", type: "secret_text" } },
    ]);
    expect(inst.webUpdates).toBe(true);
    expect(notes.at(-1)?.msg).toContain("https://mail.example.com/settings");
  });

  it("the token link asks for Workers Scripts · Edit on this account only", () => {
    const u = new URL(updateTokenTemplateUrl("acc-1"));
    expect(JSON.parse(u.searchParams.get("permissionGroupKeys")!)).toEqual([{ key: "workers_scripts", type: "edit" }]);
    expect(u.searchParams.get("accountId")).toBe("acc-1");
  });

  it("changes nothing when the token is rejected, empty, or the CLI's own token", async () => {
    for (const [pw, status] of [["bad", 403], ["", 200], ["main-token", 200]] as const) {
      const { ui } = fakeUi({ password: [pw] });
      const { d, requests } = deps(ui, { probeStatus: status });
      expect(await enableWebUpdates(d, install())).toBe("cancelled");
      expect(requests).toEqual([]);
    }
  });

  it("the domain menu offers turning web updates on only while they're off, and never off", async () => {
    for (const on of [false, true]) {
      const { ui, selects } = fakeUi({ select: on ? ["quit"] : ["web-updates", "quit"] });
      const { d } = deps(ui);
      const enable = vi.fn(async () => "cancelled" as const);
      await domainMenu({ ...d, enableWebUpdates: enable }, install({ webUpdates: on }));
      const labels = selects.flatMap((s) => s.labels);
      expect(labels.some((l) => /Turn off/.test(l))).toBe(false);
      expect(labels.includes("Turn on updates from the web app")).toBe(!on);
      // Off: once on opening the menu, once from the menu item.
      expect(enable.mock.calls).toHaveLength(on ? 0 : 2);
    }
  });
});

describe("OTA manifest", () => {
  it("lists hashed assets (not _headers), worker modules, and split migrations", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ota-"));
    for (const d of ["web/assets", "worker", "scheduler", "migrations"]) mkdirSync(path.join(dir, d), { recursive: true });
    writeFileSync(path.join(dir, "web/index.html"), "<html>");
    writeFileSync(path.join(dir, "web/assets/a.js"), "x");
    writeFileSync(path.join(dir, "web/_headers"), "/*\n  X: y\n");
    writeFileSync(path.join(dir, "worker/index.js"), "export default {}");
    writeFileSync(path.join(dir, "worker/README.md"), "hi");
    writeFileSync(path.join(dir, "scheduler/index.js"), "");
    writeFileSync(path.join(dir, "migrations/0002_b.sql"), "B;");
    writeFileSync(path.join(dir, "migrations/0001_a.sql"), "A1; A2;");
    const lookups: Record<string, string> = { "/index.html": "text/html", "/assets/a.js": "application/javascript" };
    const m = buildOtaManifest({
      payloadDir: dir,
      version: "1.2.3",
      settings: {
        compatibility_date: "2026-12-01",
        compatibility_flags: ["nodejs_compat"],
        assets: { not_found_handling: "single-page-application", run_worker_first: ["/api/*"] },
        scheduler: { crons: ["* * * * *"] },
        bindings: [{ type: "ai", name: "AI" }],
        durable_objects: [{ name: "MAILBOX_HUB", class_name: "MailboxHub" }],
        do_migrations: { new_tag: "v1", new_sqlite_classes: ["MailboxHub"] },
      },
      splitSql: (sql: string) => sql.split(";").map((s) => s.trim()).filter(Boolean),
      hashAsset: (bytes: Buffer, ext: string) => `${bytes.length}-${ext}`,
      lookupType: (f: string) => lookups[f] ?? false,
    });
    expect(m.otaSchema).toBe(1);
    expect(m.otaSchema).toBe(OTA_SCHEMA);
    expect(m.worker).toEqual({ main: "index.js", modules: ["index.js"] });
    expect(m.scheduler).toEqual({ main: "index.js", crons: ["* * * * *"] });
    expect(m.assets.files).toEqual({
      "/assets/a.js": { hash: "1-js", size: 1, contentType: "application/javascript" },
      "/index.html": { hash: "6-html", size: 6, contentType: "text/html; charset=utf-8" },
    });
    expect(m.assets.config).toEqual({ not_found_handling: "single-page-application", run_worker_first: ["/api/*"], _headers: "/*\n  X: y\n" });
    expect(m.migrations).toEqual([
      { name: "0001_a.sql", statements: ["A1", "A2"] },
      { name: "0002_b.sql", statements: ["B"] },
    ]);
    expect(m.bindings).toEqual([{ type: "ai", name: "AI" }]);
    expect(m.bindings.some((b: { name: string }) => b.name === "MAILBOX_HUB")).toBe(false);
    expect(m.durable_objects).toEqual([{ name: "MAILBOX_HUB", class_name: "MailboxHub" }]);
    expect(m.do_migrations).toEqual({ new_tag: "v1", new_sqlite_classes: ["MailboxHub"] });
    expect(assetContentType(() => false, "/x.bin")).toBe("application/null");
  });

  it("matches the Worker's update schema", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(path.resolve(import.meta.dirname, "../../worker/src/update/ota.ts"), "utf8");
    expect(src).toMatch(new RegExp(`export const OTA_SCHEMA = ${OTA_SCHEMA};`));
  });

  it("keeps the over-the-air bindings in step with the Worker and the CLI deploy", async () => {
    const { readFileSync } = await import("node:fs");
    const settings = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../src/deploy-settings.json"), "utf8"));
    expect(settings.bindings).toEqual([{ type: "ai", name: "AI" }]);
    expect(settings.durable_objects).toEqual([{ name: "MAILBOX_HUB", class_name: "MailboxHub" }]);
    expect(settings.do_migrations).toEqual({ new_tag: "v1", new_sqlite_classes: ["MailboxHub"] });
    // Read as text: importing Worker code here would pull Workers types into the CLI typecheck.
    const src = readFileSync(path.resolve(import.meta.dirname, "../../worker/src/update/ota.ts"), "utf8");
    const block = /export const WANTED_BINDINGS[^=]*=([\s\S]*?);/.exec(src)![1]!;
    const wanted = [...block.matchAll(/\{([^}]+)\}/g)].map((m) => {
      const entry: Record<string, string> = {};
      for (const kv of m[1]!.matchAll(/(\w+):\s*"(\w+)"/g)) entry[kv[1]!] = kv[2]!;
      return entry;
    });
    const expectedWanted = [
      ...settings.bindings,
      ...(settings.durable_objects ?? []).map((d: { name: string; class_name: string }) => ({
        type: "durable_object_namespace",
        name: d.name,
        class_name: d.class_name,
      })),
    ];
    expect(wanted).toEqual(expectedWanted);
    const { installConfig } = await import("../src/wrangler");
    const cfg = installConfig({ domain: "a.com", hostname: "mail.a.com", d1Id: "d", r2Bucket: "r", vars: {}, payloadDir: "/p" }) as {
      ai?: { binding: string };
      durable_objects?: { bindings: { name: string; class_name: string }[] };
      migrations?: { tag: string; new_sqlite_classes: string[] }[];
    };
    expect(cfg.ai).toEqual({ binding: "AI" });
    expect(cfg.durable_objects).toEqual({ bindings: settings.durable_objects });
    expect(cfg.migrations).toEqual([{ tag: settings.do_migrations.new_tag, new_sqlite_classes: settings.do_migrations.new_sqlite_classes }]);
  });
});
