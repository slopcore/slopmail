import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { domainReport, policyCovers, suggestSpf, withPolicy, type DomainCheck, type DomainReport } from "../src/domain/checks";
import { joinTxt } from "../src/domain/dns";
import { api, loginAs } from "./helpers";

const D = "example.test";
type Zone = Record<string, string[]>; // "name TYPE" -> data
const TYPES: Record<string, number> = { MX: 15, TXT: 16, SOA: 6 };

/** A fake DNS-over-HTTPS resolver (and web server for MTA-STS policies and BIMI logos). */
function fakeNet(zone: Zone, opts: { ad?: boolean; pages?: Record<string, string>; failDns?: boolean } = {}) {
  const calls: string[] = [];
  const fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.toString());
    if (url.hostname === "cloudflare-dns.com") {
      if (opts.failDns) return new Response("down", { status: 502 });
      const name = url.searchParams.get("name")!;
      const type = url.searchParams.get("type")!;
      const data = zone[`${name} ${type}`] ?? [];
      return Response.json({ Status: 0, AD: opts.ad ?? false, Answer: data.map((d) => ({ name, type: TYPES[type], TTL: 300, data: d })) });
    }
    const page = opts.pages?.[url.toString()];
    return page === undefined ? new Response("nope", { status: 404 }) : new Response(page);
  };
  return { calls, fetch };
}

const q = (s: string) => `"${s}"`;
const CF_MX = [`10 route1.mx.cloudflare.net.`, `20 route2.mx.cloudflare.net.`, `30 route3.mx.cloudflare.net.`];

async function dkimKey(bits = 2048): Promise<string> {
  const k = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: bits, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", k.publicKey)) as ArrayBuffer);
  return btoa(String.fromCharCode(...spki));
}

async function goodZone(): Promise<Zone> {
  const p = await dkimKey();
  return {
    [`${D} MX`]: CF_MX,
    [`${D} TXT`]: [q("v=spf1 include:_spf.mx.cloudflare.net ~all"), q("google-site-verification=abc")],
    // DKIM keys arrive split into 255-byte strings.
    [`resend._domainkey.${D} TXT`]: [`"p=${p.slice(0, 200)}" "${p.slice(200)}"`],
    [`_dmarc.${D} TXT`]: [q("v=DMARC1; p=reject; rua=mailto:d@example.test")],
    [`send.${D} MX`]: ["10 feedback-smtp.eu-west-1.amazonses.com."],
    [`send.${D} TXT`]: [q("v=spf1 include:amazonses.com ~all")],
    [`_spf.mx.cloudflare.net TXT`]: [q("v=spf1 ip4:104.30.0.0/19 ~all")],
    [`_mta-sts.${D} TXT`]: [q("v=STSv1; id=20261211")],
    [`_smtp._tls.${D} TXT`]: [q(`v=TLSRPTv1; rua=mailto:tls@${D}`)],
    [`default._bimi.${D} TXT`]: [q(`v=BIMI1; l=https://${D}/logo.svg`)],
  };
}
const goodPages = {
  [`https://mta-sts.${D}/.well-known/mta-sts.txt`]: "version: STSv1\nmode: enforce\nmx: *.mx.cloudflare.net\nmax_age: 604800\n",
  [`https://${D}/logo.svg`]: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
};

const run = (zone: Zone, opts: Parameters<typeof fakeNet>[1] = {}, sending = true) =>
  domainReport({ DOMAIN: D, RESEND_API_KEY: sending ? "re_x" : undefined }, { fetch: fakeNet(zone, opts).fetch, now: 1 });
const by = (r: DomainReport, id: DomainCheck["id"]) => r.checks.find((c) => c.id === id)!;

describe("domain checks", () => {
  it("passes a fully set-up domain", async () => {
    const r = await run(await goodZone(), { ad: true, pages: goodPages });
    for (const c of r.checks) expect([c.id, c.status, c.summary]).toEqual([c.id, "pass", c.summary]);
    expect(by(r, "dkim").summary).toContain("2048-bit");
    expect(by(r, "spf").summary).toContain("1 of 10");
  });

  it("guides a bare domain: required checks fail, optional ones are info", async () => {
    const r = await run({}, {}, false);
    expect(by(r, "mx").status).toBe("fail");
    expect(by(r, "mx").fix!.records.map((x) => x.value)).toEqual(["route1.mx.cloudflare.net", "route2.mx.cloudflare.net", "route3.mx.cloudflare.net"]);
    expect(by(r, "spf").status).toBe("fail");
    expect(by(r, "spf").fix!.records[0]).toMatchObject({ type: "TXT", name: D, value: "v=spf1 include:_spf.mx.cloudflare.net ~all" });
    expect(by(r, "dmarc").status).toBe("fail");
    // Without DKIM, start DMARC in monitor mode.
    expect(by(r, "dmarc").fix!.records[0]).toMatchObject({ name: `_dmarc.${D}`, value: `v=DMARC1; p=none; rua=mailto:dmarc-reports@${D}` });
    for (const id of ["dkim", "return_path", "dnssec", "mta_sts", "tls_rpt", "bimi"] as const) expect(by(r, id).status).toBe("info");
  });

  it("fails DKIM and the return path when sending is on but Resend's records are missing", async () => {
    const z = await goodZone();
    delete z[`resend._domainkey.${D} TXT`];
    delete z[`send.${D} MX`];
    const r = await run(z, { pages: goodPages });
    expect(by(r, "dkim").status).toBe("fail");
    expect(by(r, "dkim").fix!.steps.join(" ")).toContain(`npx slopmail@latest ${D}`);
    expect(by(r, "return_path").status).toBe("fail");
    expect(by(r, "return_path").fix!.records).toEqual([{ type: "MX", name: `send.${D}`, value: "feedback-smtp.us-east-1.amazonses.com", priority: 10, auto: true }]);
  });

  it("flags a damaged DKIM key", async () => {
    const z = await goodZone();
    z[`resend._domainkey.${D} TXT`] = [q("p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ")];
    expect(by(await run(z, { pages: goodPages }), "dkim").status).toBe("fail");
  });

  it("catches SPF mistakes", async () => {
    const z = await goodZone();
    z[`${D} TXT`] = [q("v=spf1 +all")];
    let s = by(await run(z, { pages: goodPages }), "spf");
    expect(s.status).toBe("fail");
    expect(s.fix!.records[0]!.value).toBe("v=spf1 include:_spf.mx.cloudflare.net ~all");

    z[`${D} TXT`] = [q("v=spf1 include:_spf.mx.cloudflare.net ~all"), q("v=spf1 include:mailgun.org -all")];
    s = by(await run(z, { pages: goodPages }), "spf");
    expect(s.status).toBe("fail");
    expect(s.summary).toContain("2 SPF records");
    expect(s.fix!.records[0]!.value).toBe("v=spf1 include:_spf.mx.cloudflare.net include:mailgun.org -all");

    z[`${D} TXT`] = [q("v=spf1 include:gone.test ~all")];
    s = by(await run(z, { pages: goodPages }), "spf");
    expect(s.status).toBe("fail");
    expect(s.summary).toContain("gone.test");
  });

  it("counts SPF lookups through includes", async () => {
    const z = await goodZone();
    const incs = Array.from({ length: 6 }, (_, i) => `i${i}.test`);
    z[`${D} TXT`] = [q(`v=spf1 include:_spf.mx.cloudflare.net ${incs.map((i) => `include:${i}`).join(" ")} ~all`)];
    for (const i of incs) z[`${i} TXT`] = [q("v=spf1 a mx ~all")];
    const s = by(await run(z, { pages: goodPages }), "spf");
    expect(s.status).toBe("fail");
    expect(s.summary).toContain("19 DNS lookups");
  });

  it("warns on monitor-only DMARC and suggests the enforced record", async () => {
    const z = await goodZone();
    z[`_dmarc.${D} TXT`] = [q("v=DMARC1; p=none; pct=50; rua=mailto:d@example.test")];
    const r = await run(z, { pages: goodPages });
    expect(by(r, "dmarc").status).toBe("warn");
    expect(by(r, "dmarc").fix!.records[0]!.value).toBe("v=DMARC1; p=quarantine; rua=mailto:d@example.test");
    // BIMI needs DMARC enforced.
    expect(by(r, "bimi").status).toBe("warn");
  });

  it("finds MX records that send mail somewhere else", async () => {
    const z = await goodZone();
    z[`${D} MX`] = ["5 mx.other.test.", ...CF_MX];
    const m = by(await run(z, { pages: goodPages }), "mx");
    expect(m.status).toBe("fail");
    expect(m.summary).toContain("mx.other.test");
  });

  it("fails MTA-STS when the policy can't be loaded or misses the MX hosts", async () => {
    const z = await goodZone();
    expect(by(await run(z, { pages: { ...goodPages, [`https://mta-sts.${D}/.well-known/mta-sts.txt`]: undefined as unknown as string } }), "mta_sts").status).toBe("fail");
    const pages = { ...goodPages, [`https://mta-sts.${D}/.well-known/mta-sts.txt`]: "version: STSv1\nmode: enforce\nmx: mx.old.test\nmax_age: 86400\n" };
    expect(by(await run(z, { pages }), "mta_sts").status).toBe("fail");
  });

  it("reports a lookup failure per check instead of failing the page", async () => {
    const r = await run({}, { failDns: true });
    expect(r.checks).toHaveLength(9);
    expect(by(r, "mx").status).toBe("warn");
    expect(by(r, "mx").summary).toContain("Couldn't check");
  });
});

describe("helpers", () => {
  it("joins TXT strings", () => expect(joinTxt('"v=spf1 a" " -all"')).toBe("v=spf1 a -all"));
  it("sets a DMARC policy keeping other tags", () => {
    expect(withPolicy("v=DMARC1; p=none; rua=mailto:x@y", "reject")).toBe("v=DMARC1; p=reject; rua=mailto:x@y");
    expect(withPolicy("v=DMARC1; rua=mailto:x@y", "quarantine")).toBe("v=DMARC1; p=quarantine; rua=mailto:x@y");
  });
  it("keeps redirect= SPF records valid", () => expect(suggestSpf(["v=spf1 redirect=_spf.x.test"])).toBe("v=spf1 include:_spf.mx.cloudflare.net redirect=_spf.x.test"));
  it("matches MTA-STS mx patterns", () => {
    expect(policyCovers("mx: *.mx.cloudflare.net", ["route1.mx.cloudflare.net", "a.b.mx.cloudflare.net"])).toEqual(["a.b.mx.cloudflare.net"]);
  });
});

describe("GET /api/domain", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("needs a session and returns the report", async () => {
    vi.stubGlobal("fetch", fakeNet(await goodZone(), { ad: true, pages: goodPages }).fetch);
    expect((await api("/api/domain")).status).toBe(401);
    const res = await api("/api/domain", { cookie: await loginAs() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DomainReport;
    expect(body.domain).toBe(env.DOMAIN.toLowerCase());
    expect(body.checks.map((c) => c.id)).toEqual(["mx", "spf", "dkim", "dmarc", "return_path", "dnssec", "mta_sts", "tls_rpt", "bimi"]);
  });
});
