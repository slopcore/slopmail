import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { buildItems, countAiCheckStmt, LIMITS, parseAiChecks, usageReport, type UsageDeps } from "../src/usage/usage";
import { api, loginAs } from "./helpers";

const NOW = Date.UTC(2026, 11, 9, 14, 0, 0);
const DAY = "2026-12-09";

beforeEach(async () => {
  await env.DB.exec("DELETE FROM meta WHERE key IN ('usage_cache', 'ai_checks_day')");
});

const withToken = { ...env, CF_ACCOUNT_ID: "acc1", CF_UPDATE_TOKEN: "tok" } as typeof env;

/** Answers each GraphQL query by the dataset it asks for. */
function fakeGraphql(answers: Record<string, unknown[] | "authz" | "fail">) {
  const calls: { query: string; variables: Record<string, unknown> }[] = [];
  const fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    calls.push(body);
    const dataset = Object.keys(answers).find((k) => body.query.includes(k));
    const a = dataset ? answers[dataset] : "fail";
    if (a === "authz") return Response.json({ data: null, errors: [{ message: "not authorized for that account", extensions: { code: "authz" } }] });
    if (a === "fail" || a === undefined) return Response.json({ data: null, errors: [{ message: "unknown field" }] });
    return Response.json({ data: { viewer: { accounts: [{ rows: a }] } }, errors: null });
  };
  return { calls, fetch };
}

describe("ai check counter", () => {
  it("counts per UTC day and starts again the next day", async () => {
    await countAiCheckStmt(env.DB, NOW).run();
    await countAiCheckStmt(env.DB, NOW).run();
    let v = await env.DB.prepare("SELECT value FROM meta WHERE key = 'ai_checks_day'").first<{ value: string }>();
    expect(v!.value).toBe(`${DAY} 2`);
    expect(parseAiChecks(v!.value, NOW)).toBe(2);
    expect(parseAiChecks(v!.value, NOW + 86_400_000)).toBe(0);
    await countAiCheckStmt(env.DB, NOW + 86_400_000).run();
    v = await env.DB.prepare("SELECT value FROM meta WHERE key = 'ai_checks_day'").first<{ value: string }>();
    expect(v!.value).toBe("2026-12-10 1");
  });
});

describe("usage report", () => {
  it("without a token shows this install's own numbers", async () => {
    await countAiCheckStmt(env.DB, NOW).run();
    const r = await usageReport({ ...env, CF_UPDATE_TOKEN: undefined } as typeof env, { fetch: fakeGraphql({}).fetch, now: NOW });
    expect(r.account).toBe("no_token");
    const ai = r.items.find((i) => i.id === "ai_neurons")!;
    expect(ai).toMatchObject({ scope: "install", estimate: true, limit: LIMITS.neurons });
    expect(ai.used).toBe(9);
    expect(r.items.find((i) => i.id === "spam_checks")!.used).toBe(1);
    expect(r.items.find((i) => i.id === "r2_storage")!.scope).toBe("install");
    expect(r.dayResetsAt).toBe(Date.UTC(2026, 11, 10));
  });

  it("reads account-wide numbers from Cloudflare analytics", async () => {
    const g = fakeGraphql({
      aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: 1234.5 } }],
      workersInvocationsAdaptive: [{ sum: { requests: 400 } }, { sum: { requests: 100 } }],
      d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: 9000, rowsWritten: 70 } }],
      durableObjectsInvocationsAdaptiveGroups: [{ sum: { requests: 12 } }],
      r2OperationsAdaptiveGroups: [
        { sum: { requests: 10 }, dimensions: { actionType: "PutObject" } },
        { sum: { requests: 5 }, dimensions: { actionType: "ListObjects" } },
        { sum: { requests: 30 }, dimensions: { actionType: "GetObject" } },
        { sum: { requests: 99 }, dimensions: { actionType: "DeleteObject" } },
      ],
      r2StorageAdaptiveGroups: [
        { max: { payloadSize: 1000, metadataSize: 10 }, dimensions: { bucketName: "a" } },
        { max: { payloadSize: 900, metadataSize: 10 }, dimensions: { bucketName: "a" } },
        { max: { payloadSize: 500, metadataSize: 0 }, dimensions: { bucketName: "b" } },
      ],
    });
    const r = await usageReport(withToken, { fetch: g.fetch, now: NOW });
    expect(r.account).toBe("ok");
    expect(r.accountError).toBeNull();
    const by = Object.fromEntries(r.items.map((i) => [i.id, i]));
    expect(by.ai_neurons).toMatchObject({ used: 1234.5, scope: "account" });
    expect(by.ai_neurons!.estimate).toBeUndefined();
    expect(by.workers_requests!.used).toBe(500);
    expect(by.d1_rows_read!.used).toBe(9000);
    expect(by.d1_rows_written!.used).toBe(70);
    expect(by.do_requests!.used).toBe(12);
    expect(by.r2_class_a!.used).toBe(15);
    expect(by.r2_class_b!.used).toBe(30);
    expect(by.r2_storage).toMatchObject({ used: 1510, scope: "account" });
    // The day's queries ask for today's UTC date on this account; R2 operations count from the 1st of the month.
    const ai = g.calls.find((c) => c.query.includes("aiInferenceAdaptiveGroups"))!;
    expect(ai.variables).toEqual({ a: "acc1", d: DAY });
    expect(g.calls.find((c) => c.query.includes("r2OperationsAdaptiveGroups"))!.variables.from).toBe("2026-12-01T00:00:00.000Z");
  });

  it("keeps the lines it could read when one query fails", async () => {
    const g = fakeGraphql({ aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: 50 } }] });
    const r = await usageReport(withToken, { fetch: g.fetch, now: NOW });
    expect(r.account).toBe("ok");
    expect(r.accountError).toBe("unknown field");
    expect(r.items.find((i) => i.id === "ai_neurons")!.used).toBe(50);
    expect(r.items.find((i) => i.id === "workers_requests")).toBeUndefined();
  });

  it("says when the token can't read analytics", async () => {
    const g = fakeGraphql({
      aiInferenceAdaptiveGroups: "authz",
      workersInvocationsAdaptive: "authz",
      d1AnalyticsAdaptiveGroups: "authz",
      durableObjectsInvocationsAdaptiveGroups: "authz",
      r2OperationsAdaptiveGroups: "authz",
      r2StorageAdaptiveGroups: "authz",
    });
    const r = await usageReport(withToken, { fetch: g.fetch, now: NOW });
    expect(r.account).toBe("no_permission");
    expect(r.items.find((i) => i.id === "ai_neurons")!.estimate).toBe(true);
  });

  it("caches for five minutes; refresh waits at least 30 seconds", async () => {
    const g = fakeGraphql({ aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: 1 } }] });
    const deps = (now: number): UsageDeps => ({ fetch: g.fetch, now });
    await usageReport(withToken, deps(NOW));
    const n = g.calls.length;
    await usageReport(withToken, deps(NOW + 60_000));
    await usageReport(withToken, deps(NOW + 10_000), { force: true });
    expect(g.calls.length).toBe(n);
    await usageReport(withToken, deps(NOW + 31_000), { force: true });
    expect(g.calls.length).toBe(2 * n);
  });
});

describe("buildItems", () => {
  it("uses the database size when D1 reports it", () => {
    const items = buildItems({ aiChecksToday: 0, databaseBytes: 4096, mailBytes: 0 }, null);
    expect(items.find((i) => i.id === "d1_size")).toMatchObject({ used: 4096, limit: LIMITS.d1DatabaseBytes });
  });
});

describe("GET /api/usage", () => {
  it("needs a session", async () => {
    expect((await api("/api/usage")).status).toBe(401);
  });

  it("returns the report", async () => {
    const cookie = await loginAs();
    const r = await api("/api/usage", { cookie });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { items: unknown[]; account: string };
    expect(body.account).toBeTypeOf("string");
    expect(body.items.length).toBeGreaterThan(0);
  });
});
