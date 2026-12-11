import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { domainReport } from "../src/domain/checks";
import { applyFixes } from "../src/domain/fix";
import { api, loginAs } from "./helpers";

const D = "example.test";
const TYPES: Record<string, number> = { MX: 15, TXT: 16, SOA: 6 };
type Rec = { id: string; type: string; name: string; content: string; priority?: number };

/** One fake zone behind both DNS-over-HTTPS and the Cloudflare API, so a fix shows up in the next check. */
function fakeCloudflare(records: Omit<Rec, "id">[], opts: { apiStatus?: number } = {}) {
  let n = 0;
  const zone: Rec[] = records.map((r) => ({ ...r, id: `r${n++}` }));
  const writes: { method: string; path: string; body?: unknown; auth?: string | null }[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com") {
      const name = url.searchParams.get("name")!;
      const type = url.searchParams.get("type")!;
      const answers = zone
        .filter((r) => r.name === name && r.type === type)
        .map((r) => ({ name, type: TYPES[type], data: type === "TXT" ? `"${r.content}"` : `${r.priority} ${r.content}.` }));
      return Response.json({ Status: 0, AD: false, Answer: answers });
    }
    if (url.hostname === "api.cloudflare.com") {
      const method = init?.method ?? "GET";
      const path = url.pathname.replace("/client/v4", "");
      const auth = new Headers(init?.headers).get("authorization");
      if (opts.apiStatus) return Response.json({ success: false, errors: [{ message: "nope" }] }, { status: opts.apiStatus });
      if (!path.startsWith("/zones/zone-1/dns_records")) return Response.json({ success: false, errors: [{ message: "wrong zone" }] }, { status: 404 });
      if (method === "GET") {
        const t = url.searchParams.get("type");
        const nm = url.searchParams.get("name");
        return Response.json({ success: true, result: zone.filter((r) => r.type === t && r.name === nm) });
      }
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      writes.push({ method, path, body, auth });
      const id = path.split("/")[4];
      if (method === "POST") zone.push({ ...body, id: `r${n++}` });
      if (method === "PATCH") Object.assign(zone.find((r) => r.id === id)!, body);
      if (method === "DELETE") zone.splice(zone.findIndex((r) => r.id === id), 1);
      return Response.json({ success: true, result: {} });
    }
    return new Response("", { status: 404 });
  };
  return { zone, writes, fetch };
}

const withToken = { DOMAIN: D, CF_DNS_TOKEN: "dns-tok", CF_ZONE_ID: "zone-1" };
const base = (): Omit<Rec, "id">[] => [
  { type: "MX", name: D, content: "route1.mx.cloudflare.net", priority: 10 },
  { type: "MX", name: D, content: "route2.mx.cloudflare.net", priority: 20 },
  { type: "MX", name: D, content: "route3.mx.cloudflare.net", priority: 30 },
  { type: "TXT", name: "_spf.mx.cloudflare.net", content: "v=spf1 ip4:104.30.0.0/19 ~all" },
];

describe("applying fixes", () => {
  it("marks checks fixable only with a DNS token", async () => {
    const f = fakeCloudflare(base());
    const without = await domainReport({ DOMAIN: D }, { fetch: f.fetch, now: 1 });
    expect(without.canFix).toBe(false);
    expect(without.checks.every((c) => !c.autoFix)).toBe(true);
    const r = await domainReport(withToken, { fetch: f.fetch, now: 1 });
    expect(r.canFix).toBe(true);
    const fixable = r.checks.filter((c) => c.autoFix).map((c) => c.id);
    // Not MTA-STS (needs a web page) or BIMI (needs a logo), and never a passing check.
    expect(fixable).toEqual(["spf", "dmarc", "tls_rpt"]);
  });

  it("adds missing records, then the checks pass", async () => {
    const f = fakeCloudflare(base());
    const out = await applyFixes(withToken, { fetch: f.fetch, now: 1 }, ["spf", "dmarc", "tls_rpt"]);
    expect(out.errors).toEqual([]);
    expect(out.applied.map((a) => a.id)).toEqual(["spf", "dmarc", "tls_rpt"]);
    expect(f.writes.every((w) => w.method === "POST" && w.auth === "Bearer dns-tok")).toBe(true);
    expect(f.writes[0]!.body).toMatchObject({ type: "TXT", name: D, content: "v=spf1 include:_spf.mx.cloudflare.net ~all", comment: "slopmail" });
    const after = await domainReport(withToken, { fetch: f.fetch, now: 2 });
    for (const id of ["spf", "tls_rpt"]) expect(after.checks.find((c) => c.id === id)!.status).toBe("pass");
    // DKIM isn't there, so DMARC starts in monitor mode: a warning, not a failure.
    expect(after.checks.find((c) => c.id === "dmarc")!.status).toBe("warn");
  });

  it("edits the existing record in place, and merges duplicate SPF records", async () => {
    const f = fakeCloudflare([
      ...base(),
      { type: "TXT", name: D, content: "v=spf1 include:_spf.mx.cloudflare.net ~all" },
      { type: "TXT", name: D, content: "v=spf1 include:mailgun.org -all" },
      { type: "TXT", name: `_dmarc.${D}`, content: "v=DMARC1; p=none; rua=mailto:x@example.test" },
    ]);
    const out = await applyFixes(withToken, { fetch: f.fetch, now: 1 }, ["spf", "dmarc"]);
    expect(out.errors).toEqual([]);
    expect(f.writes.map((w) => w.method)).toEqual(["PATCH", "DELETE", "PATCH"]);
    expect(f.zone.filter((r) => r.type === "TXT" && r.name === D).map((r) => r.content)).toEqual([
      "v=spf1 include:_spf.mx.cloudflare.net include:mailgun.org -all",
    ]);
    expect(f.zone.find((r) => r.name === `_dmarc.${D}`)!.content).toBe("v=DMARC1; p=quarantine; rua=mailto:x@example.test");
  });

  it("refuses checks that can't be fixed automatically and never deletes foreign MX records", async () => {
    const f = fakeCloudflare([{ type: "MX", name: D, content: "mx.other.test", priority: 5 }, ...base()]);
    const out = await applyFixes(withToken, { fetch: f.fetch, now: 1 }, ["mx", "mta_sts", "bimi", "nonsense"]);
    expect(out.applied).toEqual([]);
    expect(out.errors.map((e) => e.id)).toEqual(["mx", "mta_sts", "bimi", "nonsense"]);
    expect(f.writes).toEqual([]);
  });

  it("explains a rejected token", async () => {
    const f = fakeCloudflare(base());
    const report = fakeCloudflare(base());
    const fetch = async (i: RequestInfo | URL, init?: RequestInit) => (String(i).includes("api.cloudflare.com") ? fakeCloudflare([], { apiStatus: 403 }).fetch(i, init) : report.fetch(i, init));
    const out = await applyFixes(withToken, { fetch, now: 1 }, ["spf"]);
    expect(out.errors[0]!.error).toContain("refused the DNS token");
    expect(f.writes).toEqual([]);
  });
});

describe("POST /api/domain/fix", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("needs a configured token and a passkey check", async () => {
    const f = fakeCloudflare(base());
    vi.stubGlobal("fetch", f.fetch);
    const cookie = await loginAs();
    const post = (e = env) => api("/api/domain/fix", { method: "POST", cookie, body: JSON.stringify({ checks: ["spf"] }), env: e });
    expect((await post()).status).toBe(409);
    const withDns = { ...env, CF_DNS_TOKEN: "dns-tok", CF_ZONE_ID: "zone-1" } as typeof env;
    const res = await post(withDns);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "reauth_required" });
    expect(f.writes).toEqual([]);
    expect((await api("/api/domain/fix", { method: "POST", cookie, body: "{}", env: withDns })).status).toBe(400);
  });
});
