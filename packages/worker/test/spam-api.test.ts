import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { api, loginAs } from "./helpers";
import { deliver, mail, resetAll } from "./seed";

let cookie: string;
beforeEach(async () => {
  await resetAll();
  await env.DB.exec("DELETE FROM spam_allow");
  await env.DB.exec("DELETE FROM spam_senders");
  await env.DB.exec("DELETE FROM sent_recipients");
  await env.DB.exec("UPDATE meta SET value = '1' WHERE key = 'spam_enabled'");
  await env.DB.exec("UPDATE meta SET value = '0.8' WHERE key = 'spam_threshold'");
  cookie = await loginAs();
});

const send = (method: string, path: string, body?: unknown) =>
  api(path, { method, cookie, body: body === undefined ? undefined : JSON.stringify(body) });
const idOf = async (mid: string) =>
  (await env.DB.prepare("SELECT id FROM messages WHERE message_id = ?").bind(`${mid}@example.com`).first<{ id: string }>())!.id;
const row = (id: string) =>
  env.DB.prepare("SELECT spam, in_inbox, archived FROM messages WHERE id = ?").bind(id).first<{ spam: number; in_inbox: number; archived: number }>();
const senders = (a: string) => env.DB.prepare("SELECT * FROM spam_senders WHERE address = ?").bind(a).first<any>();

async function spamMail(mid: string, to = "me@example.test", from = "Anna <anna@shop.com>"): Promise<string> {
  await deliver(mail(mid, mid, { from }), to);
  const id = await idOf(mid);
  await env.DB.prepare("UPDATE messages SET spam = 1, in_inbox = 0, spam_at = ? WHERE id = ?").bind(Date.now(), id).run();
  return id;
}

describe("spam actions", () => {
  it("requires a session", async () => {
    expect((await api("/api/spam/settings")).status).toBe(401);
    expect((await api("/api/spam/allow")).status).toBe(401);
  });

  it("not-spam returns mail to the inbox and counts it", async () => {
    const id = await spamMail("n1");
    const r = await send("POST", "/api/spam/not-spam", { ids: [id, "nope"] });
    expect(await r.json()).toEqual({ updated: 1 });
    expect(await row(id)).toMatchObject({ spam: 0, in_inbox: 1 });
    expect((await senders("anna@shop.com")).marked_not_spam).toBe(1);
    // already not spam: no-op
    expect(await (await send("POST", "/api/spam/not-spam", { ids: [id] })).json()).toEqual({ updated: 0 });
    expect((await senders("anna@shop.com")).marked_not_spam).toBe(1);
  });

  it("not-spam applies a tag + skip_inbox address rule", async () => {
    await env.DB.prepare("INSERT INTO tags (id, name) VALUES ('t1', 'Shops')").run();
    const id = await spamMail("n2", "shop@example.test");
    await env.DB.prepare("UPDATE addresses SET action = 'tag', tag_id = 't1', skip_inbox = 1 WHERE local_part = 'shop'").run();
    await send("POST", "/api/spam/not-spam", { ids: [id] });
    expect(await row(id)).toMatchObject({ spam: 0, in_inbox: 0 });
    const t = await env.DB.prepare("SELECT tag_id FROM message_tags WHERE message_id = ?").bind(id).all();
    expect(t.results.map((x: any) => x.tag_id)).toEqual(["t1"]);
  });

  it("mark moves inbound mail to spam and forgets the sender's trust", async () => {
    await deliver(mail("m1", "m1", { from: "Anna <anna@shop.com>" }), "me@example.test");
    const id = await idOf("m1");
    await env.DB.prepare("INSERT INTO spam_allow (address, created_at) VALUES ('anna@shop.com', 1)").run();
    await env.DB.prepare("INSERT INTO sent_recipients (address) VALUES ('anna@shop.com')").run();
    const r = await send("POST", "/api/spam/mark", { ids: [id] });
    expect(await r.json()).toEqual({ updated: 1 });
    expect(await row(id)).toMatchObject({ spam: 1, in_inbox: 0, archived: 0 });
    expect((await senders("anna@shop.com")).marked_spam).toBe(1);
    expect(await env.DB.prepare("SELECT 1 FROM spam_allow").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM sent_recipients").first()).toBeNull();
  });

  it("mark stamps spam_at, not-spam clears it, and the old received_at does not matter", async () => {
    await deliver(mail("m2", "m2"), "me@example.test");
    const id = await idOf("m2");
    await env.DB.prepare("UPDATE messages SET received_at = 1 WHERE id = ?").bind(id).run();
    const before = Date.now();
    await send("POST", "/api/spam/mark", { ids: [id] });
    const at = (await env.DB.prepare("SELECT spam_at FROM messages WHERE id = ?").bind(id).first<{ spam_at: number }>())!.spam_at;
    expect(at).toBeGreaterThanOrEqual(before);
    await send("POST", "/api/spam/not-spam", { ids: [id] });
    expect((await env.DB.prepare("SELECT spam_at FROM messages WHERE id = ?").bind(id).first<{ spam_at: number | null }>())!.spam_at).toBeNull();
  });

  it("marking one message in a mixed thread only withdraws that sender's trust", async () => {
    await deliver(mail("t1", "Lunch?"), "me@example.test");
    await deliver(mail("t2", "Re: Lunch?", { inReplyTo: "t1", from: "Bob <bob@example.com>" }), "me@example.test");
    const [t1, t2] = [await idOf("t1"), await idOf("t2")];
    await env.DB.exec("INSERT INTO spam_allow (address, created_at) VALUES ('sender@example.com', 1), ('bob@example.com', 1)");
    await env.DB.exec("INSERT INTO sent_recipients (address) VALUES ('sender@example.com'), ('bob@example.com')");
    expect(await (await send("POST", "/api/spam/mark", { ids: [t2] })).json()).toEqual({ updated: 1 });
    expect((await row(t1))!.spam).toBe(0);
    expect((await row(t2))!.spam).toBe(1);
    const allow = (await env.DB.prepare("SELECT address FROM spam_allow").all<{ address: string }>()).results.map((r) => r.address);
    expect(allow).toEqual(["sender@example.com"]);
    const sent = (await env.DB.prepare("SELECT address FROM sent_recipients").all<{ address: string }>()).results.map((r) => r.address);
    expect(sent).toEqual(["sender@example.com"]);
  });

  it("undo-not-spam reverses an allow: mail back in spam, new allow entry gone, trust history untouched", async () => {
    const a = await spamMail("u1");
    const b = await spamMail("u2");
    await env.DB.prepare("INSERT INTO sent_recipients (address) VALUES ('anna@shop.com')").run();
    const done = await (await send("POST", "/api/spam/allow", { ids: [a], rescueOthers: true })).json<{ moved: string[]; added: string[] }>();
    expect([...done.moved].sort()).toEqual([a, b].sort());
    const r = await send("POST", "/api/spam/undo-not-spam", { ids: done.moved, disallow: done.added });
    expect(await r.json()).toEqual({ updated: 2 });
    expect(await row(a)).toMatchObject({ spam: 1, in_inbox: 0 });
    expect(await row(b)).toMatchObject({ spam: 1, in_inbox: 0 });
    expect(await env.DB.prepare("SELECT 1 FROM spam_allow").first()).toBeNull();
    expect(await senders("anna@shop.com")).toMatchObject({ marked_spam: 0, marked_not_spam: 0 });
    expect(await env.DB.prepare("SELECT 1 FROM sent_recipients").first()).not.toBeNull();
  });

  it("allow doesn't report an already allowed sender as added, so undo keeps them", async () => {
    const a = await spamMail("u3");
    await env.DB.prepare("INSERT INTO spam_allow (address, created_at) VALUES ('anna@shop.com', 1)").run();
    const done = await (await send("POST", "/api/spam/allow", { ids: [a] })).json<{ added: string[] }>();
    expect(done.added).toEqual([]);
  });

  it("allow lowercases the sender and optionally rescues their other spam", async () => {
    const a = await spamMail("a1", "me@example.test", "Anna <Anna@Shop.COM>");
    const b = await spamMail("a2", "me@example.test", "Anna <anna@shop.com>");
    const other = await spamMail("a3", "me@example.test", "Bob <bob@x.com>");
    const r = await send("POST", "/api/spam/allow", { ids: [a], rescueOthers: false });
    expect(await r.json()).toEqual({ updated: 1, allowed: ["anna@shop.com"], moved: [a], added: ["anna@shop.com"] });
    expect((await row(a))!.spam).toBe(0);
    expect((await row(b))!.spam).toBe(1);
    const r2 = await send("POST", "/api/spam/allow", { ids: [a], rescueOthers: true });
    expect((await r2.json<any>()).updated).toBe(1);
    expect((await row(b))!.spam).toBe(0);
    expect((await row(other))!.spam).toBe(1);

    const list = await (await send("GET", "/api/spam/allow")).json<any>();
    expect(list.addresses).toHaveLength(1);
    expect(list.addresses[0].address).toBe("anna@shop.com");
    expect(typeof list.addresses[0].createdAt).toBe("number");
    expect((await send("DELETE", "/api/spam/allow/Anna@Shop.com")).status).toBe(200);
    expect((await (await send("GET", "/api/spam/allow")).json<any>()).addresses).toEqual([]);
  });

  it("rejects bad ids", async () => {
    expect((await send("POST", "/api/spam/mark", { ids: "x" })).status).toBe(400);
    expect((await send("POST", "/api/spam/allow", { ids: "x" })).status).toBe(400);
  });
});

describe("spam settings", () => {
  it("reads and updates", async () => {
    expect(await (await send("GET", "/api/spam/settings")).json()).toEqual({ enabled: true, threshold: 0.8, available: false });
    const r = await send("PUT", "/api/spam/settings", { enabled: false, threshold: 0.6 });
    expect(await r.json()).toEqual({ enabled: false, threshold: 0.6, available: false });
    expect(await (await send("GET", "/api/spam/settings")).json()).toEqual({ enabled: false, threshold: 0.6, available: false });
    const r2 = await send("PUT", "/api/spam/settings", { enabled: true });
    expect(await r2.json()).toEqual({ enabled: true, threshold: 0.6, available: false });
  });

  it("validates the threshold", async () => {
    for (const t of [0.3, 1, "0.7", null]) {
      expect((await send("PUT", "/api/spam/settings", { threshold: t })).status).toBe(400);
    }
    expect((await send("PUT", "/api/spam/settings", { enabled: "yes" })).status).toBe(400);
  });

  it("lists only judged senders, a page at a time, and forgetting keeps the received count", async () => {
    await env.DB.exec("INSERT INTO spam_senders (address, received, marked_spam) VALUES ('a@x.com', 3, 1), ('quiet@x.com', 9, 0)");
    const rows = Array.from({ length: 50 }, (_, i) => `('b${String(i).padStart(2, "0")}@x.com', 1, 1)`).join(",");
    await env.DB.exec(`INSERT INTO spam_senders (address, received, marked_not_spam) VALUES ${rows}`);
    const first = await (await send("GET", "/api/spam/senders")).json<{ senders: { address: string }[]; next: string }>();
    expect(first.senders).toHaveLength(50);
    expect(first.senders[0]).toEqual({ address: "a@x.com", received: 3, markedSpam: 1, markedNotSpam: 0 });
    const rest = await (await send("GET", `/api/spam/senders?after=${encodeURIComponent(first.next)}`)).json<{ senders: unknown[]; next: null }>();
    expect(rest.senders).toHaveLength(1);
    expect(rest.next).toBeNull();
    await send("DELETE", `/api/spam/senders/${encodeURIComponent("A@x.com")}`);
    expect(await senders("a@x.com")).toMatchObject({ received: 3, marked_spam: 0, marked_not_spam: 0 });
  });

  it("lists and removes emailed addresses, and allows a sender by address", async () => {
    await env.DB.exec("INSERT INTO sent_recipients (address) VALUES ('z@x.com'), ('a@x.com')");
    expect(await (await send("GET", "/api/spam/trusted")).json()).toEqual({ addresses: ["a@x.com", "z@x.com"], next: null });
    await send("DELETE", `/api/spam/trusted/${encodeURIComponent("z@x.com")}`);
    expect(await (await send("GET", "/api/spam/trusted")).json()).toEqual({ addresses: ["a@x.com"], next: null });
    expect((await send("PUT", `/api/spam/allow/${encodeURIComponent("New@X.com")}`)).status).toBe(200);
    expect((await send("PUT", "/api/spam/allow/nonsense")).status).toBe(400);
    const { results } = await env.DB.prepare("SELECT address FROM spam_allow").all();
    expect(results).toEqual([{ address: "new@x.com" }]);
  });
});
