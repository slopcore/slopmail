import { describe, expect, it, vi } from "vitest";
import type { CfClient } from "../src/cf/client.js";
import type { RoutingRule } from "../src/cf/email.js";
import type { Install } from "../src/cf/workers.js";
import type { DnsRecord } from "../src/cf/zones.js";
import type { Deps } from "../src/flows/install.js";
import { removeInstall } from "../src/flows/remove.js";
import type { ResendClient, ResendDomain } from "../src/resend.js";
import type { Ui, UiSpinner } from "../src/ui.js";

const CANCEL = Symbol("cancel");

interface FakeCfCall {
  method: string;
  path: string;
  body?: unknown;
  query?: Record<string, string | number | undefined>;
}

interface FakeCfState {
  zones?: { id: string; name: string }[];
  rules?: RoutingRule[];
  dnsRecords?: DnsRecord[];
  workerDomains?: { id: string; hostname: string; service: string }[];
  r2Objects?: Map<string, Uint8Array>;
  installs?: Install[];
}

function createFakeCf(state: FakeCfState) {
  const calls: FakeCfCall[] = [];
  const zones = state.zones ?? [{ id: "zone-1", name: "example.com" }];
  const rules = [...(state.rules ?? [])];
  const dnsRecords = [...(state.dnsRecords ?? [])];
  const workerDomains = [...(state.workerDomains ?? [{ id: "dom-1", hostname: "mail.example.com", service: "slopmail-example-com" }])];
  const r2Objects = new Map(state.r2Objects ?? []);
  const remainingInstalls = [...(state.installs ?? [])];
  let dnsSeq = 100;

  const cf: CfClient = {
    accountId: "acc-1",
    async request<T>(
      method: string,
      apiPath: string,
      opts?: { query?: Record<string, string | number | undefined>; body?: unknown; raw?: boolean },
    ): Promise<T> {
      calls.push({ method, path: apiPath, body: opts?.body, query: opts?.query });

      if (method === "GET" && apiPath === "/zones") {
        const name = opts?.query?.name;
        const filtered =
          typeof name === "string"
            ? zones.filter((z) => z.name.toLowerCase() === name.toLowerCase())
            : zones;
        return filtered as unknown as T;
      }

      if (method === "GET" && apiPath === "/accounts/acc-1/workers/domains") {
        const service = opts?.query?.service;
        const filtered =
          typeof service === "string"
            ? workerDomains.filter((d) => d.service === service)
            : workerDomains;
        return filtered as unknown as T;
      }

      if (method === "GET" && apiPath === "/accounts/acc-1/workers/scripts") {
        return remainingInstalls.map((i) => ({ id: i.worker })) as unknown as T;
      }

      const settingsMatch = /^\/accounts\/acc-1\/workers\/scripts\/([^/]+)\/settings$/.exec(apiPath);
      if (method === "GET" && settingsMatch) {
        const workerId = decodeURIComponent(settingsMatch[1]);
        const found = remainingInstalls.find((i) => i.worker === workerId);
        if (!found) {
          throw new Error(`Worker not found: ${workerId}`);
        }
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

      const deleteWorkerMatch = /^\/accounts\/acc-1\/workers\/scripts\/([^/]+)$/.exec(apiPath);
      if (method === "DELETE" && deleteWorkerMatch) {
        const workerId = decodeURIComponent(deleteWorkerMatch[1]);
        const idx = remainingInstalls.findIndex((i) => i.worker === workerId);
        if (idx !== -1) remainingInstalls.splice(idx, 1);
        return {} as unknown as T;
      }

      if (method === "POST" && /^\/zones\/[^/]+\/dns_records$/.test(apiPath)) {
        const rec = opts?.body as Omit<DnsRecord, "id" | "ttl"> & { ttl?: number };
        const created: DnsRecord = {
          id: `dns-created-${++dnsSeq}`,
          type: rec.type,
          name: rec.name,
          content: rec.content,
          priority: rec.priority,
          ttl: rec.ttl ?? 1,
          comment: rec.comment,
        };
        dnsRecords.push(created);
        return created as unknown as T;
      }

      if (method === "DELETE" && /^\/zones\/[^/]+\/dns_records\/[^/]+$/.test(apiPath)) {
        return {} as unknown as T;
      }

      if (method === "DELETE" && /^\/accounts\/acc-1\/r2\/buckets\/[^/]+\/objects$/.test(apiPath)) {
        const keys = opts?.body as string[];
        for (const k of keys) {
          r2Objects.delete(k);
        }
        return {} as unknown as T;
      }

      if (method === "DELETE" && /^\/accounts\/acc-1\/r2\/buckets\/[^/]+$/.test(apiPath)) {
        if (r2Objects.size > 0) {
          throw new Error("R2 bucket is not empty!");
        }
        return {} as unknown as T;
      }

      return {} as unknown as T;
    },

    async paginate<T>(
      apiPath: string,
      query?: Record<string, string | number | undefined>,
    ): Promise<T[]> {
      calls.push({ method: "GET", path: apiPath, query });

      if (/^\/zones\/[^/]+\/email\/routing\/rules$/.test(apiPath)) {
        return rules as unknown as T[];
      }

      if (/^\/zones\/[^/]+\/dns_records$/.test(apiPath)) {
        return dnsRecords as unknown as T[];
      }

      if (/^\/accounts\/acc-1\/r2\/buckets\/[^/]+\/objects$/.test(apiPath)) {
        const prefix = typeof query?.prefix === "string" ? query.prefix : "";
        const items: { key: string; size: number }[] = [];
        for (const [key, bytes] of r2Objects.entries()) {
          if (key.startsWith(prefix)) {
            items.push({ key, size: bytes.byteLength });
          }
        }
        return items as unknown as T[];
      }

      return [];
    },
  };

  return { cf, calls };
}

function createFakeUi(answers: {
  confirm?: (boolean | symbol)[];
  text?: (string | symbol)[];
  password?: (string | symbol)[];
}) {
  const confirmQueue = [...(answers.confirm ?? [])];
  const textQueue = [...(answers.text ?? [])];
  const passwordQueue = [...(answers.password ?? [])];
  const notes: { title?: string; msg: string }[] = [];
  const confirmCalls: { msg: string; dflt?: boolean }[] = [];

  const ui: Ui = {
    note(msg: string, title?: string): void {
      notes.push({ title, msg });
    },
    async confirm(msg: string, dflt?: boolean): Promise<boolean> {
      confirmCalls.push({ msg, dflt });
      if (confirmQueue.length === 0) {
        throw new Error(`Unexpected confirm: ${msg}`);
      }
      return confirmQueue.shift() as boolean;
    },
    async text(msg: string): Promise<string> {
      if (textQueue.length === 0) {
        throw new Error(`Unexpected text: ${msg}`);
      }
      return textQueue.shift() as string;
    },
    async password(msg: string): Promise<string> {
      if (passwordQueue.length === 0) {
        throw new Error(`Unexpected password: ${msg}`);
      }
      return passwordQueue.shift() as string;
    },
    async select<T>(msg: string): Promise<T> {
      throw new Error(`Unexpected select: ${msg}`);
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

  return { ui, notes, confirmCalls };
}

function makeInstall(overrides?: Partial<Install>): Install {
  const domain = overrides?.domain ?? "example.com";
  const slug = domain.replace(/[^a-z0-9-]+/g, "-");
  return {
    domain,
    worker: overrides?.worker ?? `slopmail-${slug}`,
    version: overrides?.version ?? "0.1.0",
    hostname: overrides?.hostname ?? `mail.${domain}`,
    d1Id: overrides?.d1Id ?? `d1-${slug}`,
    r2Bucket: overrides?.r2Bucket ?? `slopmail-${slug}`,
    hasResendKey: overrides?.hasResendKey ?? false,
    hasAi: false,
    vars: overrides?.vars ?? {
      DOMAIN: domain,
      HOSTNAME: overrides?.hostname ?? `mail.${domain}`,
      SLOPMAIL_VERSION: overrides?.version ?? "0.1.0",
    },
  };
}

function makeDeps(cf: CfClient, ui: Ui, overrides?: Partial<Deps>): Deps {
  return {
    cf,
    ui,
    wrangler: {
      deployInstall: vi.fn(),
      applyMigrations: vi.fn(),
      deployScheduler: vi.fn(),
    },
    payloadDir: "/tmp/payload",
    now: () => Date.UTC(2026, 11, 6, 19, 30, 0),
    token: "secret-cf-token-xyz",
    ...overrides,
  };
}

describe("removeInstall", () => {
  it("returns cancelled with zero mutations when the wrong domain is typed", async () => {
    const install = makeInstall();
    const { cf, calls } = createFakeCf({ installs: [install] });
    const { ui } = createFakeUi({
      confirm: [false], // decline export
      text: ["wrong.com"],
    });
    const deps = makeDeps(cf, ui);

    const outcome = await removeInstall(deps, install);

    expect(outcome).toBe("cancelled");
    const mutations = calls.filter((c) => c.method !== "GET");
    expect(mutations).toHaveLength(0);
    expect(deps.wrangler.deployScheduler).not.toHaveBeenCalled();
  });

  it("keeps Email Routing enabled and leaves other rules untouched when another routing rule exists", async () => {
    const install = makeInstall();
    const otherRule: RoutingRule = {
      id: "rule-vip",
      enabled: true,
      matchers: [{ type: "literal", field: "to", value: "vip@example.com" }],
      actions: [{ type: "forward", value: ["me@gmail.com"] }],
    };
    const { cf, calls } = createFakeCf({
      installs: [install],
      rules: [
        otherRule,
        {
          id: "rule-catchall",
          enabled: true,
          matchers: [{ type: "all" }],
          actions: [{ type: "worker", value: [install.worker] }],
        },
      ],
    });
    const { ui, notes } = createFakeUi({
      confirm: [false], // decline export
      text: ["example.com"],
    });

    const outcome = await removeInstall(makeDeps(cf, ui), install);

    expect(outcome).toBe("removed");
    // Catch-all set to drop/disabled
    const catchAllCall = calls.find(
      (c) => c.method === "PUT" && c.path === "/zones/zone-1/email/routing/rules/catch_all",
    );
    expect(catchAllCall).toBeDefined();
    expect(catchAllCall?.body).toMatchObject({
      enabled: false,
      actions: [{ type: "drop" }],
    });
    // Routing was NOT disabled
    expect(
      calls.some((c) => c.method === "DELETE" && c.path === "/zones/zone-1/email/routing/dns"),
    ).toBe(false);
    // Other rule was NOT deleted
    expect(
      calls.some((c) => c.method === "DELETE" && c.path.includes("rule-vip")),
    ).toBe(false);
    // UI explained why routing was kept on
    const allNotes = notes.map((n) => `${n.title ?? ""}\n${n.msg}`).join("\n");
    expect(allNotes.toLowerCase()).toContain("routing");
  });

  it("recreates MX_SNAPSHOT records AFTER disableRouting when user says yes", async () => {
    const snapshot = [
      { content: "aspmx.l.google.com", priority: 1 },
      { content: "alt1.aspmx.l.google.com", priority: 5 },
    ];
    const install = makeInstall({
      vars: {
        DOMAIN: "example.com",
        HOSTNAME: "mail.example.com",
        SLOPMAIL_VERSION: "0.1.0",
        MX_SNAPSHOT: JSON.stringify(snapshot),
      },
    });
    const { cf, calls } = createFakeCf({ installs: [install] });
    const { ui, confirmCalls } = createFakeUi({
      confirm: [false, true], // decline export, YES restore MX
      text: ["example.com"],
    });

    const outcome = await removeInstall(makeDeps(cf, ui), install);

    expect(outcome).toBe("removed");
    // Confirm default for restoring MX is false
    expect(confirmCalls[1]?.dflt).toBe(false);

    const disableIdx = calls.findIndex(
      (c) => c.method === "DELETE" && c.path === "/zones/zone-1/email/routing/dns",
    );
    const mxCreateIdxs = calls
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => c.method === "POST" && c.path === "/zones/zone-1/dns_records");

    expect(disableIdx).toBeGreaterThan(-1);
    expect(mxCreateIdxs).toHaveLength(2);
    for (const { idx } of mxCreateIdxs) {
      expect(idx).toBeGreaterThan(disableIdx);
    }
    expect(mxCreateIdxs.map(({ c }) => c.body)).toEqual([
      { type: "MX", name: "example.com", content: "aspmx.l.google.com", priority: 1, comment: "slopmail" },
      { type: "MX", name: "example.com", content: "alt1.aspmx.l.google.com", priority: 5, comment: "slopmail" },
    ]);
  });

  it("recreates SPF_SNAPSHOT as an apex TXT record AFTER disableRouting in the same restore step", async () => {
    const install = makeInstall({
      vars: {
        DOMAIN: "example.com",
        HOSTNAME: "mail.example.com",
        SLOPMAIL_VERSION: "0.1.0",
        MX_SNAPSHOT: JSON.stringify([{ content: "aspmx.l.google.com", priority: 1 }]),
        SPF_SNAPSHOT: JSON.stringify(["v=spf1 include:_spf.google.com ~all", "v=spf1 include:other.com ~all"]),
      },
    });
    const { cf, calls } = createFakeCf({ installs: [install] });
    const { ui, confirmCalls } = createFakeUi({
      confirm: [false, true], // decline export, YES restore (MX + SPF)
      text: ["example.com"],
    });

    expect(await removeInstall(makeDeps(cf, ui), install)).toBe("removed");
    // One restore confirm covers both MX and SPF.
    expect(confirmCalls[1]?.dflt).toBe(false);

    const disableIdx = calls.findIndex(
      (c) => c.method === "DELETE" && c.path === "/zones/zone-1/email/routing/dns",
    );
    const creates = calls
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => c.method === "POST" && c.path === "/zones/zone-1/dns_records");
    expect(creates.map(({ c }) => c.body)).toEqual([
      { type: "MX", name: "example.com", content: "aspmx.l.google.com", priority: 1, comment: "slopmail" },
      { type: "TXT", name: "example.com", content: "v=spf1 include:_spf.google.com ~all", comment: "slopmail" },
      { type: "TXT", name: "example.com", content: "v=spf1 include:other.com ~all", comment: "slopmail" },
    ]);
    for (const { idx } of creates) {
      expect(idx).toBeGreaterThan(disableIdx);
    }
  });

  it("treats a legacy plain-string SPF_SNAPSHOT as one record", async () => {
    const install = makeInstall({
      vars: {
        DOMAIN: "example.com",
        HOSTNAME: "mail.example.com",
        SLOPMAIL_VERSION: "0.1.0",
        SPF_SNAPSHOT: "v=spf1 include:legacy.com ~all",
      },
    });
    const { cf, calls } = createFakeCf({ installs: [install] });
    const { ui } = createFakeUi({ confirm: [false, true], text: ["example.com"] });
    expect(await removeInstall(makeDeps(cf, ui), install)).toBe("removed");
    const bodies = calls
      .filter((c) => c.method === "POST" && c.path === "/zones/zone-1/dns_records")
      .map((c) => c.body);
    expect(bodies).toEqual([
      { type: "TXT", name: "example.com", content: "v=spf1 include:legacy.com ~all", comment: "slopmail" },
    ]);
  });

  it("does not recreate SPF when the user declines the restore", async () => {
    const install = makeInstall({
      vars: {
        DOMAIN: "example.com",
        HOSTNAME: "mail.example.com",
        SLOPMAIL_VERSION: "0.1.0",
        MX_SNAPSHOT: "[]",
        SPF_SNAPSHOT: JSON.stringify(["v=spf1 include:_spf.google.com ~all"]),
      },
    });
    const { cf, calls } = createFakeCf({ installs: [install] });
    const { ui } = createFakeUi({ confirm: [false, false], text: ["example.com"] });

    expect(await removeInstall(makeDeps(cf, ui), install)).toBe("removed");
    expect(
      calls.some((c) => c.method === "POST" && c.path === "/zones/zone-1/dns_records"),
    ).toBe(false);
  });

  it("performs no DNS writes when MX_SNAPSHOT is present and user says no", async () => {
    const install = makeInstall({
      vars: {
        DOMAIN: "example.com",
        HOSTNAME: "mail.example.com",
        SLOPMAIL_VERSION: "0.1.0",
        MX_SNAPSHOT: JSON.stringify([{ content: "mx.old.test", priority: 10 }]),
      },
    });
    const { cf, calls } = createFakeCf({ installs: [install] });
    const { ui } = createFakeUi({
      confirm: [false, false], // decline export, NO restore MX
      text: ["example.com"],
    });

    const outcome = await removeInstall(makeDeps(cf, ui), install);

    expect(outcome).toBe("removed");
    expect(
      calls.some((c) => c.method === "POST" && c.path === "/zones/zone-1/dns_records"),
    ).toBe(false);
  });

  it("deletes slopmail-scheduler when removing the last install, and redeploys with 1 service when 2 installs exist", async () => {
    // Case 1: last install -> deleteWorker("slopmail-scheduler")
    const onlyInstall = makeInstall({ domain: "example.com" });
    const fake1 = createFakeCf({ installs: [onlyInstall] });
    const ui1 = createFakeUi({ confirm: [false], text: ["example.com"] });
    const deps1 = makeDeps(fake1.cf, ui1.ui);

    expect(await removeInstall(deps1, onlyInstall)).toBe("removed");
    expect(
      fake1.calls.some(
        (c) => c.method === "DELETE" && c.path === "/accounts/acc-1/workers/scripts/slopmail-scheduler",
      ),
    ).toBe(true);
    expect(deps1.wrangler.deployScheduler).not.toHaveBeenCalled();

    // Case 2: 2 installs -> redeploy scheduler with the 1 remaining install
    const secondInstall = makeInstall({ domain: "other.org" });
    const fake2 = createFakeCf({ installs: [onlyInstall, secondInstall] });
    const ui2 = createFakeUi({ confirm: [false], text: ["example.com"] });
    const deps2 = makeDeps(fake2.cf, ui2.ui);

    expect(await removeInstall(deps2, onlyInstall)).toBe("removed");
    expect(
      fake2.calls.some(
        (c) => c.method === "DELETE" && c.path === "/accounts/acc-1/workers/scripts/slopmail-scheduler",
      ),
    ).toBe(false);
    expect(deps2.wrangler.deployScheduler).toHaveBeenCalledTimes(1);
    const schedulerCfg = (deps2.wrangler.deployScheduler as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(schedulerCfg.services).toHaveLength(1);
    expect(schedulerCfg.services[0].service).toBe("slopmail-other-org");
  });

  it("runs emptyR2 strictly before deleteR2", async () => {
    const install = makeInstall();
    const { cf, calls } = createFakeCf({
      installs: [install],
      r2Objects: new Map([
        ["raw/a.eml", new TextEncoder().encode("hello")],
        ["raw/b.eml", new TextEncoder().encode("world")],
      ]),
    });
    const { ui } = createFakeUi({
      confirm: [false],
      text: ["example.com"],
    });

    const outcome = await removeInstall(makeDeps(cf, ui), install);

    expect(outcome).toBe("removed");
    const emptyIdx = calls.findIndex(
      (c) => c.method === "DELETE" && c.path === "/accounts/acc-1/r2/buckets/slopmail-example-com/objects",
    );
    const deleteIdx = calls.findIndex(
      (c) => c.method === "DELETE" && c.path === "/accounts/acc-1/r2/buckets/slopmail-example-com",
    );
    expect(emptyIdx).toBeGreaterThan(-1);
    expect(deleteIdx).toBeGreaterThan(emptyIdx);
  });

  it("offers optional Resend cleanup when hasResendKey is true and deletes Resend domain + slopmail DNS records without leaking key", async () => {
    const install = makeInstall({ hasResendKey: true });
    const { cf, calls } = createFakeCf({
      installs: [install],
      dnsRecords: [
        { id: "dns-dkim", type: "TXT", name: "resend._domainkey.example.com", content: "v=DKIM1", ttl: 1, comment: "slopmail" },
        { id: "dns-other", type: "TXT", name: "example.com", content: "keep-me", ttl: 1, comment: "manual" },
      ],
    });
    const secretResendKey = "re_full_access_super_secret_999";
    const { ui, notes, confirmCalls } = createFakeUi({
      confirm: [false, true], // decline export, YES delete Resend
      text: ["example.com"],
      password: [secretResendKey],
    });

    const deleteDomain = vi.fn().mockResolvedValue(undefined);
    const listDomains = vi.fn().mockResolvedValue([
      { id: "res-dom-1", name: "example.com", status: "verified", records: [] } satisfies ResendDomain,
    ]);
    const resendFactory = vi.fn().mockReturnValue({
      listDomains,
      deleteDomain,
    } as unknown as ResendClient);

    const outcome = await removeInstall(makeDeps(cf, ui, { resend: resendFactory }), install);

    expect(outcome).toBe("removed");
    expect(confirmCalls[1]?.dflt).toBe(false);
    expect(resendFactory).toHaveBeenCalledWith(secretResendKey);
    expect(deleteDomain).toHaveBeenCalledWith("res-dom-1");
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/zones/zone-1/dns_records/dns-dkim")).toBe(true);
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/zones/zone-1/dns_records/dns-other")).toBe(false);

    const allNotes = notes.map((n) => `${n.title ?? ""}\n${n.msg}`).join("\n");
    expect(allNotes).not.toContain(secretResendKey);
    expect(allNotes).not.toContain("secret-cf-token-xyz");
  });

  it("performs zero DNS deletes when the Resend API key prompt is cancelled", async () => {
    const install = makeInstall({ hasResendKey: true });
    const { cf, calls } = createFakeCf({
      installs: [install],
      dnsRecords: [
        { id: "dns-dkim", type: "TXT", name: "resend._domainkey.example.com", content: "v=DKIM1", ttl: 1, comment: "slopmail" },
      ],
    });
    const { ui } = createFakeUi({
      confirm: [false, true], // decline export, YES delete Resend
      text: ["example.com"],
      password: [CANCEL], // Ctrl-C on Resend API key prompt
    });

    const resendFactory = vi.fn();
    const outcome = await removeInstall(makeDeps(cf, ui, { resend: resendFactory }), install);

    expect(outcome).toBe("removed");
    expect(resendFactory).not.toHaveBeenCalled();
    expect(
      calls.filter((c) => c.method === "DELETE" && /^\/zones\/[^/]+\/dns_records\//.test(c.path)),
    ).toHaveLength(0);
  });
});
