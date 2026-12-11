import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CfError, type CfClient, type CfRequestOptions } from "../src/cf/client.js";
import type { DnsRecord } from "../src/cf/zones.js";
import type { RoutingRule } from "../src/cf/email.js";
import type { ResendClient, ResendDomain } from "../src/resend.js";
import { CLI_VERSION } from "../src/version.js";
import type { Ui } from "../src/ui.js";
import { installDomain, type Deps } from "../src/flows/install.js";
import { CancelledError } from "../src/flows/shared.js";

const CANCEL = Symbol("cancel");

const ACCOUNT_ID = "acc_test_123";
const ZONE_ID = "zone_example_com";
const CF_TOKEN = "cf_secret_token_SUPER_SENSITIVE_98765";
const RESEND_SETUP_KEY = "re_setup_key_SUPER_SENSITIVE_12345";
const RESEND_SENDING_KEY = "re_sending_key_SUPER_SENSITIVE_67890";
const UPDATE_TOKEN_VALUE = "cf_update_token_SUPER_SENSITIVE_24680";

interface FakeScriptState {
  id: string;
  vars: Record<string, string>;
  d1Id: string;
  r2Bucket: string;
  secrets: Set<string>;
}

interface FakeCfState {
  zones: { id: string; name: string }[];
  user2fa: boolean | "forbidden";
  subscriptions: "paid" | "free" | "forbidden";
  dns: DnsRecord[];
  routingEnabled: boolean;
  rules: RoutingRule[];
  catchAll: RoutingRule;
  scripts: Map<string, FakeScriptState>;
  workerDomains: { id: string; hostname: string; service: string; zone_id: string }[];
  d1Databases: Map<string, { uuid: string; name: string }>;
  r2Buckets: Set<string>;
  d1Queries: { dbId: string; sql: string; params?: (string | number | null)[] }[];
  mutations: { method: string; path: string; body?: unknown }[];
  apiTokens: { id: string; name: string; body: unknown }[];
  canCreateTokens: boolean;
}

function createFakeCf(overrides: Partial<FakeCfState> = {}) {
  const state: FakeCfState = {
    zones: [{ id: ZONE_ID, name: "example.com" }],
    user2fa: true,
    subscriptions: "free",
    dns: [],
    routingEnabled: false,
    rules: [],
    catchAll: {
      id: "catch_all",
      enabled: false,
      matchers: [{ type: "all" }],
      actions: [{ type: "drop" }],
    },
    scripts: new Map(),
    apiTokens: [],
    canCreateTokens: true,
    workerDomains: [],
    d1Databases: new Map(),
    r2Buckets: new Set(),
    d1Queries: [],
    mutations: [],
    ...overrides,
  };

  let nextId = 1;

  function recordMutation(method: string, path: string, body?: unknown) {
    if (method !== "GET") {
      state.mutations.push({ method, path, body });
    }
  }

  const cf: CfClient = {
    accountId: ACCOUNT_ID,
    async request<T>(method: string, path: string, opts?: CfRequestOptions): Promise<T> {
      const m = method.toUpperCase();
      recordMutation(m, path, opts?.body);

      // GET /zones
      if (m === "GET" && path === "/zones") {
        const name = opts?.query?.name ? String(opts.query.name).toLowerCase() : undefined;
        const filtered = name
          ? state.zones.filter((z) => z.name.toLowerCase() === name)
          : state.zones;
        return filtered as unknown as T;
      }

      // GET /user
      if (m === "GET" && path === "/user") {
        if (state.user2fa === "forbidden") {
          throw new CfError("Forbidden", 403, [10000], "/user");
        }
        return { two_factor_authentication_enabled: state.user2fa } as unknown as T;
      }

      // GET /accounts/:acc/subscriptions
      if (m === "GET" && path === `/accounts/${ACCOUNT_ID}/subscriptions`) {
        if (state.subscriptions === "forbidden") {
          throw new CfError("Forbidden", 403, [10000], path);
        }
        if (state.subscriptions === "paid") {
          return [
            {
              id: "sub_1",
              state: "Paid",
              rate_plan: { id: "workers_paid", public_name: "Workers Paid" },
            },
          ] as unknown as T;
        }
        return [] as unknown as T;
      }

      // Workers scripts list
      if (m === "GET" && path === `/accounts/${ACCOUNT_ID}/workers/scripts`) {
        return Array.from(state.scripts.keys()).map((id) => ({ id })) as unknown as T;
      }

      // Worker script settings
      const settingsMatch = /^\/accounts\/[^/]+\/workers\/scripts\/([^/]+)\/settings$/.exec(path);
      if (m === "GET" && settingsMatch) {
        const scriptId = decodeURIComponent(settingsMatch[1]);
        const script = state.scripts.get(scriptId);
        if (!script) {
          throw new CfError("Script not found", 404, [10007], path);
        }
        const bindings: Record<string, unknown>[] = [];
        for (const [name, text] of Object.entries(script.vars)) {
          bindings.push({ type: "plain_text", name, text });
        }
        if (script.d1Id) {
          bindings.push({ type: "d1", name: "DB", database_id: script.d1Id });
        }
        if (script.r2Bucket) {
          bindings.push({ type: "r2_bucket", name: "MAIL", bucket_name: script.r2Bucket });
        }
        for (const sec of script.secrets) {
          bindings.push({ type: "secret_text", name: sec });
        }
        return { bindings } as unknown as T;
      }

      // Workers domains
      if (path === `/accounts/${ACCOUNT_ID}/workers/domains`) {
        if (m === "GET") {
          let list = state.workerDomains;
          if (opts?.query?.hostname) {
            const h = String(opts.query.hostname).toLowerCase();
            list = list.filter((d) => d.hostname.toLowerCase() === h);
          }
          if (opts?.query?.service) {
            const s = String(opts.query.service);
            list = list.filter((d) => d.service === s);
          }
          return list as unknown as T;
        }
        if (m === "PUT") {
          const body = opts?.body as { hostname: string; service: string; zone_id: string };
          const rec = {
            id: `wd_${nextId++}`,
            hostname: body.hostname,
            service: body.service,
            zone_id: body.zone_id,
          };
          state.workerDomains.push(rec);
          return rec as unknown as T;
        }
      }

      // D1 create
      if (m === "POST" && path === `/accounts/${ACCOUNT_ID}/d1/database`) {
        const body = opts?.body as { name: string };
        const rec = { uuid: `d1_${nextId++}`, name: body.name };
        state.d1Databases.set(body.name, rec);
        return rec as unknown as T;
      }

      // D1 query
      const d1QueryMatch = /^\/accounts\/[^/]+\/d1\/database\/([^/]+)\/query$/.exec(path);
      if (m === "POST" && d1QueryMatch) {
        const dbId = decodeURIComponent(d1QueryMatch[1]);
        const body = opts?.body as { sql: string; params?: (string | number | null)[] };
        state.d1Queries.push({ dbId, sql: body.sql, params: body.params });
        return [{ results: [], success: true }] as unknown as T;
      }

      // R2 get bucket
      const r2GetMatch = /^\/accounts\/[^/]+\/r2\/buckets\/([^/]+)$/.exec(path);
      if (m === "GET" && r2GetMatch) {
        const bucket = decodeURIComponent(r2GetMatch[1]);
        if (!state.r2Buckets.has(bucket)) {
          throw new CfError("Bucket not found", 404, [10006], path);
        }
        return { name: bucket } as unknown as T;
      }

      // R2 create bucket
      if (m === "POST" && path === `/accounts/${ACCOUNT_ID}/r2/buckets`) {
        const body = opts?.body as { name: string };
        state.r2Buckets.add(body.name);
        return { name: body.name } as unknown as T;
      }

      // DNS create
      const dnsCreateMatch = /^\/zones\/([^/]+)\/dns_records$/.exec(path);
      if (m === "POST" && dnsCreateMatch) {
        const body = opts?.body as Omit<DnsRecord, "id" | "ttl"> & { ttl?: number };
        const rec: DnsRecord = {
          id: `dns_${nextId++}`,
          type: body.type,
          name: body.name,
          content: body.content,
          priority: body.priority,
          ttl: body.ttl ?? 1,
          proxied: body.proxied,
          comment: body.comment,
        };
        state.dns.push(rec);
        return rec as unknown as T;
      }

      // DNS delete
      const dnsDeleteMatch = /^\/zones\/([^/]+)\/dns_records\/([^/]+)$/.exec(path);
      if (m === "DELETE" && dnsDeleteMatch) {
        const id = decodeURIComponent(dnsDeleteMatch[2]);
        state.dns = state.dns.filter((r) => r.id !== id);
        return {} as unknown as T;
      }

      // Email routing status
      const routingMatch = /^\/zones\/([^/]+)\/email\/routing$/.exec(path);
      if (m === "GET" && routingMatch) {
        return {
          enabled: state.routingEnabled,
          status: state.routingEnabled ? "ready" : "unconfigured",
        } as unknown as T;
      }

      // Enable email routing
      const enableRoutingMatch = /^\/zones\/([^/]+)\/email\/routing\/dns$/.exec(path);
      if (m === "POST" && enableRoutingMatch) {
        state.routingEnabled = true;
        return {} as unknown as T;
      }

      // Catch-all GET/PUT
      const catchAllMatch = /^\/zones\/([^/]+)\/email\/routing\/rules\/catch_all$/.exec(path);
      if (catchAllMatch) {
        if (m === "GET") {
          return state.catchAll as unknown as T;
        }
        if (m === "PUT") {
          const body = opts?.body as Partial<RoutingRule>;
          state.catchAll = {
            ...state.catchAll,
            ...body,
          };
          return state.catchAll as unknown as T;
        }
      }

      // Delete specific routing rule
      const delRuleMatch = /^\/zones\/([^/]+)\/email\/routing\/rules\/([^/]+)$/.exec(path);
      if (m === "DELETE" && delRuleMatch) {
        const ruleId = decodeURIComponent(delRuleMatch[2]);
        state.rules = state.rules.filter((r) => r.id !== ruleId);
        return {} as unknown as T;
      }

      // Account-owned API tokens (the install's update token)
      if (path === `/accounts/${ACCOUNT_ID}/tokens/permission_groups` && m === "GET") {
        if (!state.canCreateTokens) throw new CfError("Unauthorized", 403, [9109], path);
        return [{ id: "pg_workers_scripts_write", name: "Workers Scripts Write" }] as unknown as T;
      }
      if (path === `/accounts/${ACCOUNT_ID}/tokens` && m === "POST") {
        const body = opts?.body as { name: string };
        state.apiTokens.push({ id: `tok_${nextId++}`, name: body.name, body });
        return { id: state.apiTokens.at(-1)!.id, value: UPDATE_TOKEN_VALUE } as unknown as T;
      }
      const tokenDelMatch = /^\/accounts\/[^/]+\/tokens\/([^/]+)$/.exec(path);
      if (m === "DELETE" && tokenDelMatch) {
        state.apiTokens = state.apiTokens.filter((t) => t.id !== decodeURIComponent(tokenDelMatch[1]));
        return {} as unknown as T;
      }

      // Worker secrets
      const secretPutMatch = /^\/accounts\/[^/]+\/workers\/scripts\/([^/]+)\/secrets$/.exec(path);
      if (m === "PUT" && secretPutMatch) {
        const script = state.scripts.get(decodeURIComponent(secretPutMatch[1]));
        if (!script) throw new CfError("Script not found", 404, [10007], path);
        script.secrets.add((opts?.body as { name: string }).name);
        return {} as unknown as T;
      }

      throw new Error(`Unhandled fake CF request: ${m} ${path}`);
    },

    async paginate<T>(path: string, query?: Record<string, string | number>): Promise<T[]> {
      // DNS list
      const dnsMatch = /^\/zones\/([^/]+)\/dns_records$/.exec(path);
      if (dnsMatch) {
        let records = [...state.dns];
        if (query?.type) {
          const t = String(query.type).toUpperCase();
          records = records.filter((r) => r.type.toUpperCase() === t);
        }
        if (query?.name) {
          const n = String(query.name).toLowerCase();
          records = records.filter((r) => r.name.toLowerCase() === n);
        }
        return records as unknown as T[];
      }

      // Email routing rules list
      const rulesMatch = /^\/zones\/([^/]+)\/email\/routing\/rules$/.exec(path);
      if (rulesMatch) {
        return [...state.rules, state.catchAll] as unknown as T[];
      }

      // D1 list
      if (path === `/accounts/${ACCOUNT_ID}/d1/database`) {
        let dbs = Array.from(state.d1Databases.values());
        if (query?.name) {
          dbs = dbs.filter((d) => d.name === String(query.name));
        }
        return dbs as unknown as T[];
      }

      if (path === `/accounts/${ACCOUNT_ID}/tokens`) {
        if (!state.canCreateTokens) throw new CfError("Unauthorized", 403, [9109], path);
        return state.apiTokens.map(({ id, name }) => ({ id, name })) as unknown as T[];
      }

      throw new Error(`Unhandled fake CF paginate: ${path}`);
    },
  };

  return { cf, state };
}

interface ScriptedUiAnswers {
  confirms?: (boolean | symbol)[];
  texts?: (string | symbol)[];
  passwords?: (string | symbol)[];
  selects?: unknown[];
}

function createFakeUi(answers: ScriptedUiAnswers = {}) {
  const confirms = [...(answers.confirms ?? [])];
  const texts = [...(answers.texts ?? [])];
  const passwords = [...(answers.passwords ?? [])];
  const selects = [...(answers.selects ?? [])];

  const notes: { title?: string; msg: string }[] = [];
  const confirmPrompts: { msg: string; dflt?: boolean }[] = [];
  const textPrompts: string[] = [];

  const ui: Ui = {
    note(msg, title) {
      notes.push({ title, msg });
    },
    async confirm(msg, dflt) {
      confirmPrompts.push({ msg, dflt });
      if (confirms.length > 0) {
        return confirms.shift() as boolean;
      }
      return dflt ?? false;
    },
    async text(msg, opts) {
      textPrompts.push(msg);
      while (texts.length > 0) {
        const val = texts.shift()!;
        if (val === CANCEL) return val as unknown as string;
        const err = opts?.validate?.(val as string);
        if (!err) return val as string;
      }
      return opts?.initial ?? "";
    },
    async password() {
      if (passwords.length > 0) {
        return passwords.shift() as string;
      }
      return "";
    },
    async select<T>(_msg: string, options: { value: T; label: string; hint?: string }[]) {
      if (selects.length > 0) {
        return selects.shift() as T;
      }
      return options[0].value;
    },
    spinner() {
      return {
        start() {},
        stop() {},
      };
    },
    cancelled(v: unknown) {
      return v === CANCEL;
    },
  };

  return { ui, notes, confirmPrompts, textPrompts };
}

interface WranglerCallLog {
  migrations: object[];
  deploys: { cfg: Record<string, unknown>; secrets?: Record<string, string> }[];
  schedulers: Record<string, unknown>[];
}

function createFakeWrangler(
  state: FakeCfState,
  opts: { failFirstDeploy?: boolean; failDeployWithMessage?: string } = {},
) {
  const log: WranglerCallLog = {
    migrations: [],
    deploys: [],
    schedulers: [],
  };
  let deployCount = 0;

  const wrangler: Deps["wrangler"] = {
    async applyMigrations(_ctx, cfg) {
      log.migrations.push(cfg);
    },
    async deployInstall(_ctx, cfg, secrets) {
      deployCount += 1;
      const cfgObj = cfg as unknown as Record<string, unknown>;
      log.deploys.push({ cfg: cfgObj, secrets: secrets ? { ...secrets } : undefined });

      if (opts.failFirstDeploy && deployCount === 1) {
        // Simulate a partial deploy: worker exists in CF without SLOPMAIL_VERSION
        const name = String(cfgObj.name);
        const vars = { ...(cfgObj.vars as Record<string, string>) };
        delete vars.SLOPMAIL_VERSION;
        const d1s = cfgObj.d1_databases as { database_id: string }[];
        const r2s = cfgObj.r2_buckets as { bucket_name: string }[];
        state.scripts.set(name, {
          id: name,
          vars,
          d1Id: d1s[0].database_id,
          r2Bucket: r2s[0].bucket_name,
          secrets: new Set(Object.keys(secrets ?? {})),
        });
        throw new Error(opts.failDeployWithMessage ?? "Simulated deploy failure");
      }

      const name = String(cfgObj.name);
      const vars = { ...(cfgObj.vars as Record<string, string>) };
      const d1s = cfgObj.d1_databases as { database_id: string }[];
      const r2s = cfgObj.r2_buckets as { bucket_name: string }[];
      const prev = state.scripts.get(name);
      const nextSecrets = new Set(prev?.secrets ?? []);
      for (const k of Object.keys(secrets ?? {})) {
        nextSecrets.add(k);
      }
      state.scripts.set(name, {
        id: name,
        vars,
        d1Id: d1s[0].database_id,
        r2Bucket: r2s[0].bucket_name,
        secrets: nextSecrets,
      });
    },
    async deployScheduler(_ctx, cfg) {
      log.schedulers.push(cfg as unknown as Record<string, unknown>);
    },
  };

  return { wrangler, log };
}

function makeDeps(
  cf: CfClient,
  ui: Ui,
  wrangler: Deps["wrangler"],
  extra: Partial<Deps> = {},
): Deps {
  return {
    cf,
    ui,
    wrangler,
    payloadDir: "/tmp/slopmail-payload",
    now: () => 1_700_000_000_000,
    token: CF_TOKEN,
    sleep: async () => {},
    ...extra,
  };
}

const fwdRule: RoutingRule = {
  id: "rule_1",
  name: "Forward hello",
  enabled: true,
  matchers: [{ type: "literal", field: "to", value: "hello@example.com" }],
  actions: [{ type: "forward", value: ["someone@gmail.com"] }],
};

describe("installDomain", () => {
  it("completes happy path on an empty zone", async () => {
    const { cf, state } = createFakeCf();
    // Only confirm is Resend -> false (skip)
    const { ui, notes } = createFakeUi({ confirms: [false] });
    const { wrangler, log } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");

    expect(res.status).toBe("installed");
    if (res.status !== "installed") throw new Error("expected installed");

    expect(res.hostname).toBe("mail.example.com");
    expect(state.d1Databases.has("slopmail-example-com")).toBe(true);
    expect(state.r2Buckets.has("slopmail-example-com")).toBe(true);

    expect(log.migrations).toHaveLength(1);
    expect(log.deploys).toHaveLength(2);
    const initialVars = log.deploys[0].cfg.vars as Record<string, string>;
    expect(initialVars.SLOPMAIL_VERSION).toBeUndefined();
    const deployedVars = log.deploys[1].cfg.vars as Record<string, string>;
    expect(deployedVars.SLOPMAIL_VERSION).toBe(CLI_VERSION);
    expect(deployedVars.HOSTNAME).toBe("mail.example.com");
    expect(deployedVars.DOMAIN).toBe("example.com");
    expect(deployedVars.INDEX_MAX_BYTES).toBe("262144");
    expect(deployedVars.VAPID_PUBLIC_KEY).toBeTruthy();

    // Catch-all goes to the worker
    expect(state.routingEnabled).toBe(true);
    expect(state.catchAll.enabled).toBe(true);
    expect(state.catchAll.actions).toEqual([{ type: "worker", value: ["slopmail-example-com"] }]);

    // Scheduler deployed with 1 service
    expect(log.schedulers).toHaveLength(1);
    const services = log.schedulers[0].services as { service: string }[];
    expect(services).toHaveLength(1);
    expect(services[0].service).toBe("slopmail-example-com");

    // Enroll URL and D1 insert
    expect(res.enrollUrl).toMatch(/^https:\/\/mail\.example\.com\/enroll#[A-Za-z0-9_-]{43}$/);
    expect(notes.map((n) => n.msg).join("\n")).toContain("Spam checking is on");
    expect(notes.map((n) => n.msg).join("\n")).toContain("Settings → Spam");
    const token = res.enrollUrl.split("#")[1];
    const expectedHash = createHash("sha256").update(token).digest("hex");
    const insert = state.d1Queries.find((q) => q.sql.includes("INSERT INTO enroll_tokens"));
    expect(insert).toBeDefined();
    expect(insert?.params?.[0]).toBe(expectedHash);

    // Updates from the web app are on without asking: a Workers-Scripts-only token for this account.
    expect(state.apiTokens).toHaveLength(1);
    expect(state.apiTokens[0].body).toEqual({
      name: "slopmail-updates example.com",
      policies: [
        {
          effect: "allow",
          resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: "*" },
          permission_groups: [{ id: "pg_workers_scripts_write" }],
        },
      ],
    });
    expect([...state.scripts.get("slopmail-example-com")!.secrets]).toEqual(expect.arrayContaining(["CF_ACCOUNT_ID", "CF_UPDATE_TOKEN"]));
    expect(notes.map((n) => n.msg).join("\n")).not.toContain(UPDATE_TOKEN_VALUE);
    expect(notes.map((n) => n.title)).toContain("Updates from the web app are on");
  });

  it("asks for an update token when its own can't create one, and still finishes when none is given", async () => {
    const { cf, state } = createFakeCf({ canCreateTokens: false });
    const { ui, notes } = createFakeUi({ confirms: [false] });
    const { wrangler } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");

    expect(res.status).toBe("installed");
    expect(state.scripts.get("slopmail-example-com")!.secrets.has("CF_UPDATE_TOKEN")).toBe(false);
    expect(notes.map((n) => n.title)).toContain("Updates from the web app");
  });

  it("aborts with zero mutations when the user quits with third-party MX present", async () => {
    const { cf, state } = createFakeCf({
      dns: [
        {
          id: "mx_1",
          type: "MX",
          name: "example.com",
          content: "aspmx.l.google.com",
          priority: 10,
          ttl: 3600,
        },
      ],
    });
    const { ui, notes, confirmPrompts } = createFakeUi({ selects: ["quit"] });
    const { wrangler, log } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");

    expect(res.status).toBe("aborted");
    if (res.status === "aborted") {
      expect(res.reason).toBe("Nothing changed");
    }
    const existing = notes.find((n) => n.title === "Existing mail setup on example.com");
    expect(existing?.msg).toContain("aspmx.l.google.com (priority 10)");
    expect(existing?.msg).toContain("slopmail will replace all of this.");
    expect(notes.some((n) => n.msg === "Nothing changed.")).toBe(true);
    expect(confirmPrompts).toHaveLength(0);
    expect(state.mutations).toHaveLength(0);
    expect(log.deploys).toHaveLength(0);
    expect(log.migrations).toHaveLength(0);
    expect(log.schedulers).toHaveLength(0);
  });

  it("offers quit first (the default) and treats cancel as quit", async () => {
    const { cf, state } = createFakeCf({
      routingEnabled: true,
      rules: [fwdRule],
    });
    const { ui } = createFakeUi({ selects: [CANCEL] });
    const { wrangler } = createFakeWrangler(state);
    let options: { value: unknown; label: string }[] = [];
    const origSelect = ui.select.bind(ui);
    ui.select = (async (msg: string, opts: { value: unknown; label: string }[]) => {
      options = opts;
      return origSelect(msg, opts as never);
    }) as Ui["select"];

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
    expect(options.map((o) => o.value)).toEqual(["quit", "replace"]);
    expect(options[0].label).toContain("Quit");
    expect(options[1].label).toBe("Replace with slopmail");
    expect(res.status).toBe("aborted");
    expect(state.mutations).toHaveLength(0);
  });

  it("replaces third-party MX and SPF before enabling routing and snapshots both", async () => {
    const { cf, state } = createFakeCf({
      dns: [
        { id: "mx_1", type: "MX", name: "example.com", content: "mx1.fastmail.com", priority: 10, ttl: 3600 },
        { id: "mx_2", type: "MX", name: "example.com", content: "mx2.fastmail.com", priority: 20, ttl: 3600 },
        {
          id: "txt_spf",
          type: "TXT",
          name: "example.com",
          content: "v=spf1 include:spf.messagingengine.com ~all",
          ttl: 3600,
        },
        { id: "txt_other", type: "TXT", name: "example.com", content: "google-site-verification=abc", ttl: 3600 },
        { id: "mx_send", type: "MX", name: "send.example.com", content: "feedback-smtp.eu-west-1.amazonses.com", priority: 10, ttl: 3600 },
      ],
    });
    const { ui, notes } = createFakeUi({ selects: ["replace"], confirms: [false] });
    const { wrangler, log } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");

    expect(res.status).toBe("installed");
    const note = notes.find((n) => n.title === "Existing mail setup on example.com");
    expect(note?.msg).toContain("mx1.fastmail.com (priority 10)");
    expect(note?.msg).toContain("SPF record: v=spf1 include:spf.messagingengine.com ~all");

    const deployedVars = log.deploys[0].cfg.vars as Record<string, string>;
    expect(JSON.parse(deployedVars.MX_SNAPSHOT)).toEqual([
      { content: "mx1.fastmail.com", priority: 10 },
      { content: "mx2.fastmail.com", priority: 20 },
    ]);
    expect(JSON.parse(deployedVars.SPF_SNAPSHOT)).toEqual(["v=spf1 include:spf.messagingengine.com ~all"]);

    const paths = state.mutations.map((m) => `${m.method} ${m.path}`);
    const idx = (p: string) => paths.indexOf(p);
    const enableIdx = idx(`POST /zones/${ZONE_ID}/email/routing/dns`);
    for (const id of ["mx_1", "mx_2", "txt_spf"]) {
      const i = idx(`DELETE /zones/${ZONE_ID}/dns_records/${id}`);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(enableIdx);
    }
    expect(idx(`DELETE /zones/${ZONE_ID}/dns_records/txt_other`)).toBe(-1);
    expect(idx(`DELETE /zones/${ZONE_ID}/dns_records/mx_send`)).toBe(-1);
    expect(state.dns.map((r) => r.id)).toEqual(
      expect.arrayContaining(["txt_other", "mx_send"]),
    );
  });

  it("does not treat a Cloudflare-managed SPF record as conflicting", async () => {
    const { cf, state } = createFakeCf({
      routingEnabled: true,
      dns: [
        {
          id: "txt_spf",
          type: "TXT",
          name: "example.com",
          content: "v=spf1 include:_spf.mx.cloudflare.net ~all",
          ttl: 3600,
        },
      ],
    });
    const { ui, notes } = createFakeUi({ confirms: [false] });
    const { wrangler, log } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
    expect(res.status).toBe("installed");
    expect(notes.some((n) => n.title === "Existing mail setup on example.com")).toBe(false);
    expect((log.deploys[0].cfg.vars as Record<string, string>).SPF_SNAPSHOT).toBe("[]");
  });

  it("treats only send.<domain> records as nothing existing", async () => {
    const { cf, state } = createFakeCf({
      dns: [
        { id: "mx_send", type: "MX", name: "send.example.com", content: "feedback-smtp.eu-west-1.amazonses.com", priority: 10, ttl: 3600 },
        { id: "txt_send", type: "TXT", name: "send.example.com", content: "v=spf1 include:amazonses.com ~all", ttl: 3600 },
      ],
    });
    const selectSpy = vi.fn();
    const { ui, notes } = createFakeUi({ confirms: [false] });
    const origSelect = ui.select.bind(ui);
    ui.select = (async (...a: Parameters<Ui["select"]>) => {
      selectSpy();
      return origSelect(...a);
    }) as Ui["select"];
    const { wrangler, log } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
    expect(res.status).toBe("installed");
    expect(selectSpy).not.toHaveBeenCalled();
    expect(notes.some((n) => n.title?.startsWith("Existing mail setup"))).toBe(false);
    expect(
      state.mutations.some((m) => m.method === "DELETE" && m.path.includes("/dns_records/")),
    ).toBe(false);
    const vars = log.deploys[0].cfg.vars as Record<string, string>;
    expect(vars.MX_SNAPSHOT).toBe("[]");
    expect(vars.SPF_SNAPSHOT).toBe("[]");
  });

  it("quits with zero mutations when the catch-all forwards to an address", async () => {
    const { cf, state } = createFakeCf({
      routingEnabled: true,
      catchAll: {
        id: "catch_all",
        enabled: true,
        matchers: [{ type: "all" }],
        actions: [{ type: "forward", value: ["owner@gmail.com"] }],
      },
    });
    const { ui, notes } = createFakeUi({ selects: ["quit"] });
    const { wrangler, log } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");

    expect(res.status).toBe("aborted");
    expect(notes.find((n) => n.title === "Existing mail setup on example.com")?.msg).toContain(
      "Catch-all: forwards to owner@gmail.com",
    );
    expect(state.mutations).toHaveLength(0);
    expect(log.deploys).toHaveLength(0);
  });

  it("replaces a forwarding catch-all with the worker", async () => {
    const { cf, state } = createFakeCf({
      routingEnabled: true,
      catchAll: {
        id: "catch_all",
        enabled: true,
        matchers: [{ type: "all" }],
        actions: [{ type: "forward", value: ["owner@gmail.com"] }],
      },
    });
    const { ui } = createFakeUi({ selects: ["replace"], confirms: [false] });
    const { wrangler } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
    expect(res.status).toBe("installed");
    expect(state.catchAll.actions).toEqual([{ type: "worker", value: ["slopmail-example-com"] }]);
  });

  it("lists a specific rule, quits with zero mutations, or replaces it (real-world state)", async () => {
    const mxCf = {
      dns: [
        { id: "mx_cf", type: "MX", name: "example.com", content: "route1.mx.cloudflare.net", priority: 10, ttl: 1 },
      ],
    };

    // Quit
    {
      const { cf, state } = createFakeCf({ routingEnabled: true, rules: [fwdRule], ...mxCf });
      const { ui, notes, confirmPrompts } = createFakeUi({ selects: ["quit"] });
      const { wrangler } = createFakeWrangler(state);

      const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
      expect(res.status).toBe("aborted");
      const note = notes.find((n) => n.title === "Existing mail setup on example.com");
      expect(note?.msg).toContain("Forwarding rule: hello@example.com \u2192 someone@gmail.com");
      expect(confirmPrompts).toHaveLength(0);
      expect(state.mutations).toHaveLength(0);
      expect(state.rules).toHaveLength(1);
    }

    // Replace
    {
      const { cf, state } = createFakeCf({ routingEnabled: true, rules: [fwdRule], ...mxCf });
      const { ui, confirmPrompts } = createFakeUi({ selects: ["replace"], confirms: [false] });
      const { wrangler } = createFakeWrangler(state);

      const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
      expect(res.status).toBe("installed");
      expect(confirmPrompts.some((c) => c.msg.includes("Delete these specific routing rules"))).toBe(false);
      expect(state.rules).toHaveLength(0);
      expect(
        state.mutations.filter((m) => m.method === "DELETE" && m.path.endsWith("/rules/rule_1")),
      ).toHaveLength(1);
      expect(state.catchAll.actions).toEqual([{ type: "worker", value: ["slopmail-example-com"] }]);
      // Routing already enabled with Cloudflare MX: no enable call.
      expect(
        state.mutations.some((m) => m.method === "POST" && m.path.endsWith("/email/routing/dns")),
      ).toBe(false);
    }
  });

  it("merges the earlier snapshot with records still present on a re-run", async () => {
    const { cf, state } = createFakeCf({
      dns: [
        { id: "mx_2", type: "MX", name: "example.com", content: "mx2.fastmail.com", priority: 20, ttl: 3600 },
        { id: "spf_b", type: "TXT", name: "example.com", content: "v=spf1 include:b.com ~all", ttl: 3600 },
      ],
    });
    state.scripts.set("slopmail-example-com", {
      id: "slopmail-example-com",
      vars: {
        DOMAIN: "example.com",
        HOSTNAME: "mail.example.com",
        MX_SNAPSHOT: JSON.stringify([
          { content: "mx1.fastmail.com", priority: 10 },
          { content: "mx2.fastmail.com", priority: 20 },
        ]),
        SPF_SNAPSHOT: JSON.stringify(["v=spf1 include:a.com ~all"]),
      },
      d1Id: "d1_x",
      r2Bucket: "slopmail-example-com",
      secrets: new Set(["SESSION_SECRET", "VAPID_PRIVATE_KEY"]),
    });
    state.d1Databases.set("slopmail-example-com", { uuid: "d1_x", name: "slopmail-example-com" });
    state.r2Buckets.add("slopmail-example-com");
    const { ui } = createFakeUi({ selects: ["replace"], confirms: [false] });
    const { wrangler, log } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
    expect(res.status).toBe("installed");
    const vars = log.deploys[0].cfg.vars as Record<string, string>;
    expect(JSON.parse(vars.MX_SNAPSHOT)).toEqual([
      { content: "mx1.fastmail.com", priority: 10 },
      { content: "mx2.fastmail.com", priority: 20 },
    ]);
    expect(JSON.parse(vars.SPF_SNAPSHOT)).toEqual([
      "v=spf1 include:a.com ~all",
      "v=spf1 include:b.com ~all",
    ]);
  });

  it("snapshots every conflicting SPF record and handles chunked TXT content", async () => {
    const { cf, state } = createFakeCf({
      routingEnabled: true,
      dns: [
        { id: "spf_a", type: "TXT", name: "example.com", content: "v=spf1 include:a.com ~all", ttl: 3600 },
        { id: "spf_b", type: "TXT", name: "example.com", content: "v=spf1 include:b.com ~all", ttl: 3600 },
        {
          id: "spf_cf",
          type: "TXT",
          name: "example.com",
          content: '"v=spf1 include:_spf.mx." "cloudflare.net ~all"',
          ttl: 3600,
        },
      ],
    });
    const { ui } = createFakeUi({ selects: ["replace"], confirms: [false] });
    const { wrangler, log } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
    expect(res.status).toBe("installed");
    const vars = log.deploys[0].cfg.vars as Record<string, string>;
    expect(JSON.parse(vars.SPF_SNAPSHOT)).toEqual([
      "v=spf1 include:a.com ~all",
      "v=spf1 include:b.com ~all",
    ]);
    expect(state.dns.map((r) => r.id)).toEqual(["spf_cf"]);
  });

  it("preserves MX_SNAPSHOT and SPF_SNAPSHOT from a partial install on re-run", async () => {
    const { cf, state } = createFakeCf({ routingEnabled: true });
    state.scripts.set("slopmail-example-com", {
      id: "slopmail-example-com",
      vars: {
        DOMAIN: "example.com",
        HOSTNAME: "mail.example.com",
        MX_SNAPSHOT: '[{"content":"mx.old.com","priority":5}]',
        SPF_SNAPSHOT: "v=spf1 include:old.com ~all",
      },
      d1Id: "d1_x",
      r2Bucket: "slopmail-example-com",
      secrets: new Set(["SESSION_SECRET", "VAPID_PRIVATE_KEY"]),
    });
    state.d1Databases.set("slopmail-example-com", { uuid: "d1_x", name: "slopmail-example-com" });
    state.r2Buckets.add("slopmail-example-com");
    const { ui } = createFakeUi({ confirms: [false] });
    const { wrangler, log } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
    expect(res.status).toBe("installed");
    const vars = log.deploys[0].cfg.vars as Record<string, string>;
    expect(vars.MX_SNAPSHOT).toBe('[{"content":"mx.old.com","priority":5}]');
    expect(JSON.parse(vars.SPF_SNAPSHOT)).toEqual(["v=spf1 include:old.com ~all"]);
  });

  it("asks for another subdomain when mail.<domain> is already taken", async () => {
    const { cf, state } = createFakeCf({
      dns: [
        {
          id: "a_mail",
          type: "A",
          name: "mail.example.com",
          content: "1.2.3.4",
          ttl: 300,
        },
      ],
    });
    const { ui } = createFakeUi({
      texts: ["bad.label", "webmail"],
      confirms: [false],
    });
    const { wrangler, log } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");

    expect(res.status).toBe("installed");
    if (res.status !== "installed") throw new Error("expected installed");
    expect(res.hostname).toBe("webmail.example.com");
    expect(res.enrollUrl).toMatch(/^https:\/\/webmail\.example\.com\/enroll#[A-Za-z0-9_-]{43}$/);

    const deployedVars = log.deploys[0].cfg.vars as Record<string, string>;
    expect(deployedVars.HOSTNAME).toBe("webmail.example.com");
    expect(state.workerDomains.some((d) => d.hostname === "webmail.example.com")).toBe(true);
  });

  it("resumes cleanly after a failed deploy without overwriting secrets", async () => {
    const { cf, state } = createFakeCf();
    const { wrangler, log } = createFakeWrangler(state, { failFirstDeploy: true });

    // First run fails at deployInstall (after D1/R2 creation)
    const { ui: ui1, notes: notes1 } = createFakeUi({ confirms: [false] });
    await expect(installDomain(makeDeps(cf, ui1, wrangler), "example.com")).rejects.toThrow(
      "Simulated deploy failure",
    );

    const failureNote = notes1.find((n) => n.title === "Install stopped");
    expect(failureNote).toBeDefined();
    const [createdSection, notCompletedSection] = (failureNote?.msg ?? "").split("Not completed:");
    expect(createdSection).toContain("D1 database (slopmail-example-com)");
    expect(createdSection).toContain("R2 bucket (slopmail-example-com)");
    expect(createdSection).toContain("D1 migrations");
    expect(createdSection).not.toContain("Worker deploy");
    expect(notCompletedSection).toContain("Worker deploy (slopmail-example-com)");
    expect(notCompletedSection).toContain("Custom domain (mail.example.com)");
    expect(notCompletedSection).toContain("Email Routing / catch-all");
    expect(notCompletedSection).toContain("Resend");
    expect(notCompletedSection).toContain("Scheduler");
    expect(notCompletedSection).toContain("Enroll link");
    expect(failureNote?.msg.toLowerCase()).toContain("resume");

    expect(state.d1Databases.has("slopmail-example-com")).toBe(true);
    expect(state.r2Buckets.has("slopmail-example-com")).toBe(true);
    expect(log.deploys[0].secrets).toBeDefined();
    const originalVapidPublicKey = (log.deploys[0].cfg.vars as Record<string, string>).VAPID_PUBLIC_KEY;
    expect(originalVapidPublicKey).toBeTruthy();

    // Clear mutation log to verify second run does not re-create D1/R2
    state.mutations.length = 0;

    // Second run resumes
    const { ui: ui2 } = createFakeUi({ confirms: [false] });
    const res = await installDomain(makeDeps(cf, ui2, wrangler), "example.com");

    expect(res.status).toBe("installed");
    // No D1/R2 POST creation on second run
    expect(state.mutations.filter((m) => m.method === "POST" && m.path.endsWith("/d1/database"))).toHaveLength(0);
    expect(state.mutations.filter((m) => m.method === "POST" && m.path.endsWith("/r2/buckets"))).toHaveLength(0);

    // Second run sent NO secrets file and preserved VAPID_PUBLIC_KEY, stamping SLOPMAIL_VERSION at the end
    expect(log.deploys).toHaveLength(3);
    expect(log.deploys[1].secrets).toBeUndefined();
    expect(log.deploys[2].secrets).toBeUndefined();
    const resumedVars = log.deploys[2].cfg.vars as Record<string, string>;
    expect(resumedVars.VAPID_PUBLIC_KEY).toBe(originalVapidPublicKey);
    expect(resumedVars.SLOPMAIL_VERSION).toBe(CLI_VERSION);
  });

  it("asks the user when Workers plan is unknown and sets INDEX_MAX_BYTES", async () => {
    // User answers yes (paid) -> 26214400
    {
      const { cf, state } = createFakeCf({ subscriptions: "forbidden" });
      // confirm paid plan -> true, confirm Resend -> false
      const { ui, confirmPrompts } = createFakeUi({ confirms: [true, false] });
      const { wrangler, log } = createFakeWrangler(state);

      const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
      expect(res.status).toBe("installed");
      expect(confirmPrompts[0].msg).toContain("Workers Paid");
      expect(confirmPrompts[0].dflt).toBe(false);
      const vars = log.deploys[0].cfg.vars as Record<string, string>;
      expect(vars.INDEX_MAX_BYTES).toBe("26214400");
    }

    // User answers no (free) -> 262144
    {
      const { cf, state } = createFakeCf({ subscriptions: "forbidden" });
      // confirm paid plan -> false, confirm Resend -> false
      const { ui } = createFakeUi({ confirms: [false, false] });
      const { wrangler, log } = createFakeWrangler(state);

      const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
      expect(res.status).toBe("installed");
      const vars = log.deploys[0].cfg.vars as Record<string, string>;
      expect(vars.INDEX_MAX_BYTES).toBe("262144");
    }
  });

  it("reuses existing Resend domain, creates DNS records once, and redeploys with RESEND_API_KEY", async () => {
    const { cf, state } = createFakeCf({
      dns: [
        // Pre-existing SPF record matching one of Resend's records -> should NOT be duplicated
        {
          id: "dns_existing_spf",
          type: "TXT",
          name: "send.example.com",
          content: "v=spf1 include:amazonses.com ~all",
          ttl: 1,
        },
      ],
    });
    const { ui } = createFakeUi({
      confirms: [true], // Set up Resend -> yes
      passwords: [RESEND_SETUP_KEY],
    });
    const { wrangler, log } = createFakeWrangler(state);

    const existingDomainSummary: ResendDomain = {
      id: "dom_existing_1",
      name: "example.com",
      status: "pending",
      records: [], // listDomains omits records
    };
    const fullDomain: ResendDomain = {
      id: "dom_existing_1",
      name: "example.com",
      status: "verified",
      records: [
        {
          record: "SPF",
          name: "send",
          type: "MX",
          value: "feedback-smtp.us-east-1.amazonses.com",
          priority: 10,
        },
        {
          record: "SPF",
          name: "send",
          type: "TXT",
          value: "v=spf1 include:amazonses.com ~all",
        },
        {
          record: "DKIM",
          name: "resend._domainkey",
          type: "TXT",
          value: "p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ==",
        },
      ],
    };

    const listDomains = vi.fn(async () => [existingDomainSummary]);
    const createDomain = vi.fn(async () => fullDomain);
    const getDomain = vi.fn(async () => fullDomain);
    const verifyDomain = vi.fn(async () => {});
    const createSendingKey = vi.fn(async () => RESEND_SENDING_KEY);
    const deleteDomain = vi.fn(async () => {});

    const fakeResend = {
      listDomains,
      createDomain,
      getDomain,
      verifyDomain,
      createSendingKey,
      deleteDomain,
    } as unknown as ResendClient;

    const res = await installDomain(
      makeDeps(cf, ui, wrangler, { resend: () => fakeResend }),
      "example.com",
    );

    expect(res.status).toBe("installed");
    expect(createDomain).not.toHaveBeenCalled();
    expect(listDomains).toHaveBeenCalledTimes(1);
    expect(getDomain).toHaveBeenCalledWith("dom_existing_1");
    expect(verifyDomain).toHaveBeenCalledWith("dom_existing_1");
    expect(createSendingKey).toHaveBeenCalledWith(expect.any(String), "dom_existing_1");

    // 2 new DNS records created (MX send.example.com + TXT resend._domainkey.example.com); existing TXT send.example.com skipped
    const createdDns = state.mutations.filter(
      (m) => m.method === "POST" && m.path === `/zones/${ZONE_ID}/dns_records`,
    );
    expect(createdDns).toHaveLength(2);
    for (const c of createdDns) {
      expect((c.body as { comment: string }).comment).toBe("slopmail");
    }

    // Redeploy includes RESEND_API_KEY
    expect(log.deploys).toHaveLength(2);
    expect(log.deploys[1].secrets).toEqual({ RESEND_API_KEY: RESEND_SENDING_KEY });
  });

  it("never leaks secrets in ui.note, console output, or thrown error messages", async () => {
    const consoleLogs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origWarn = console.warn;
    console.log = (...args: unknown[]) => consoleLogs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => consoleLogs.push(args.map(String).join(" "));
    console.warn = (...args: unknown[]) => consoleLogs.push(args.map(String).join(" "));

    try {
      // 1. Successful run with Resend
      const { cf, state } = createFakeCf();
      const { ui, notes } = createFakeUi({
        confirms: [true],
        passwords: [RESEND_SETUP_KEY],
      });
      const { wrangler, log } = createFakeWrangler(state);

      const fakeResend = {
        listDomains: async () => [],
        createDomain: async () => ({
          id: "dom_new_1",
          name: "example.com",
          status: "pending",
          records: [
            {
              record: "DKIM",
              name: "resend._domainkey",
              type: "TXT",
              value: "p=TESTKEY",
            },
          ],
        }),
        getDomain: async () => ({
          id: "dom_new_1",
          name: "example.com",
          status: "pending",
          records: [],
        }),
        verifyDomain: async () => {},
        createSendingKey: async () => RESEND_SENDING_KEY,
        deleteDomain: async () => {},
      } as unknown as ResendClient;

      await installDomain(
        makeDeps(cf, ui, wrangler, { resend: () => fakeResend }),
        "example.com",
      );

      const sessionSecret = log.deploys[0].secrets?.SESSION_SECRET ?? "";
      const vapidPrivateKey = log.deploys[0].secrets?.VAPID_PRIVATE_KEY ?? "";
      expect(sessionSecret.length).toBeGreaterThan(10);
      expect(vapidPrivateKey.length).toBeGreaterThan(10);

      const allOutput = [
        ...notes.map((n) => `${n.title ?? ""} ${n.msg}`),
        ...consoleLogs,
      ].join("\n");

      for (const secret of [
        CF_TOKEN,
        RESEND_SETUP_KEY,
        RESEND_SENDING_KEY,
        sessionSecret,
        vapidPrivateKey,
      ]) {
        expect(allOutput).not.toContain(secret);
      }

      // 2. Error path: even if an underlying call throws with a secret in its message, it is scrubbed
      const { cf: cf2, state: state2 } = createFakeCf();
      const { ui: ui2 } = createFakeUi({ confirms: [false] });
      const { wrangler: wrangler2 } = createFakeWrangler(state2, {
        failFirstDeploy: true,
        failDeployWithMessage: `Deploy boom with token ${CF_TOKEN}`,
      });

      let caughtMessage = "";
      try {
        await installDomain(makeDeps(cf2, ui2, wrangler2), "example.com");
      } catch (err) {
        caughtMessage = err instanceof Error ? err.message : String(err);
      }
      expect(caughtMessage).not.toContain(CF_TOKEN);
      expect(caughtMessage).toContain("Deploy boom");
    } finally {
      console.log = origLog;
      console.error = origErr;
      console.warn = origWarn;
    }
  });

  it("returns already-installed when worker exists with SLOPMAIL_VERSION", async () => {
    const { cf, state } = createFakeCf();
    state.scripts.set("slopmail-example-com", {
      id: "slopmail-example-com",
      vars: {
        DOMAIN: "example.com",
        HOSTNAME: "mail.example.com",
        SLOPMAIL_VERSION: "0.1.0",
      },
      d1Id: "d1_existing",
      r2Bucket: "slopmail-example-com",
      secrets: new Set(["SESSION_SECRET", "VAPID_PRIVATE_KEY"]),
    });

    const { ui } = createFakeUi();
    const { wrangler } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
    expect(res.status).toBe("already-installed");
    if (res.status === "already-installed") {
      expect(res.install.domain).toBe("example.com");
      expect(res.install.version).toBe("0.1.0");
    }
    expect(state.mutations).toHaveLength(0);
  });

  it("aborts cleanly when zone is not found", async () => {
    const { cf, state } = createFakeCf({ zones: [] });
    const { ui, notes } = createFakeUi();
    const { wrangler } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
    expect(res.status).toBe("aborted");
    expect(notes.some((n) => n.msg.includes("example.com"))).toBe(true);
    expect(state.mutations).toHaveLength(0);
  });

  it("resumes cleanly without regenerating secrets if attachDomain fails after initial deploy", async () => {
    const { cf, state } = createFakeCf();
    const { wrangler, log } = createFakeWrangler(state);

    let failAttachOnce = true;
    const wrappedCf: CfClient = {
      accountId: cf.accountId,
      paginate: cf.paginate.bind(cf),
      async request<T>(method: string, path: string, opts?: CfRequestOptions): Promise<T> {
        if (
          failAttachOnce &&
          method.toUpperCase() === "PUT" &&
          path === `/accounts/${ACCOUNT_ID}/workers/domains`
        ) {
          failAttachOnce = false;
          throw new CfError("Temporary custom domain error", 500, [], path);
        }
        return cf.request<T>(method, path, opts);
      },
    };

    const { ui: ui1 } = createFakeUi({ confirms: [false] });
    await expect(installDomain(makeDeps(wrappedCf, ui1, wrangler), "example.com")).rejects.toThrow(
      "Temporary custom domain error",
    );

    // Worker was deployed without SLOPMAIL_VERSION so run 2 resumes instead of returning already-installed
    const partialScript = state.scripts.get("slopmail-example-com");
    expect(partialScript).toBeDefined();
    expect(partialScript?.vars.SLOPMAIL_VERSION).toBeUndefined();
    const originalVapidPublicKey = partialScript?.vars.VAPID_PUBLIC_KEY;
    expect(originalVapidPublicKey).toBeTruthy();
    expect(log.deploys).toHaveLength(1);
    expect(log.deploys[0].secrets).toBeDefined();

    // Second run resumes to completion without regenerating secrets
    const { ui: ui2 } = createFakeUi({ confirms: [false] });
    const res = await installDomain(makeDeps(wrappedCf, ui2, wrangler), "example.com");
    expect(res.status).toBe("installed");
    expect(log.deploys).toHaveLength(3);
    expect(log.deploys[1].secrets).toBeUndefined();
    expect(log.deploys[2].secrets).toBeUndefined();
    expect((log.deploys[2].cfg.vars as Record<string, string>).VAPID_PUBLIC_KEY).toBe(
      originalVapidPublicKey,
    );
    expect((log.deploys[2].cfg.vars as Record<string, string>).SLOPMAIL_VERSION).toBe(CLI_VERSION);
  });

  it("aborts with CancelledError when Resend setup confirm or API key prompt is cancelled", async () => {
    // Case 1: cancel on "Set up sending with Resend?"
    {
      const { cf, state } = createFakeCf();
      const { ui } = createFakeUi({ confirms: [CANCEL] });
      const { wrangler, log } = createFakeWrangler(state);

      await expect(installDomain(makeDeps(cf, ui, wrangler), "example.com")).rejects.toBeInstanceOf(
        CancelledError,
      );
      expect(log.schedulers).toHaveLength(0);
      expect(state.scripts.get("slopmail-example-com")?.vars.SLOPMAIL_VERSION).toBeUndefined();
    }

    // Case 2: accept Resend confirm, then cancel on Resend API key prompt
    {
      const { cf, state } = createFakeCf();
      const { ui } = createFakeUi({ confirms: [true], passwords: [CANCEL] });
      const { wrangler, log } = createFakeWrangler(state);

      await expect(installDomain(makeDeps(cf, ui, wrangler), "example.com")).rejects.toBeInstanceOf(
        CancelledError,
      );
      expect(log.schedulers).toHaveLength(0);
      expect(state.scripts.get("slopmail-example-com")?.vars.SLOPMAIL_VERSION).toBeUndefined();
    }
  });

  it("surfaces pre-existing routing rules even when routing.enabled is false and ignores 404 from listRules", async () => {
    // 1. routing.enabled is false, but specific rules exist -> user is prompted
    {
      const existingRule: RoutingRule = {
        id: "rule_disabled_zone",
        name: "Old rule",
        enabled: true,
        matchers: [{ type: "literal", field: "to", value: "hi@example.com" }],
        actions: [{ type: "forward", value: ["dest@example.com"] }],
      };
      const { cf, state } = createFakeCf({
        routingEnabled: false,
        rules: [existingRule],
      });
      // replace -> select, confirm Resend -> false
      const { ui, notes } = createFakeUi({ selects: ["replace"], confirms: [false] });
      const { wrangler } = createFakeWrangler(state);

      const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
      expect(res.status).toBe("installed");
      expect(notes.some((n) => n.title === "Existing mail setup on example.com")).toBe(true);
      expect(state.rules).toHaveLength(0);
    }

    // 2. listRules throws 404 when routing was never initialized -> continues gracefully
    {
      const { cf, state } = createFakeCf({ routingEnabled: false });
      const wrappedCf: CfClient = {
        accountId: cf.accountId,
        request: cf.request.bind(cf),
        async paginate<T>(path: string, query?: Record<string, string | number>): Promise<T[]> {
          if (/\/email\/routing\/rules$/.test(path)) {
            throw new CfError("Not initialized", 404, [], path);
          }
          return cf.paginate<T>(path, query);
        },
      };
      const { ui } = createFakeUi({ confirms: [false] });
      const { wrangler } = createFakeWrangler(state);

      const res = await installDomain(makeDeps(wrappedCf, ui, wrangler), "example.com");
      expect(res.status).toBe("installed");
    }
  });

  it("calls enableRouting when routing.enabled is true but third-party MX records are present", async () => {
    const { cf, state } = createFakeCf({
      routingEnabled: true,
      dns: [
        {
          id: "mx_1",
          type: "MX",
          name: "example.com",
          content: "mx.fastmail.com",
          priority: 10,
          ttl: 3600,
        },
      ],
    });
    const { ui } = createFakeUi({ selects: ["replace"], confirms: [false] });
    const { wrangler } = createFakeWrangler(state);

    const res = await installDomain(makeDeps(cf, ui, wrangler), "example.com");
    expect(res.status).toBe("installed");
    expect(
      state.mutations.some((m) => m.method === "POST" && m.path.endsWith("/email/routing/dns")),
    ).toBe(true);
  });

  it("truncates Resend sending key name to 50 chars and matches multi-chunk DKIM TXT records", async () => {
    const longDomain = "a-very-long-subdomain-name-for-testing-truncation.example.com";
    const fullDkim = "p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA1234567890";
    const { cf, state } = createFakeCf({
      zones: [{ id: ZONE_ID, name: longDomain }],
      dns: [
        {
          id: "dns_dkim_chunked",
          type: "TXT",
          name: `resend._domainkey.${longDomain}`,
          content: '"p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A" "MIIBCgKCAQEA1234567890"',
          ttl: 1,
          comment: "slopmail",
        },
      ],
    });

    const createSendingKey = vi.fn().mockResolvedValue(RESEND_SENDING_KEY);
    const resendStub: ResendClient = {
      listDomains: vi.fn().mockResolvedValue([
        { id: "dom_long", name: longDomain, status: "verified", records: [] },
      ]),
      getDomain: vi.fn().mockResolvedValue({
        id: "dom_long",
        name: longDomain,
        status: "verified",
        records: [
          {
            record: "DKIM",
            name: "resend._domainkey",
            type: "TXT",
            value: fullDkim,
          },
        ],
      } satisfies ResendDomain),
      createDomain: vi.fn(),
      verifyDomain: vi.fn().mockResolvedValue(undefined),
      createSendingKey,
      deleteDomain: vi.fn(),
    } as unknown as ResendClient;

    const { ui } = createFakeUi({
      confirms: [true],
      passwords: [RESEND_SETUP_KEY],
    });
    const { wrangler } = createFakeWrangler(state);

    const res = await installDomain(
      makeDeps(cf, ui, wrangler, { resend: () => resendStub }),
      longDomain,
    );
    expect(res.status).toBe("installed");

    // Sending key name is truncated to 50 chars
    expect(createSendingKey).toHaveBeenCalledTimes(1);
    const keyName = createSendingKey.mock.calls[0][0] as string;
    expect(keyName).toBe(`slopmail-${longDomain}`.slice(0, 50));
    expect(keyName.length).toBe(50);

    // Multi-chunk DKIM TXT record was matched, so no duplicate DNS record was created
    expect(
      state.mutations.filter((m) => m.method === "POST" && m.path.endsWith("/dns_records")),
    ).toHaveLength(0);
  });
});
