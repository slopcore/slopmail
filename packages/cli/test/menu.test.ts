import { describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { CfError, type CfClient } from "../src/cf/client.js";
import { tokenTemplateUrl } from "../src/cf/preflight.js";
import type { Install } from "../src/cf/workers.js";
import { domainMenu, mainMenu, type MenuDeps } from "../src/flows/menu.js";
import type { Ui, UiSpinner } from "../src/ui.js";
import { CLI_VERSION } from "../src/version.js";

const CANCEL = Symbol("cancel");

interface FakeUiLog {
  notes: { title?: string; msg: string }[];
  prompts: string[];
  selectOptions: { msg: string; options: { value: unknown; label: string; hint?: string }[] }[];
}

function createFakeUi(answers: {
  password?: (string | symbol)[];
  select?: (unknown | symbol)[];
  text?: (string | symbol)[];
  confirm?: (boolean | symbol)[];
}): { ui: Ui; log: FakeUiLog } {
  const passwordQueue = [...(answers.password ?? [])];
  const selectQueue = [...(answers.select ?? [])];
  const textQueue = [...(answers.text ?? [])];
  const confirmQueue = [...(answers.confirm ?? [])];

  const log: FakeUiLog = {
    notes: [],
    prompts: [],
    selectOptions: [],
  };

  const ui: Ui = {
    note(msg: string, title?: string): void {
      log.notes.push({ title, msg });
    },
    async confirm(msg: string): Promise<boolean> {
      log.prompts.push(msg);
      if (confirmQueue.length === 0) {
        throw new Error(`Unexpected confirm prompt: ${msg}`);
      }
      return confirmQueue.shift() as boolean;
    },
    async text(msg: string): Promise<string> {
      log.prompts.push(msg);
      if (textQueue.length === 0) {
        throw new Error(`Unexpected text prompt: ${msg}`);
      }
      return textQueue.shift() as string;
    },
    async password(msg: string): Promise<string> {
      log.prompts.push(msg);
      if (passwordQueue.length === 0) {
        throw new Error(`Unexpected password prompt: ${msg}`);
      }
      return passwordQueue.shift() as string;
    },
    async select<T>(
      msg: string,
      options: { value: T; label: string; hint?: string }[],
    ): Promise<T> {
      log.prompts.push(msg);
      log.selectOptions.push({ msg, options });
      if (selectQueue.length === 0) {
        throw new Error(`Unexpected select prompt: ${msg}`);
      }
      return selectQueue.shift() as T;
    },
    spinner(): UiSpinner {
      return {
        start(): void {},
        stop(): void {},
      };
    },
    cancelled(v: unknown): boolean {
      return v === CANCEL;
    },
  };

  return { ui, log };
}

function jsonResponse(result: unknown, status = 200, errors?: { code: number; message: string }[]) {
  const body =
    status >= 200 && status < 300
      ? { success: true, result, result_info: { page: 1, total_pages: 1 } }
      : { success: false, result: null, errors: errors ?? [{ code: status, message: "error" }] };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface FakeCfConfig {
  accounts?: { id: string; name: string }[];
  accountsStatus?: number;
  zones?: { id: string; name: string }[];
  forbiddenPaths?: string[];
  r2NotEnabled?: boolean;
  scripts?: { id: string; bindings: Record<string, unknown>[] }[];
}

function createFakeFetch(cfg: FakeCfConfig) {
  const calls: { method: string; path: string }[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const apiPath = url.pathname.replace(/^\/client\/v4/, "");
    calls.push({ method, path: apiPath });

    if (cfg.r2NotEnabled && apiPath.endsWith("/r2/buckets")) {
      return jsonResponse(null, 403, [{ code: 10042, message: "Please enable R2 through the Cloudflare Dashboard." }]);
    }
    if (cfg.forbiddenPaths?.some((p) => apiPath.includes(p))) {
      return jsonResponse(null, 403, [{ code: 10000, message: "Authentication error" }]);
    }

    if (apiPath === "/accounts") {
      if (cfg.accountsStatus && cfg.accountsStatus !== 200) {
        return jsonResponse(null, cfg.accountsStatus, [
          { code: 10000, message: "Invalid access token" },
        ]);
      }
      return jsonResponse(cfg.accounts ?? [{ id: "acc-1", name: "Personal" }]);
    }

    if (apiPath === "/zones") {
      const nameFilter = url.searchParams.get("name");
      const zones = cfg.zones ?? [{ id: "zone-1", name: "example.com" }];
      const filtered = nameFilter
        ? zones.filter((z) => z.name.toLowerCase() === nameFilter.toLowerCase())
        : zones;
      return jsonResponse(filtered);
    }

    if (apiPath.endsWith("/workers/scripts")) {
      const scripts = (cfg.scripts ?? []).map((s) => ({ id: s.id }));
      return jsonResponse(scripts);
    }

    const settingsMatch = /^\/accounts\/[^/]+\/workers\/scripts\/([^/]+)\/settings$/.exec(apiPath);
    if (settingsMatch) {
      const scriptId = decodeURIComponent(settingsMatch[1]);
      const found = (cfg.scripts ?? []).find((s) => s.id === scriptId);
      if (!found) {
        return jsonResponse(null, 404, [{ code: 10007, message: "workers.api.error.script_not_found" }]);
      }
      return jsonResponse({ bindings: found.bindings });
    }

    // Default OK for preflight GET probes (d1, r2, domains, dns_records, email/routing, subscriptions, user)
    if (method === "GET") {
      return jsonResponse([]);
    }

    return jsonResponse({});
  };

  return { fetchImpl, calls };
}

function makeInstall(overrides: Partial<Install> & { domain: string }): Install {
  const slug = overrides.domain.replace(/[^a-z0-9-]+/g, "-");
  return {
    domain: overrides.domain,
    worker: overrides.worker ?? `slopmail-${slug}`,
    version: overrides.version ?? CLI_VERSION,
    hostname: overrides.hostname ?? `mail.${overrides.domain}`,
    d1Id: overrides.d1Id ?? `d1-${slug}`,
    r2Bucket: overrides.r2Bucket ?? `slopmail-${slug}`,
    hasResendKey: overrides.hasResendKey ?? false,
    hasAi: overrides.hasAi ?? false,
    webUpdates: overrides.webUpdates ?? false,
    dnsFixes: overrides.dnsFixes ?? false,
    vars: overrides.vars ?? {
      DOMAIN: overrides.domain,
      HOSTNAME: overrides.hostname ?? `mail.${overrides.domain}`,
      SLOPMAIL_VERSION: overrides.version ?? CLI_VERSION,
    },
  };
}

function makeFakeCf(installs: Install[]): CfClient {
  return {
    accountId: "acc-1",
    async request<T>(_method: string, path: string): Promise<T> {
      if (path.endsWith("/workers/scripts")) {
        return installs.map((i) => ({ id: i.worker })) as unknown as T;
      }
      const m = /\/workers\/scripts\/([^/]+)\/settings$/.exec(path);
      if (m) {
        const workerId = decodeURIComponent(m[1]);
        const found = installs.find((i) => i.worker === workerId);
        if (found) {
          return {
            bindings: [
              { type: "plain_text", name: "DOMAIN", text: found.domain },
              { type: "plain_text", name: "HOSTNAME", text: found.hostname },
              { type: "plain_text", name: "SLOPMAIL_VERSION", text: found.version },
              { type: "d1", name: "DB", database_id: found.d1Id },
              { type: "r2_bucket", name: "MAIL", bucket_name: found.r2Bucket },
            ],
          } as unknown as T;
        }
      }
      return [] as unknown as T;
    },
    async paginate<T>(): Promise<T[]> {
      return [];
    },
  };
}

function makeMenuDeps(installs: Install[], ui: Ui, overrides?: Partial<MenuDeps>): MenuDeps {
  return {
    cf: makeFakeCf(installs),
    ui,
    wrangler: {
      deployInstall: vi.fn(),
      applyMigrations: vi.fn(),
      deployScheduler: vi.fn(),
    },
    payloadDir: "/tmp/payload",
    now: () => 1_700_000_000_000,
    token: "secret-cf-token-12345",
    installDomain: vi.fn(),
    printEnrollLink: vi.fn(),
    upgradeInstall: vi.fn(),
    upgradeAll: vi.fn(),
    exportInstall: vi.fn(),
    removeInstall: vi.fn(),
    ...overrides,
  };
}

describe("CLI entry, auth prompt and menus", () => {
  it("--version prints the version and exits 0 without asking for a token", async () => {
    const { ui, log } = createFakeUi({});
    const fetchSpy = vi.fn();
    const out: string[] = [];

    const code = await main(["--version"], {
      env: {},
      ui,
      fetch: fetchSpy as unknown as typeof fetch,
      stdout: (line) => out.push(line),
    });

    expect(code).toBe(0);
    expect(out.join("\n").trim()).toBe(CLI_VERSION);
    expect(log.prompts).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("shows the banner once for an interactive run, but not for --version", async () => {
    const { ui } = createFakeUi({});
    const banner = vi.fn();
    const withBanner = { ...ui, banner };
    const { fetchImpl } = createFakeFetch({ accountsStatus: 401 });

    await main(["--version"], { env: {}, ui: withBanner, stdout: () => {} });
    expect(banner).not.toHaveBeenCalled();

    await main(["example.com"], { env: { CLOUDFLARE_API_TOKEN: "tok" }, ui: withBanner, fetch: fetchImpl });
    expect(banner).toHaveBeenCalledTimes(1);
  });

  it("--help prints usage and exits 0 without asking for a token", async () => {
    const { ui, log } = createFakeUi({});
    const fetchSpy = vi.fn();
    const out: string[] = [];

    const code = await main(["--help"], {
      env: {},
      ui,
      fetch: fetchSpy as unknown as typeof fetch,
      stdout: (line) => out.push(line),
    });

    expect(code).toBe(0);
    expect(out.join("\n")).toContain("slopmail");
    expect(log.prompts).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("missing permissions exits 1, prints 'Email Routing Rules', and makes no mutating calls", async () => {
    const { ui, log } = createFakeUi({});
    const { fetchImpl, calls } = createFakeFetch({
      zones: [{ id: "zone-example", name: "example.com" }],
      forbiddenPaths: ["/email/routing/rules"],
    });

    const code = await main(["example.com"], {
      env: { CLOUDFLARE_API_TOKEN: "tok-missing-email-rules" },
      ui,
      fetch: fetchImpl,
    });

    expect(code).toBe(1);
    const allNotes = log.notes.map((n) => `${n.title ?? ""}\n${n.msg}`).join("\n");
    expect(allNotes).toContain("Email Routing Rules");
    expect(allNotes).not.toContain("tok-missing-email-rules");

    const mutating = calls.filter((c) => c.method !== "GET");
    expect(mutating).toHaveLength(0);
  });

  it("invalid token prints a plain-language message without leaking the token and exits 1", async () => {
    const { ui, log } = createFakeUi({});
    const { fetchImpl } = createFakeFetch({
      accountsStatus: 401,
    });

    const secretToken = "cf-super-secret-bad-token-999";
    const code = await main(["example.com"], {
      env: { CLOUDFLARE_API_TOKEN: secretToken },
      ui,
      fetch: fetchImpl,
    });

    expect(code).toBe(1);
    const allNotes = log.notes.map((n) => `${n.title ?? ""}\n${n.msg}`).join("\n");
    expect(allNotes).toContain("Your Cloudflare API token was rejected");
    expect(allNotes).not.toContain(secretToken);
    expect(allNotes).not.toMatch(/^\s+at\s+/m);
  });

  it("malformed token returning 400 (code 6003) prints token-rejected message and exits 1", async () => {
    const { ui, log } = createFakeUi({});
    const fetchImpl: typeof fetch = async () =>
      jsonResponse(null, 400, [{ code: 6003, message: "Invalid request headers" }]);

    const code = await main(["example.com"], {
      env: { CLOUDFLARE_API_TOKEN: "invalid" },
      ui,
      fetch: fetchImpl,
    });

    expect(code).toBe(1);
    const allNotes = log.notes.map((n) => `${n.title ?? ""}\n${n.msg}`).join("\n");
    expect(allNotes).toContain("Your Cloudflare API token was rejected");
    expect(allNotes).not.toMatch(/^\s+at\s+/m);
  });

  it("bare invocation resolves a sample zone via /zones?per_page=1 for zone-scoped preflight", async () => {
    const { ui, log } = createFakeUi({});
    const { fetchImpl, calls } = createFakeFetch({
      zones: [{ id: "zone-sample", name: "sample.example" }],
      forbiddenPaths: ["/email/routing/rules"],
    });

    const code = await main([], {
      env: { CLOUDFLARE_API_TOKEN: "tok-no-email-rules" },
      ui,
      fetch: fetchImpl,
    });

    expect(code).toBe(1);
    const allNotes = log.notes.map((n) => `${n.title ?? ""}\n${n.msg}`).join("\n");
    expect(allNotes).toContain("Email Routing Rules");
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  it("explains that R2 must be enabled (not a token problem) and makes no changes", async () => {
    const { ui, log } = createFakeUi({});
    const links: string[] = [];
    ui.link = (url: string) => links.push(url);
    const { fetchImpl, calls } = createFakeFetch({ zones: [{ id: "zone-1", name: "example.com" }], scripts: [], r2NotEnabled: true });
    const code = await main(["example.com"], { env: { CLOUDFLARE_API_TOKEN: "tok" }, ui, fetch: fetchImpl });
    expect(code).toBe(1);
    const allNotes = log.notes.map((n) => `${n.title ?? ""}\n${n.msg}`).join("\n");
    expect(allNotes).toContain("R2 isn't enabled");
    expect(allNotes).not.toContain("missing required permissions");
    expect(links).toEqual(["https://dash.cloudflare.com/?to=/:account/r2/overview"]);
    expect(calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  });

  it("prints the token link on its own line (outside the boxed note) and offers to open it", async () => {
    const { ui, log } = createFakeUi({ password: ["tok"], select: ["quit"], confirm: [true] });
    const links: string[] = [];
    const opened: string[] = [];
    ui.link = (url: string) => links.push(url);
    ui.openUrl = async (url: string) => {
      opened.push(url);
      return true;
    };
    const { fetchImpl } = createFakeFetch({ zones: [{ id: "zone-1", name: "example.com" }], scripts: [] });
    await main([], { env: {}, ui, fetch: fetchImpl });
    expect(links).toEqual([tokenTemplateUrl()]);
    expect(opened).toEqual([tokenTemplateUrl()]);
    const allNotes = log.notes.map((n) => n.msg).join("\n");
    expect(allNotes).not.toContain(tokenTemplateUrl());
    expect(allNotes).toContain("Email Routing Rules");
  });

  it("formatLink wraps the URL in an OSC 8 hyperlink only when supported, and never inserts line breaks", async () => {
    const { formatLink } = await import("../src/ui.js");
    const url = tokenTemplateUrl();
    expect(formatLink(url, false)).toBe(url);
    const osc = formatLink(url, true);
    expect(osc).toBe(`\u001b]8;;${url}\u0007${url}\u001b]8;;\u0007`);
    expect(osc).not.toContain("\n");
  });

  it("prompts for token with template URL and permissions, and selects account when multiple exist", async () => {
    const secretToken = "cf-prompted-secret-token-xyz";
    const { ui, log } = createFakeUi({
      password: [secretToken],
      select: ["acc-2", "quit"],
    });
    const { fetchImpl } = createFakeFetch({
      accounts: [
        { id: "acc-1", name: "Personal" },
        { id: "acc-2", name: "Work" },
      ],
      zones: [{ id: "zone-1", name: "example.com" }],
      scripts: [],
    });

    const code = await main([], {
      env: {},
      ui,
      fetch: fetchImpl,
    });

    expect(code).toBe(0);
    const allNotes = log.notes.map((n) => `${n.title ?? ""}\n${n.msg}`).join("\n");
    expect(allNotes).toContain(tokenTemplateUrl());
    expect(allNotes).toContain("Email Routing Rules");
    expect(allNotes).not.toContain(secretToken);
    expect(log.selectOptions[0]?.options.map((o) => o.value)).toEqual(["acc-1", "acc-2"]);
  });

  it("dispatches to domainMenu when an install exists for the domain", async () => {
    const { ui, log } = createFakeUi({
      select: ["quit"],
    });
    const installSpy = vi.fn();
    const { fetchImpl } = createFakeFetch({
      zones: [{ id: "zone-example", name: "example.com" }],
      scripts: [
        {
          id: "slopmail-example-com",
          bindings: [
            { type: "plain_text", name: "DOMAIN", text: "example.com" },
            { type: "plain_text", name: "HOSTNAME", text: "mail.example.com" },
            { type: "plain_text", name: "SLOPMAIL_VERSION", text: CLI_VERSION },
            { type: "d1", name: "DB", database_id: "d1-example" },
            { type: "r2_bucket", name: "MAIL", bucket_name: "slopmail-example-com" },
          ],
        },
      ],
    });

    const code = await main(["example.com"], {
      env: { CLOUDFLARE_API_TOKEN: "tok-valid" },
      ui,
      fetch: fetchImpl,
      deps: { installDomain: installSpy },
    });

    expect(code).toBe(0);
    expect(installSpy).not.toHaveBeenCalled();
    expect(log.selectOptions).toHaveLength(1);
    const labels = log.selectOptions[0].options.map((o) => o.label);
    expect(labels).toContain("Print a passkey setup link");
    expect(labels).toContain("Export");
    expect(labels).toContain("Remove");
    expect(labels).toContain("Quit");
    expect(labels).not.toContain("Upgrade");
  });

  it("dispatches to installDomain when no install exists for the domain", async () => {
    const { ui } = createFakeUi({});
    const installSpy = vi.fn().mockResolvedValue({
      status: "installed",
      hostname: "mail.example.com",
      enrollUrl: "https://mail.example.com/enroll#abc",
    });
    const { fetchImpl } = createFakeFetch({
      zones: [{ id: "zone-example", name: "example.com" }],
      scripts: [],
    });

    const code = await main(["https://EXAMPLE.COM/"], {
      env: { CLOUDFLARE_API_TOKEN: "tok-valid" },
      ui,
      fetch: fetchImpl,
      deps: { installDomain: installSpy },
    });

    expect(code).toBe(0);
    expect(installSpy).toHaveBeenCalledTimes(1);
    expect(installSpy.mock.calls[0][1]).toBe("example.com");
  });

  it("bare menu lists 2 installs with 'update available' on the older one and 'Upgrade all' upgrades only out-of-date installs", async () => {
    const older = makeInstall({ domain: "old.example", version: "0.0.1" });
    const current = makeInstall({ domain: "new.example", version: CLI_VERSION });
    const upgradeAllSpy = vi.fn().mockResolvedValue(undefined);

    const { ui, log } = createFakeUi({
      select: ["upgrade-all", "quit"],
    });
    const deps = makeMenuDeps([older, current], ui, {
      upgradeAll: upgradeAllSpy,
    });

    await mainMenu(deps);

    const tableNote = log.notes[0]?.msg ?? "";
    expect(tableNote).toContain("old.example");
    expect(tableNote).toContain("0.0.1");
    expect(tableNote).toContain("update available");
    expect(tableNote).toContain("new.example");
    expect(tableNote).toContain(CLI_VERSION);

    const firstOptions = log.selectOptions[0].options.map((o) => o.label);
    expect(firstOptions).toContain("Upgrade all");

    expect(upgradeAllSpy).toHaveBeenCalledTimes(1);
    expect(upgradeAllSpy.mock.calls[0][1]).toEqual([older]);
  });

  it("bare menu shows 'newer than this CLI' and hides 'Upgrade all' when no installs are out of date", async () => {
    const newer = makeInstall({ domain: "future.example", version: "99.0.0" });
    const { ui, log } = createFakeUi({
      select: ["quit"],
    });
    const deps = makeMenuDeps([newer], ui);

    await mainMenu(deps);

    const tableNote = log.notes[0]?.msg ?? "";
    expect(tableNote).toContain("future.example");
    expect(tableNote).toContain("newer than this CLI");

    const options = log.selectOptions[0].options.map((o) => o.label);
    expect(options).not.toContain("Upgrade all");
  });

  it("domainMenu shows Upgrade only when out of date and invokes upgradeInstall", async () => {
    const older = makeInstall({ domain: "old.example", version: "0.0.1" });
    const upgradeInstallSpy = vi.fn().mockResolvedValue("upgraded");
    const { ui, log } = createFakeUi({
      select: ["upgrade", "quit"],
    });
    const deps = makeMenuDeps([older], ui, {
      upgradeInstall: upgradeInstallSpy,
    });

    await domainMenu(deps, older);

    const labels = log.selectOptions[0].options.map((o) => o.label);
    expect(labels).toContain("Upgrade");
    expect(upgradeInstallSpy).toHaveBeenCalledTimes(1);
    expect(upgradeInstallSpy).toHaveBeenCalledWith(deps, older);
    // The menu comes back after the upgrade, now up to date.
    expect(log.selectOptions).toHaveLength(2);
    expect(log.selectOptions[1].options.map((o) => o.label)).not.toContain("Upgrade");
  });

  it("domainMenu ends after the domain is removed, but not when removing is cancelled", async () => {
    const inst = makeInstall({ domain: "gone.example", version: CLI_VERSION });
    const removeInstall = vi.fn().mockResolvedValueOnce("cancelled").mockResolvedValueOnce("removed");
    const { ui, log } = createFakeUi({ select: ["remove", "remove"] });
    await domainMenu(makeMenuDeps([inst], ui, { removeInstall }), inst);
    expect(removeInstall).toHaveBeenCalledTimes(2);
    expect(log.selectOptions).toHaveLength(2);
  });

  it("a cancelled prompt exits 130 with 'Cancelled — nothing else was changed'", async () => {
    const { ui, log } = createFakeUi({
      password: [CANCEL],
    });
    const { fetchImpl } = createFakeFetch({});

    const code = await main([], {
      env: {},
      ui,
      fetch: fetchImpl,
    });

    expect(code).toBe(130);
    const allNotes = log.notes.map((n) => n.msg).join("\n");
    expect(allNotes).toContain("Cancelled — nothing else was changed");
  });

  it("preserves the actual CfError message for post-preflight 403 errors instead of masking as invalid token", async () => {
    const { ui, log } = createFakeUi({});
    const { fetchImpl } = createFakeFetch({
      zones: [{ id: "zone-example", name: "example.com" }],
    });

    const code = await main(["example.com"], {
      env: { CLOUDFLARE_API_TOKEN: "tok-valid-r2-disabled" },
      ui,
      fetch: fetchImpl,
      deps: {
        installDomain: vi.fn().mockRejectedValue(
          new CfError(
            "Cloudflare API error (403) on /accounts/acc-1/r2/buckets: Please enable R2 through the Cloudflare Dashboard",
            403,
            [10042],
            "/accounts/acc-1/r2/buckets",
          ),
        ),
      },
    });

    expect(code).toBe(1);
    const allNotes = log.notes.map((n) => `${n.title ?? ""}\n${n.msg}`).join("\n");
    expect(allNotes).toContain("Please enable R2 through the Cloudflare Dashboard");
    expect(allNotes).not.toContain("Your Cloudflare API token was rejected");
  });
});
