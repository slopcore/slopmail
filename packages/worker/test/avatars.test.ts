import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDomain, logoDomain, lookupDomains } from "../src/avatars/domain";
import { sniff } from "../src/avatars/lookup";
import { handleEmail } from "../src/ingest/handler";
import { parseForIndex } from "../src/ingest/parse";
import * as notify from "../src/push/notify";
import { api, fakeEmail, loginAs } from "./helpers";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const pass = { direction: "in", fromAddr: "a@shop.example", spam: false, auth: { dmarc: "pass" } };

const eml = (headers: string[], from = "Shop <a@shop.example>") =>
  [...headers, `From: ${from}`, "To: me@example.test", "Subject: s", `Message-ID: <${crypto.randomUUID()}@x>`, "", "x"].join("\r\n");
const cf = (dmarc: string, domain = "shop.example") =>
  `Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=${dmarc} header.from=${domain}`;
const authOf = async (raw: string) => (await parseForIndex(new TextEncoder().encode(raw).buffer as ArrayBuffer, 1 << 20)).auth;

async function deliver(raw: string) {
  const ctx = createExecutionContext();
  await handleEmail(fakeEmail(raw), env, ctx);
  await waitOnExecutionContext(ctx);
}

/** Answers the website icon URL; DNS and everything else finds nothing. */
function stubWeb() {
  const fetched = vi.fn(async (input: RequestInfo | URL) =>
    String(input) === "https://shop.example/apple-touch-icon.png" ? new Response(PNG) : new Response(null, { status: 404 }),
  );
  vi.stubGlobal("fetch", fetched);
  return fetched;
}

beforeEach(async () => {
  vi.spyOn(notify, "notifyAll").mockResolvedValue(undefined);
  await env.MAIL.delete("avatars/shop.example");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("logo rules", () => {
  it("needs an incoming, authenticated, non-spam message from a company domain", () => {
    expect(logoDomain(pass, "me.test")).toBe("shop.example");
    expect(logoDomain({ ...pass, auth: { dmarc: "fail" } }, "me.test")).toBeNull();
    expect(logoDomain({ ...pass, auth: null }, "me.test")).toBeNull();
    expect(logoDomain({ ...pass, spam: true }, "me.test")).toBeNull();
    expect(logoDomain({ ...pass, direction: "out" }, "me.test")).toBeNull();
    expect(logoDomain({ ...pass, fromAddr: "pal@gmail.com" }, "me.test")).toBeNull();
    expect(logoDomain({ ...pass, fromAddr: "x@me.test" }, "me.test")).toBeNull();
  });
  it("accepts hostnames only", () => {
    for (const bad of ["127.0.0.1", "localhost", "a.com:8080", "a.com/x", "-a.com", "a..com"]) expect(isDomain(bad), bad).toBe(false);
  });
  it("also tries the parent domain", () => {
    expect(lookupDomains("mail.shop.example")).toEqual(["mail.shop.example", "shop.example"]);
    expect(lookupDomains("shop.co.uk")).toEqual(["shop.co.uk"]);
  });
  it("recognises images by content, not by name", () => {
    expect(sniff(PNG.buffer)).toBe("image/png");
    expect(sniff(new TextEncoder().encode("<!doctype html><svg></svg>").buffer as ArrayBuffer)).toBeNull();
  });
});

describe("trusted authentication results", () => {
  it("ignores a result that doesn't carry Cloudflare's id", async () =>
    expect((await authOf(eml(["Authentication-Results: mx.evil.example; dmarc=pass"]))).dmarc).toBe("none"));
  it("ignores a sender's copy below Cloudflare's", async () =>
    expect((await authOf(eml([cf("fail"), cf("pass")]))).dmarc).toBe("fail"));
  it("ignores text inside comments and quotes", async () =>
    expect(
      (await authOf(eml(['Authentication-Results: mx.cloudflare.net; spf=pass (x; dmarc=pass) smtp.mailfrom="; dmarc=pass"@x']))).dmarc,
    ).toBe("none"));
  it("ignores a forged result below the sender's own headers", async () =>
    expect((await authOf(["Message-ID: <f@x>", cf("pass"), "From: Shop <a@shop.example>", "", "x"].join("\r\n"))).dmarc).toBe("none"));
  it("ignores a forged result after Cloudflare's block when Cloudflare added none", async () =>
    expect(
      (await authOf(eml(["Received: from x by mx.cloudflare.net", "X-CF-SpamH-Score: 1", cf("pass"), "ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass"]))).dmarc,
    ).toBe("none"));
  it("reads Cloudflare's block as it arrives on real mail", async () =>
    expect(
      (
        await authOf(
          eml([
            "Received: from x by cloudflare-email.net",
            "ARC-Seal: i=1; d=cloudflare-email.net",
            "ARC-Message-Signature: i=1; d=cloudflare-email.net",
            "ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass header.from=shop.example",
            "Received-SPF: pass (mx.cloudflare.net: x)",
            cf("pass"),
            "X-CF-SpamH-Score: 1",
            cf("fail"),
          ]),
        )
      ).dmarc,
    ).toBe("pass"));
  it("rejects a pass for a different domain from the one shown", async () =>
    expect((await authOf(eml([cf("pass", "other.example")]))).dmarc).toBe("none"));
});

describe("logo storage", () => {
  const get = async () => api("/api/avatars/shop.example", { cookie: await loginAs() });

  it("is fetched at delivery and served from R2 as an inert image", async () => {
    const web = stubWeb();
    await deliver(eml([cf("pass")]));
    web.mockClear();
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toBe("image/png");
    expect(r.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(PNG);
    await deliver(eml([cf("pass")]));
    expect(web).not.toHaveBeenCalled(); // neither viewing nor a second message looks it up again
  });
  it("is not looked up for unauthenticated mail", async () => {
    const web = stubWeb();
    await deliver(eml([cf("fail")]));
    expect(web).not.toHaveBeenCalled();
  });
  it("viewing never fetches", async () => {
    const web = stubWeb();
    const unknown = await get();
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("Cache-Control")).toBe("no-store");
    expect(web).not.toHaveBeenCalled();
  });
  it("lets the browser remember that a domain has none", async () => {
    await env.MAIL.put("avatars/shop.example", new ArrayBuffer(0));
    const r = await get();
    expect(r.status).toBe(404);
    expect(r.headers.get("Cache-Control")).toContain("max-age");
  });
  it("needs a session", async () => expect((await api("/api/avatars/shop.example")).status).toBe(401));
});
