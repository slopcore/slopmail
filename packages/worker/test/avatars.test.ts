import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addressHash, avatarUrl, isDomain, lookupDomains, senderFace } from "../src/avatars/domain";
import { sniff } from "../src/avatars/lookup";
import { handleEmail } from "../src/ingest/handler";
import { parseForIndex } from "../src/ingest/parse";
import * as notify from "../src/push/notify";
import { api, fakeEmail, loginAs } from "./helpers";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 4, 5, 6]);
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
  await env.MAIL.delete(`avatars/people/${await addressHash("a@shop.example")}`);
  await env.MAIL.delete(`avatars/people/${await addressHash("pal@gmail.com")}`);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("logo rules", () => {
  it("needs an incoming, authenticated, non-spam message from someone else's domain", () => {
    expect(senderFace(pass, "me.test")).toEqual({ address: "a@shop.example", domain: "shop.example" });
    expect(senderFace({ ...pass, auth: { dmarc: "fail" } }, "me.test")).toBeNull();
    expect(senderFace({ ...pass, auth: null }, "me.test")).toBeNull();
    expect(senderFace({ ...pass, spam: true }, "me.test")).toBeNull();
    expect(senderFace({ ...pass, direction: "out" }, "me.test")).toBeNull();
    expect(senderFace({ ...pass, fromAddr: "x@me.test" }, "me.test")).toBeNull();
  });
  it("gives mailbox-provider senders a Gravatar only", () =>
    expect(senderFace({ ...pass, fromAddr: "Pal@Gmail.com" }, "me.test")).toEqual({ address: "pal@gmail.com", domain: null }));
  it("hashes the address as Gravatar does", async () => {
    // Gravatar's documented example: SHA-256 of "myemailaddress@example.com".
    expect(await addressHash(" MyEmailAddress@example.com ")).toBe("84059b07d4be67b806386c0aad8070a23f18836bbaae342275dc0a83414c32ee");
  });
  it("builds the picture URL from the address hash and domain", async () => {
    const h = await addressHash("a@shop.example");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(await avatarUrl({ address: "a@shop.example", domain: "shop.example" })).toBe(`/api/avatars/${h}?domain=shop.example`);
    expect(await avatarUrl({ address: "a@shop.example", domain: null })).toBe(`/api/avatars/${h}`);
    expect(await avatarUrl(null)).toBeNull();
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

describe("picture storage", () => {
  const url = async (address = "a@shop.example", domain: string | null = "shop.example") =>
    `/api/avatars/${await addressHash(address)}${domain ? `?domain=${domain}` : ""}`;
  const get = async (path?: string) => api(path ?? (await url()), { cookie: await loginAs() });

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
  it("doesn't ask Gravatar when the domain has a logo", async () => {
    const web = stubWeb();
    await deliver(eml([cf("pass")]));
    expect(web.mock.calls.map(([u]) => String(u)).some((u) => u.includes("gravatar"))).toBe(false);
  });
  it("falls back to the sender's Gravatar when the domain has no logo", async () => {
    const hash = await addressHash("a@shop.example");
    const web = vi.fn(async (input: RequestInfo | URL) =>
      String(input) === `https://gravatar.com/avatar/${hash}?s=128&d=404&r=g` ? new Response(JPEG) : new Response(null, { status: 404 }),
    );
    vi.stubGlobal("fetch", web);
    await deliver(eml([cf("pass")]));
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toBe("image/jpeg");
  });
  it("gives a mailbox-provider sender their Gravatar, asking nothing of the provider", async () => {
    const hash = await addressHash("pal@gmail.com");
    const web = vi.fn(async (input: RequestInfo | URL) =>
      String(input).startsWith(`https://gravatar.com/avatar/${hash}?`) ? new Response(JPEG) : new Response(null, { status: 404 }),
    );
    vi.stubGlobal("fetch", web);
    await deliver(eml([cf("pass", "gmail.com")], "Pal <pal@gmail.com>"));
    expect(web).toHaveBeenCalledTimes(1);
    const r = await get(await url("pal@gmail.com", null));
    expect(r.status).toBe(200);
  });
  it("viewing never fetches", async () => {
    const web = stubWeb();
    const unknown = await get();
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("Cache-Control")).toBe("no-store");
    expect(web).not.toHaveBeenCalled();
  });
  it("waits for the Gravatar lookup when the domain has no logo", async () => {
    await env.MAIL.put("avatars/shop.example", new ArrayBuffer(0));
    const r = await get();
    expect(r.status).toBe(404);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
  });
  it("lets the browser remember that a sender has none", async () => {
    await env.MAIL.put("avatars/shop.example", new ArrayBuffer(0));
    await env.MAIL.put(`avatars/people/${await addressHash("a@shop.example")}`, new ArrayBuffer(0));
    const r = await get();
    expect(r.status).toBe(404);
    expect(r.headers.get("Cache-Control")).toContain("max-age");
  });
  it("rejects anything but a hash and a hostname", async () => {
    expect((await get("/api/avatars/shop.example")).status).toBe(400);
    expect((await get(`/api/avatars/${"a".repeat(64)}?domain=127.0.0.1`)).status).toBe(400);
  });
  it("needs a session", async () => expect((await api(await url())).status).toBe(401));
});
