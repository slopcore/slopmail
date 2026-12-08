import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, loginAs } from "./helpers";
import { mail, deliver, resetAll } from "./seed";

interface Call { url: string; headers: Headers; body: any }
let calls: Call[] = [];
let resendStatus = 200;
let resendBody: unknown = { id: "re_1" };
const realFetch = globalThis.fetch;
const e = env as unknown as { RESEND_API_KEY?: string };
let cookie: string;

beforeEach(async () => {
  await resetAll();
  await env.DB.exec("DELETE FROM uploads");
  calls = [];
  resendStatus = 200;
  resendBody = { id: "re_1" };
  e.RESEND_API_KEY = "re_test";
  cookie = await loginAs();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.resend.com/")) {
      calls.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(resendBody), { status: resendStatus });
    }
    return realFetch(input as any, init);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete e.RESEND_API_KEY;
  vi.useRealTimers();
});

const post = (body: unknown) => api("/api/send", { method: "POST", cookie, body: JSON.stringify(body) });
const upload = (bytes: Uint8Array, name = "a b.txt") =>
  api("/api/uploads", { method: "PUT", cookie, headers: { "X-Filename": encodeURIComponent(name), "Content-Type": "text/plain", "Content-Length": String(bytes.byteLength) }, body: bytes as unknown as BodyInit });
const base = { fromLocal: "Me", to: ["bob@example.com"], subject: "Hi", text: "hello" };
const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first<{ n: number }>())!.n;

describe("send", () => {
  it("records recipients", async () => {
    await env.DB.exec("DELETE FROM sent_recipients");
    const res = await post({ ...base, to: ["Anna@Shop.com"], cc: ["b@x.io"], bcc: ["c@y.io"] });
    expect(res.status).toBe(200);
    const rows = (await env.DB.prepare("SELECT address FROM sent_recipients ORDER BY address").all<{ address: string }>()).results.map((r) => r.address);
    expect(rows).toEqual(["anna@shop.com", "b@x.io", "c@y.io"]);
  });

  it("409 when sending disabled", async () => {
    delete e.RESEND_API_KEY;
    expect((await post(base)).status).toBe(409);
  });

  it("sends with attachment by signed URL", async () => {
    const up = await upload(new Uint8Array([1, 2, 3]));
    expect(up.status).toBe(200);
    const u = (await up.json()) as { id: string; filename: string; size: number };
    expect(u).toMatchObject({ filename: "a b.txt", size: 3 });
    const res = await post({ ...base, fromName: "Me Me", uploadIds: [u.id] });
    expect(res.status).toBe(200);
    const { id, threadId } = (await res.json()) as { id: string; threadId: string };
    expect(threadId).toBeTruthy();
    const c = calls[0]!;
    expect(c.headers.get("Idempotency-Key")).toBe(id);
    expect(c.headers.get("Authorization")).toBe("Bearer re_test");
    expect(c.body.from).toBe("Me Me <me@example.test>");
    expect(c.body.headers["Message-ID"]).toBe(`<${id}@example.test>`);
    expect(c.body.cc).toBeUndefined();
    const path: string = c.body.attachments[0].path;
    expect(path).toMatch(new RegExp(`^https://localhost/api/uploads/${u.id}/\\d+/[A-Za-z0-9_-]+$`));
    const get = await api(new URL(path).pathname);
    expect(get.status).toBe(200);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(get.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''a%20b.txt");
    const bad = path.slice(0, -2) + (path.endsWith("AA") ? "BB" : "AA");
    expect((await api(new URL(bad).pathname)).status).toBe(403);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 16 * 60 * 1000);
    expect((await api(new URL(path).pathname)).status).toBe(403);
    vi.useRealTimers();
    const m = await env.DB.prepare("SELECT * FROM messages WHERE id = ?").bind(id).first<any>();
    expect(m).toMatchObject({ direction: "out", r2_key: `sent/${id}.json`, read: 1, in_inbox: 0, has_attachments: 1, recipient_local: null });
    const up2 = await env.DB.prepare("SELECT message_id FROM uploads WHERE id = ?").bind(u.id).first<any>();
    expect(up2.message_id).toBe(id);
    // already attached -> 400
    expect((await post({ ...base, uploadIds: [u.id] })).status).toBe(400);
    expect((await post({ ...base, uploadIds: ["nope"] })).status).toBe(400);
  });

  it("reply threads onto original", async () => {
    await deliver(mail("o9", "Question"), "me@example.test");
    const orig = (await env.DB.prepare("SELECT id, thread_id FROM messages WHERE message_id = 'o9@example.com'").first<any>())!;
    const res = await post({ ...base, replyToMessageId: orig.id });
    const { threadId } = (await res.json()) as { threadId: string };
    expect(threadId).toBe(orig.thread_id);
    expect(calls[0]!.body.headers["In-Reply-To"]).toBe("<o9@example.com>");
    expect(calls[0]!.body.headers["References"]).toBe("<o9@example.com>");
    const t = (await (await api(`/api/threads/${threadId}`, { cookie })).json()) as { messages: unknown[] };
    expect(t.messages).toHaveLength(2);
    expect((await post({ ...base, replyToMessageId: "missing" })).status).toBe(404);
  });

  it("validates", async () => {
    expect((await post({ ...base, fromLocal: "a b" })).status).toBe(400);
    expect((await post({ ...base, to: [] })).status).toBe(400);
    expect((await post({ ...base, to: ["nope"] })).status).toBe(400);
    expect((await post({ ...base, subject: "a\r\nBcc: x" })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("502 on resend failure, nothing written", async () => {
    resendStatus = 422;
    resendBody = { message: "bad domain" };
    const res = await post(base);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "resend", status: 422, message: "bad domain" });
    expect(await count()).toBe(0);
    expect((await env.MAIL.list({ prefix: "sent/" })).objects).toHaveLength(0);
  });

  it("sent view and raw manifest", async () => {
    const { id, threadId } = (await (await post(base)).json()) as { id: string; threadId: string };
    const l = (await (await api("/api/threads?view=sent", { cookie })).json()) as { threads: { threadId: string }[] };
    expect(JSON.stringify(l)).toContain(threadId);
    const raw = await api(`/api/messages/${id}/raw`, { cookie });
    expect(raw.headers.get("content-type")).toBe("application/vnd.slopmail.sent+json");
    expect(await raw.json()).toMatchObject({ v: 1, id, messageId: `${id}@example.test`, to: ["bob@example.com"], inReplyTo: null, references: [] });
  });

  it("session-authenticated upload download", async () => {
    const up = await upload(new Uint8Array([9, 8, 7]), "it's (a) *file*.txt");
    const u = (await up.json()) as { id: string };
    expect((await api(`/api/uploads/${u.id}`)).status).toBe(401);
    const r = await api(`/api/uploads/${u.id}`, { cookie });
    expect(r.status).toBe(200);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array([9, 8, 7]));
    expect(r.headers.get("content-type")).toBe("text/plain");
    expect(r.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''it%27s%20%28a%29%20%2Afile%2A.txt");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await api("/api/uploads/unknown", { cookie })).status).toBe(404);
    // the signed public route also sets nosniff
    const path = new URL(await (await import("../src/api/routes/send")).signUploadUrl(env as any, u.id, Date.now())).pathname;
    expect((await api(path)).headers.get("x-content-type-options")).toBe("nosniff");
  });

  describe("idempotency and caps", () => {
    const CID = "01JABCDEFGHJKMNPQRSTVWXYZ0";
    const withEnv = (over: Record<string, unknown>) => Object.assign(Object.create(Object.getPrototypeOf(env)), env, over) as typeof env;
    const postWith = (e: typeof env, body: unknown) => api("/api/send", { method: "POST", cookie, body: JSON.stringify(body), env: e });

    it("retrying with the same clientId sends once and returns the same id", async () => {
      const r1 = await post({ ...base, clientId: CID });
      expect(await r1.json()).toMatchObject({ id: CID, stored: true });
      const j1 = { id: CID, ...(await env.DB.prepare("SELECT thread_id AS threadId FROM messages WHERE id = ?").bind(CID).first<any>()) };
      const r2 = await post({ ...base, clientId: CID });
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ id: CID, threadId: j1.threadId, stored: true });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.headers.get("Idempotency-Key")).toBe(CID);
      expect(await count()).toBe(1);
    });

    it("rejects a malformed clientId", async () => {
      expect((await post({ ...base, clientId: "not-a-ulid" })).status).toBe(400);
      expect((await post({ ...base, clientId: 5 })).status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("a D1 failure after Resend accepted gives 200 stored:false; the retry replays the key and stores", async () => {
      const failing = withEnv({ DB: new Proxy(env.DB, { get: (t, k) => (k === "batch" ? async () => { throw new Error("d1 down"); } : (t as any)[k].bind(t)) }) });
      const r = await postWith(failing, { ...base, clientId: CID });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ id: CID, stored: false });
      expect(await count()).toBe(0);
      // Retry: Resend recognises the replayed key. Both a 200 and a 409-idempotency answer count as sent.
      resendStatus = 409;
      resendBody = { name: "invalid_idempotent_request", message: "This idempotency key has already been used with a different payload." };
      const r2 = await post({ ...base, clientId: CID });
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ id: CID, stored: true });
      expect(calls).toHaveLength(2);
      expect(calls[1]!.headers.get("Idempotency-Key")).toBe(CID);
      expect(await count()).toBe(1);
    });

    it("a manifest write failure after Resend accepted also gives stored:false", async () => {
      const failing = withEnv({ MAIL: new Proxy(env.MAIL, { get: (t, k) => (k === "put" ? async () => { throw new Error("r2 down"); } : (t as any)[k].bind(t)) }) });
      const r = await postWith(failing, base);
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ stored: false });
      expect(await count()).toBe(0);
    });

    it("a replayed key answered 200 by Resend is stored", async () => {
      resendBody = { id: "re_same" };
      await postWith(withEnv({ DB: new Proxy(env.DB, { get: (t, k) => (k === "batch" ? async () => { throw new Error("x"); } : (t as any)[k].bind(t)) }) }), { ...base, clientId: CID });
      const r = await post({ ...base, clientId: CID });
      expect(await r.json()).toMatchObject({ id: CID, stored: true });
    });

    it("a 409 that is not about idempotency is still a 502", async () => {
      resendStatus = 409;
      resendBody = { message: "domain not verified" };
      expect((await post(base)).status).toBe(502);
      expect(await count()).toBe(0);
    });

    it("caps recipients at 50 and uploadIds at 19", async () => {
      const addrs = (n: number) => Array.from({ length: n }, (_, i) => `u${i}@example.com`);
      expect((await post({ ...base, to: addrs(50) })).status).toBe(200);
      expect((await post({ ...base, to: addrs(30), cc: addrs(20), bcc: ["z@example.com"] })).status).toBe(400);
      expect((await post({ ...base, to: addrs(51) })).status).toBe(400);
      const ups: string[] = [];
      for (let i = 0; i < 20; i++) ups.push(((await (await upload(new Uint8Array([i]), `f${i}`)).json()) as { id: string }).id);
      expect((await post({ ...base, uploadIds: ups })).status).toBe(400);
      expect((await post({ ...base, uploadIds: ups.slice(0, 19) })).status).toBe(200);
    });
  });

  it("upload limits", async () => {
    const noLen = await api("/api/uploads", {
      method: "PUT",
      cookie,
      headers: { "X-Filename": "x", "Content-Type": "text/plain" },
      body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } }),
      duplex: "half",
    } as RequestInit);
    expect(noLen.status).toBe(411);
    const big = await api("/api/uploads", {
      method: "PUT",
      cookie,
      headers: { "X-Filename": "x", "Content-Length": String(40 * 1024 * 1024 + 1) },
      body: new Uint8Array([1]),
    });
    expect(big.status).toBe(413);
    const noName = await api("/api/uploads", { method: "PUT", cookie, body: new Uint8Array([1]) });
    expect(noName.status).toBe(400);
  });
});
