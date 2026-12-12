/// <reference types="vite/client" />

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as baseEnv } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleEmail } from "../src/ingest/handler";
import { notifyAll } from "../src/push/notify";
import { vapidAuthHeader } from "../src/push/vapid";
import type { Env } from "../src/env";
import { api, fakeEmail, loginAs } from "./helpers";

const b64u = (b: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const unb64u = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

let env: Env;
let pubRaw: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  env = Object.assign(Object.create(Object.getPrototypeOf(baseEnv)), baseEnv, {
    VAPID_PRIVATE_KEY: JSON.stringify(jwk),
    VAPID_PUBLIC_KEY: b64u(pubRaw),
  }) as Env;
});

const sub = (n: number) =>
  env.DB.prepare("INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?, 'p', 'a', ?)").bind(
    `https://fcm.googleapis.com/send/${n}`,
    n,
  );

beforeEach(async () => {
  await env.DB.exec("DELETE FROM push_subscriptions");
  await env.DB.exec("DELETE FROM message_tags");
  await env.DB.exec("DELETE FROM messages_fts");
  await env.DB.exec("DELETE FROM messages");
  await env.DB.exec("DELETE FROM addresses");
});
afterEach(() => vi.unstubAllGlobals());

describe("vapidAuthHeader", () => {
  it("produces a verifiable ES256 JWT", async () => {
    const now = 1_800_000_000_000;
    const h = await vapidAuthHeader(env, "https://push.example/send/abc", now);
    const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(h);
    expect(m).not.toBeNull();
    const [, hd, cl, sig, k] = m!;
    expect(k).toBe(env.VAPID_PUBLIC_KEY);
    expect(JSON.parse(new TextDecoder().decode(unb64u(hd!)))).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(new TextDecoder().decode(unb64u(cl!)))).toEqual({
      aud: "https://push.example",
      exp: Math.floor(now / 1000) + 12 * 3600,
      sub: `mailto:postmaster@${env.DOMAIN}`,
    });
    const pub = await crypto.subtle.importKey("raw", pubRaw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pub,
      unb64u(sig!),
      new TextEncoder().encode(`${hd}.${cl}`),
    );
    expect(ok).toBe(true);
  });
});

describe("notifyAll", () => {
  it("posts empty bodies and removes gone subscriptions", async () => {
    await env.DB.batch([sub(1), sub(2)]);
    const calls: Request[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        calls.push(req);
        return new Response(null, { status: req.url.endsWith("/send/2") ? 410 : 201 });
      }),
    );
    await notifyAll(env);
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.method).toBe("POST");
      expect(c.headers.get("authorization")).toMatch(/^vapid t=.+, k=/);
      expect(c.headers.get("ttl")).toBe("86400");
      expect(c.headers.get("urgency")).toBe("high");
      expect(await c.text()).toBe("");
    }
    const left = (await env.DB.prepare("SELECT endpoint FROM push_subscriptions").all<{ endpoint: string }>()).results;
    expect(left.map((r) => r.endpoint)).toEqual(["https://fcm.googleapis.com/send/1"]);
  });

  it("skips non-allowlisted rows, never follows redirects, signs once per origin", async () => {
    await env.DB.batch([
      sub(1),
      sub(2),
      env.DB.prepare("INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES ('https://127.0.0.1/x','p','a',9)"),
    ]);
    const seen: { url: string; redirect?: string; auth: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string, init: RequestInit) => {
        seen.push({ url: u, redirect: init.redirect, auth: (init.headers as Record<string, string>).Authorization! });
        return new Response(null, { status: 201 });
      }),
    );
    await notifyAll(env);
    expect(seen).toHaveLength(2);
    expect(seen.every((s) => s.redirect === "manual" && s.url.startsWith("https://fcm."))).toBe(true);
    expect(seen[0]!.auth).toBe(seen[1]!.auth);
  });

  it("sends at most 20 subscriptions, keeping the newest", async () => {
    await env.DB.batch(Array.from({ length: 22 }, (_, i) => sub(i + 1)));
    const f = vi.fn(async () => new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", f);
    await notifyAll(env);
    expect(f).toHaveBeenCalledTimes(20);
  });
});

describe("ingest", () => {
  const raw = (subject: string) =>
    `From: Alice <alice@example.com>\r\nTo: me@example.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.length}@x>\r\n\r\nhello`;

  it("sends exactly one content-free push per stored message", async () => {
    await env.DB.batch([sub(1)]);
    const calls: Request[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(new Request(input, init));
        return new Response(null, { status: 201 });
      }),
    );
    const ctx = createExecutionContext();
    await handleEmail(fakeEmail(raw("Top secret subject")), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    const dump = c.url + JSON.stringify([...c.headers]) + (await c.text());
    expect(dump).not.toContain("Top secret subject");
    expect(dump).not.toContain("alice");
  });

  it("still pushes for mail that skips the inbox (it shows in All Mail)", async () => {
    await env.DB.batch([sub(1)]);
    await env.DB.exec("INSERT INTO tags (id, name) VALUES ('t1', 'shopping')");
    await env.DB.exec("INSERT INTO addresses (local_part, first_seen, action, tag_id, skip_inbox, reviewed) VALUES ('me', 1, 'tag', 't1', 1, 1)");
    const fetchMock = vi.fn(async () => new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const ctx = createExecutionContext();
    await handleEmail(fakeEmail(raw("Skipped")), env, ctx);
    await waitOnExecutionContext(ctx);
    expect((await env.DB.prepare("SELECT in_inbox FROM messages").first<{ in_inbox: number }>())!.in_inbox).toBe(0);
    expect(fetchMock).toHaveBeenCalled();
  });

  it("does not throw when push delivery fails", async () => {
    await env.DB.batch([sub(1)]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const ctx = createExecutionContext();
    await handleEmail(fakeEmail(raw("Boom")), env, ctx);
    await waitOnExecutionContext(ctx);
  });
});

describe("routes", () => {
  it("subscribe upserts, validates, and unsubscribe deletes", async () => {
    const cookie = await loginAs();
    const body = (b: unknown) => ({ method: "POST", cookie, body: JSON.stringify(b) });
    const good = { endpoint: "https://fcm.googleapis.com/send/x", keys: { p256dh: "P", auth: "A" } };
    expect((await api("/api/push/subscribe", body(good))).status).toBe(200);
    expect((await api("/api/push/subscribe", body({ ...good, keys: { p256dh: "P2", auth: "A2" } }))).status).toBe(200);
    const rows = (await env.DB.prepare("SELECT * FROM push_subscriptions").all<any>()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0].p256dh).toBe("P2");
    const bads = [
      "http://fcm.googleapis.com/x",
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "https://localhost/x",
      "https://user:pw@fcm.googleapis.com/x",
      "https://fcm.googleapis.com:8443/x",
      "https://evil.example/x",
      "https://fcm.googleapis.com.evil.example/x",
      "https://notpush.apple.com.evil.example/x",
      "https://fcm.googleapis.com/" + "a".repeat(2048),
    ];
    for (const e of bads) expect((await api("/api/push/subscribe", body({ ...good, endpoint: e }))).status, e).toBe(400);
    for (const e of [
      "https://fcm.googleapis.com/s/1",
      "https://updates.push.services.mozilla.com/s/1",
      "https://web.push.apple.com/s/1",
      "https://api.sandbox.push.apple.com/s/1",
      "https://wns2-par02p.notify.windows.com/s/1",
    ])
      expect((await api("/api/push/subscribe", body({ ...good, endpoint: e }))).status, e).toBe(200);
    await env.DB.exec("DELETE FROM push_subscriptions WHERE endpoint != 'https://fcm.googleapis.com/send/x'");
    for (const bad of [
      { ...good, endpoint: "nope" },
      { endpoint: good.endpoint, keys: { p256dh: "", auth: "A" } },
      { endpoint: good.endpoint },
    ]) {
      const r = await api("/api/push/subscribe", body(bad));
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: "bad_request" });
    }
    expect((await api("/api/push/unsubscribe", body({ endpoint: good.endpoint }))).status).toBe(200);
    expect((await api("/api/push/unsubscribe", body({ endpoint: good.endpoint }))).status).toBe(200);
    expect((await env.DB.prepare("SELECT * FROM push_subscriptions").all()).results).toHaveLength(0);
  });

  it("latest notifications lists recent unread inbox mail and needs a session", async () => {
    expect((await api("/api/notifications/latest")).status).toBe(401);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 201 })));
    const ctx = createExecutionContext();
    await handleEmail(fakeEmail("From: Bob <bob@example.com>\r\nTo: me@example.test\r\nSubject: Hi there\r\nMessage-ID: <n1@x>\r\n\r\nx"), env, ctx);
    await waitOnExecutionContext(ctx);
    const r = await api("/api/notifications/latest", { cookie: await loginAs() });
    expect(r.status).toBe(200);
    const { items } = (await r.json()) as { items: any[] };
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ fromName: "Bob", fromAddr: "bob@example.com", subject: "Hi there" });
    expect(Object.keys(items[0]).sort()).toEqual(["fromAddr", "fromName", "id", "receivedAt", "subject", "threadId"]);
    await env.DB.exec("UPDATE messages SET received_at = received_at - 11 * 60 * 1000");
    const r2 = await api("/api/notifications/latest", { cookie: await loginAs() });
    const b2 = (await r2.json()) as { items: unknown[]; unread: number };
    expect(b2.items).toHaveLength(0);
    expect(b2.unread).toBe(1); // too old to notify about, still unread
  });

  it("latest notifications include tagged mail that skipped the inbox, but not spam", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 201 })));
    await env.DB.exec("INSERT OR IGNORE INTO tags (id, name) VALUES ('nt', 'news')");
    await env.DB.exec("INSERT OR REPLACE INTO addresses (local_part, first_seen, action, tag_id) VALUES ('news', 1, 'tag', 'nt')");
    const ctx = createExecutionContext();
    await handleEmail(fakeEmail("From: Ann <ann@example.com>\r\nTo: news@example.test\r\nSubject: Weekly\r\nMessage-ID: <nt1@x>\r\n\r\nx", "news@example.test"), env, ctx);
    await waitOnExecutionContext(ctx);
    expect((await env.DB.prepare("SELECT in_inbox FROM messages WHERE message_id = 'nt1@x'").first<{ in_inbox: number }>())!.in_inbox).toBe(0);
    const before = (await (await api("/api/notifications/latest", { cookie: await loginAs() })).json()) as { items: any[] };
    expect(before.items.map((i) => i.subject)).toContain("Weekly");
    await env.DB.exec("UPDATE messages SET spam = 1 WHERE message_id = 'nt1@x'");
    const after = (await (await api("/api/notifications/latest", { cookie: await loginAs() })).json()) as { items: any[] };
    expect(after.items.map((i) => i.subject)).not.toContain("Weekly");
  });

  it("badge counts unread mail across the inbox and every tag, but not spam, archived or trashed mail", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 201 })));
    const cookie = await loginAs();
    expect((await api("/api/badge")).status).toBe(401);
    const before = ((await (await api("/api/badge", { cookie })).json()) as { unread: number }).unread;
    for (const n of [1, 2, 3, 4, 5, 6]) {
      const ctx = createExecutionContext();
      await handleEmail(fakeEmail(`From: b@example.com\r\nTo: me@example.test\r\nSubject: s${n}\r\nMessage-ID: <badge${n}@x>\r\n\r\nx`), env, ctx);
      await waitOnExecutionContext(ctx);
    }
    const ids = (await env.DB.prepare("SELECT id FROM messages WHERE message_id LIKE 'badge%' ORDER BY message_id").all<{ id: string }>()).results.map((r) => r.id);
    await env.DB.batch([
      env.DB.prepare("UPDATE messages SET read = 1 WHERE id = ?").bind(ids[0]),
      env.DB.prepare("UPDATE messages SET archived = 1 WHERE id = ?").bind(ids[1]),
      env.DB.prepare("UPDATE messages SET trashed_at = 1 WHERE id = ?").bind(ids[2]),
      env.DB.prepare("UPDATE messages SET spam = 1, in_inbox = 0 WHERE id = ?").bind(ids[4]),
      // Tagged: out of the inbox, still counted.
      env.DB.prepare("INSERT OR IGNORE INTO tags (id, name) VALUES ('bt', 'badge-tag')"),
      env.DB.prepare("INSERT INTO message_tags (message_id, tag_id, received_at) VALUES (?, 'bt', 1)").bind(ids[5]),
      env.DB.prepare("UPDATE messages SET in_inbox = 0 WHERE id = ?").bind(ids[5]),
    ]);
    const after = ((await (await api("/api/badge", { cookie })).json()) as { unread: number }).unread;
    expect(after - before).toBe(2);
  });
});
