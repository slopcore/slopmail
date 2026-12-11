import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { api, counting, loginAs } from "./helpers";
import { deliver, mail, resetAll, seedStandard } from "./seed";

let cookie: string;
beforeEach(async () => {
  await resetAll();
  await seedStandard();
  cookie = await loginAs();
});

const get = async (path: string) => (await api(path, { cookie })).json<any>();
const send = (method: string, path: string, body?: unknown) =>
  api(path, { method, cookie, body: body === undefined ? undefined : JSON.stringify(body) });
const idOf = async (mid: string) =>
  (await env.DB.prepare("SELECT id FROM messages WHERE message_id = ?").bind(`${mid}@example.com`).first<{ id: string }>())!.id;

describe("thread list", () => {
  it("inbox groups the reply pair and counts unread/newAddress", async () => {
    const r = await get("/api/threads?view=inbox");
    expect(r.threads).toHaveLength(5);
    const pair = r.threads.find((t: any) => t.subject === "Re: Lunch?");
    expect(pair.count).toBe(2);
    expect(pair.unread).toBe(2);
    expect(pair.participants).toEqual(["Bob", "Sender"]);
    expect(pair.recipientLocal).toBe("me");
    expect(pair.latestId).toBe(await idOf("a2"));
    const shop = r.threads.find((t: any) => t.subject === "Deal 3");
    expect(shop.newAddress).toBe(true);
    expect(shop.snippet).toContain("Body of Deal 3");
    expect(r.threads.map((t: any) => t.latestAt)).toEqual([...r.threads.map((t: any) => t.latestAt)].sort((a, b) => b - a));
    await send("PATCH", "/api/messages", { ids: [await idOf("a1")], set: { read: true } });
    const r2 = await get("/api/threads?view=inbox");
    expect(r2.threads.find((t: any) => t.subject === "Re: Lunch?").unread).toBe(1);
    await send("POST", "/api/addresses/shop/review");
    expect((await get("/api/threads?view=inbox")).threads.find((t: any) => t.subject === "Deal 3").newAddress).toBe(false);
  });

  it("paginates without repeating threads", async () => {
    const p1 = await get("/api/threads?view=inbox&limit=2");
    expect(p1.threads).toHaveLength(2);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await get(`/api/threads?view=inbox&limit=2&cursor=${p1.nextCursor}`);
    const p3 = await get(`/api/threads?view=inbox&limit=2&cursor=${p2.nextCursor}`);
    expect(p3.nextCursor).toBeNull();
    expect((await api("/api/threads?view=inbox&cursor=garbage", { cookie })).status).toBe(400);
    const all = [...p1.threads, ...p2.threads, ...p3.threads].map((t: any) => t.threadId);
    expect(all).toHaveLength(5);
    expect(new Set(all).size).toBe(5);
  });

  it("rejects an invalid view", async () => {
    const r = await api("/api/threads?view=bogus", { cookie });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "bad_request" });
  });

  it("thread detail is ascending and hides trash unless asked", async () => {
    const tid = (await get("/api/threads?view=inbox")).threads.find((t: any) => t.count === 2).threadId;
    const d = await get(`/api/threads/${tid}`);
    expect(d.messages.map((m: any) => m.id)).toEqual([await idOf("a1"), await idOf("a2")]);
    expect(d.messages[0]).toMatchObject({ direction: "in", read: false, archived: false, trashedAt: null, recipientLocal: "me", tagIds: [] });
    await send("PATCH", "/api/messages", { ids: [await idOf("a1")], set: { trashed: true } });
    expect((await get(`/api/threads/${tid}`)).messages).toHaveLength(1);
    expect((await get(`/api/threads/${tid}?trash=1`)).messages).toHaveLength(2);
    expect((await api("/api/threads/nope", { cookie })).status).toBe(404);
  });
});

describe("spam", () => {
  // t1: s1 (not spam, score 0.1) + s2 (spam, 0.93) in shop@; o1 is a spam-only thread in other@.
  async function seedSpam() {
    await env.DB.prepare("UPDATE messages SET thread_id = 't1', spam_score = 0.1, spam_check = 'checked' WHERE message_id = 's1@example.com'").run();
    await env.DB.prepare(
      "UPDATE messages SET thread_id = 't1', spam = 1, in_inbox = 0, spam_score = 0.93, spam_check = 'checked' WHERE message_id = 's2@example.com'",
    ).run();
    await env.DB.prepare("UPDATE messages SET spam = 1, in_inbox = 0, spam_score = 0.99, spam_check = 'checked' WHERE message_id = 'o1@example.com'").run();
  }

  it("thread endpoint splits spam and non-spam in one thread", async () => {
    await seedSpam();
    const ham = (await get("/api/threads/t1")).messages;
    expect(ham).toHaveLength(1);
    expect(ham[0]).toMatchObject({ spam: false, spamScore: 0.1, spamCheck: "checked" });
    const sp = (await get("/api/threads/t1?spam=1")).messages;
    expect(sp).toHaveLength(1);
    expect(sp[0]).toMatchObject({ spam: true, spamScore: 0.93, spamCheck: "checked" });
  });

  it("trash=1 returns spam and non-spam messages; trash=1&spam=1 only spam", async () => {
    await seedSpam();
    expect((await get("/api/threads/t1?trash=1")).messages).toHaveLength(2);
    const sp = (await get("/api/threads/t1?trash=1&spam=1")).messages;
    expect(sp).toHaveLength(1);
    expect(sp[0]).toMatchObject({ spam: true });
  });

  it("spam view lists only spam threads", async () => {
    await seedSpam();
    const spam = (await get("/api/threads?view=spam")).threads;
    expect(spam.find((t: any) => t.threadId === "t1")).toMatchObject({ spamScore: 0.93, count: 1 });
    const inbox = (await get("/api/threads?view=inbox")).threads;
    expect(inbox.find((t: any) => t.threadId === "t1")).toMatchObject({ spamScore: null, count: 1 });
    const o1 = spam.find((t: any) => t.subject === "Other");
    expect(o1.spamScore).toBe(0.99);
    expect(inbox.find((t: any) => t.subject === "Other")).toBeUndefined();
    expect((await get("/api/threads?view=address:other")).threads).toHaveLength(0);
    const shop = (await get("/api/threads?view=address:shop")).threads;
    expect(shop.find((t: any) => t.threadId === "t1")).toMatchObject({ spamScore: null, count: 1 });
  });
});

describe("raw", () => {
  it("streams stored bytes", async () => {
    const r = await api(`/api/messages/${await idOf("s1")}/raw`, { cookie });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("message/rfc822");
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    // Sender-written bytes: opening the URL directly must download, never render.
    expect(r.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(r.headers.get("content-security-policy")).toContain("sandbox");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await r.text()).toBe(mail("s1", "Deal 1"));
  });
  it("404 for unknown id", async () => {
    const r = await api("/api/messages/unknown/raw", { cookie });
    expect(r.status).toBe(404);
  });
});

describe("flags", () => {
  it("archiving never changes a spam row", async () => {
    const id = await idOf("a1");
    await env.DB.prepare("UPDATE messages SET spam = 1, in_inbox = 0 WHERE id = ?").bind(id).run();
    await send("PATCH", "/api/messages", { ids: [id], set: { archived: true } });
    expect(await env.DB.prepare("SELECT spam, archived, in_inbox FROM messages WHERE id = ?").bind(id).first()).toEqual({ spam: 1, archived: 0, in_inbox: 0 });
  });

  it("archive moves between views", async () => {
    const ids = [await idOf("a1"), await idOf("a2")];
    expect(await (await send("PATCH", "/api/messages", { ids, set: { archived: true } })).json()).toEqual({ updated: 2 });
    expect((await get("/api/threads?view=inbox")).threads).toHaveLength(4);
    const arch = await get("/api/threads?view=archive");
    expect(arch.threads).toHaveLength(1);
    expect(arch.threads[0].count).toBe(2);
    await send("PATCH", "/api/messages", { ids, set: { archived: false } });
    expect((await get("/api/threads?view=inbox")).threads).toHaveLength(5);
    expect((await get("/api/threads?view=archive")).threads).toHaveLength(0);
  });

  it("trash shows only in trash; restore returns it", async () => {
    const ids = [await idOf("o1")];
    await send("PATCH", "/api/messages", { ids, set: { trashed: true } });
    expect((await get("/api/threads?view=inbox")).threads).toHaveLength(4);
    expect((await get("/api/threads?view=address:other")).threads).toHaveLength(0);
    const tr = await get("/api/threads?view=trash");
    expect(tr.threads).toHaveLength(1);
    await send("PATCH", "/api/messages", { ids, set: { trashed: false } });
    expect((await get("/api/threads?view=trash")).threads).toHaveLength(0);
    expect((await get("/api/threads?view=inbox")).threads).toHaveLength(5);
  });

  it("validates PATCH body and chunks >90 ids", async () => {
    expect((await send("PATCH", "/api/messages", { ids: "x", set: { read: true } })).status).toBe(400);
    expect((await send("PATCH", "/api/messages", { ids: [], set: {} })).status).toBe(400);
    const many = Array.from({ length: 501 }, (_, i) => `x${i}`);
    expect((await send("PATCH", "/api/messages", { ids: many, set: { read: true } })).status).toBe(400);
    const some = [...Array.from({ length: 200 }, (_, i) => `x${i}`), await idOf("s1")];
    expect(await (await send("PATCH", "/api/messages", { ids: some, set: { read: true } })).json()).toEqual({ updated: 1 });
  });

  it("sent view lists outbound messages", async () => {
    await env.DB.prepare(
      `INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, to_addrs, subject, message_id, thread_id, read)
       VALUES ('out1', (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM messages),'sent/out1.json','out',1700000009000,1,'me@example.test','["x@y.z"]','Hi','out1@x','tOut',1)`,
    ).run();
    const s = await get("/api/threads?view=sent");
    expect(s.threads).toHaveLength(1);
    expect(s.threads[0]).toMatchObject({ latestId: "out1", recipientLocal: null, newAddress: false });
    const raw = await api("/api/messages/out1/raw", { cookie });
    expect(raw.status).toBe(404); // object missing in R2
    await env.MAIL.put("sent/out1.json", "{}");
    const raw2 = await api("/api/messages/out1/raw", { cookie });
    expect(raw2.headers.get("content-type")).toBe("application/vnd.slopmail.sent+json");
  });
});

describe("tags", () => {
  it("create, tag, view, delete cascades", async () => {
    const created = await send("POST", "/api/tags", { name: "Shopping", color: "#ff0000" });
    expect(created.status).toBe(200);
    const tag = (await created.json<any>()).tag;
    expect(tag).toMatchObject({ name: "Shopping", color: "#ff0000" });
    expect((await send("POST", "/api/tags", { name: "Shopping" })).status).toBe(409);
    expect((await send("POST", "/api/tags", {})).status).toBe(400);
    const ids = [await idOf("s1"), await idOf("s2")];
    await send("POST", "/api/messages/tags", { ids, add: [tag.id] });
    const v = await get(`/api/threads?view=tag:${tag.id}`);
    expect(v.threads).toHaveLength(2);
    expect(v.threads[0].tagIds).toEqual([tag.id]);
    expect((await get("/api/tags")).tags).toEqual([{ id: tag.id, name: "Shopping", color: "#ff0000" }]);
    await send("POST", "/api/messages/tags", { ids: [ids[0]], remove: [tag.id] });
    expect((await get(`/api/threads?view=tag:${tag.id}`)).threads).toHaveLength(1);
    const patched = await send("PATCH", `/api/tags/${tag.id}`, { name: "Deals" });
    expect((await patched.json<any>()).tag.name).toBe("Deals");
    expect((await send("PATCH", "/api/tags/nope", { name: "z" })).status).toBe(404);
    expect((await send("DELETE", `/api/tags/${tag.id}`)).status).toBe(200);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM message_tags").first<{ n: number }>())!.n).toBe(0);
    expect((await send("DELETE", `/api/tags/${tag.id}`)).status).toBe(404);
    expect((await send("POST", "/api/messages/tags", { ids, add: ["nope"] })).status).toBe(404);
  });
});

describe("auth", () => {
  it("every route requires a session", async () => {
    const routes: [string, string][] = [
      ["GET", "/api/threads?view=inbox"], ["GET", "/api/threads/x"], ["GET", "/api/messages/x/raw"],
      ["PATCH", "/api/messages"], ["GET", "/api/tags"], ["POST", "/api/tags"], ["PATCH", "/api/tags/x"],
      ["DELETE", "/api/tags/x"], ["POST", "/api/messages/tags"], ["GET", "/api/addresses"],
      ["PUT", "/api/addresses/x"], ["POST", "/api/addresses/x/review"],
    ];
    for (const [m, p] of routes) expect((await api(p, { method: m })).status, `${m} ${p}`).toBe(401);
  });
});

describe("large mailbox", () => {
  const N = 300;
  beforeEach(async () => {
    await resetAll();
    // 100 two-message threads interleaved, plus one long 75-message thread among the older half (page summaries are bounded by thread size, so keep it off page 1).
    const stmts: D1PreparedStatement[] = [];
    const ins = (i: number, thread: string) =>
      env.DB.prepare(
        `INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, to_addrs, subject, message_id, thread_id, recipient_local)
         VALUES (?, (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM messages), 'k', 'in', ?, 1, 'a@b.c', '[]', ?, ?, ?, 'me')`,
      ).bind(`m${i}`, 1_000_000 + i, `s-${thread}`, `mid${i}`, thread);
    for (let i = 0; i < N; i++) stmts.push(ins(i, i < 150 && i % 2 === 0 ? "long" : `t${i % 100}-${i % 2}`));
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  });

  it("walks every thread exactly once across pages (long thread appears once, at its latest)", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let p = 0; p < 200; p++) {
      const r = await (await api(`/api/threads?view=inbox&limit=7${cursor ? `&cursor=${cursor}` : ""}`, { cookie })).json<any>();
      seen.push(...r.threads.map((t: any) => t.threadId));
      if (r.nextCursor === null) break;
      cursor = r.nextCursor;
    }
    const expected = (await env.DB.prepare("SELECT count(DISTINCT thread_id) AS n FROM messages").first<{ n: number }>())!.n;
    expect(seen.length).toBe(expected);
    expect(new Set(seen).size).toBe(expected);
  });

  it("rows read per page is bounded by the page, not the mailbox", async () => {
    const { listThreadSummaries, viewWhere } = await import("../src/api/threads");
    const stats = { rowsRead: 0 };
    const r = await listThreadSummaries(env.DB, viewWhere("inbox"), { limit: 2, stats });
    expect(r.threads).toHaveLength(2);
    expect(r.threads[0]!.count).toBeGreaterThan(0);
    expect(stats.rowsRead).toBeGreaterThan(0);
    expect(stats.rowsRead).toBeLessThan(N / 5);
  });
});

describe("pagination budget and ties", () => {
  const ins = (id: string, thread: string, at: number) =>
    env.DB.prepare(
      `INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, to_addrs, subject, message_id, thread_id, recipient_local)
       VALUES (?, (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM messages), 'k', 'in', ?, 1, 'a@b.c', '[]', ?, ?, ?, 'me')`,
    ).bind(id, at, `s-${thread}`, `mid-${id}`, thread);

  it("long runs of already-shown threads still paginate to the end within the D1 budget", async () => {
    await resetAll();
    const stmts: D1PreparedStatement[] = [ins("x1-new", "X1", 20_000), ins("x2-new", "X2", 19_999)];
    for (let i = 0; i < 200; i++) stmts.push(ins(`x-old-${String(i).padStart(3, "0")}`, i % 2 ? "X1" : "X2", 10_000 + i));
    for (let i = 1; i <= 5; i++) stmts.push(ins(`u${i}`, `U${i}`, i));
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));

    const { listThreadSummaries, viewWhere, decodeCursor, MAX_D1_CALLS } = await import("../src/api/threads");
    const seen: string[] = [];
    let cursor: string | null = null;
    let requests = 0;
    let sawEmptyWithCursor = false;
    for (; requests < 100; ) {
      requests++;
      const c = counting(env.DB);
      const r: { threads: { threadId: string }[]; nextCursor: string | null } = await listThreadSummaries(c.db, viewWhere("inbox"), {
        limit: 2,
        cursor: cursor ? decodeCursor(cursor) : null,
      });
      expect(c.calls()).toBeLessThanOrEqual(MAX_D1_CALLS);
      seen.push(...r.threads.map((t) => t.threadId));
      if (r.threads.length === 0 && r.nextCursor !== null) sawEmptyWithCursor = true;
      if (r.nextCursor === null) break;
      cursor = r.nextCursor;
    }
    expect(sawEmptyWithCursor).toBe(true);
    expect(seen.sort()).toEqual(["U1", "U2", "U3", "U4", "U5", "X1", "X2"]);
  });

  it("messages sharing a millisecond are neither skipped nor repeated across pages", async () => {
    await resetAll();
    await env.DB.batch(Array.from({ length: 6 }, (_, i) => ins(`t${i}`, `T${i}`, 5_000)));
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let p = 0; p < 20; p++) {
      const r = await get(`/api/threads?view=inbox&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...r.threads.map((t: any) => t.threadId));
      if (r.nextCursor === null) break;
      cursor = r.nextCursor;
    }
    expect(seen.sort()).toEqual(["T0", "T1", "T2", "T3", "T4", "T5"]);
  });
});

describe("tag removal never hides mail", () => {
  const inInbox = async (mid: string) =>
    (await env.DB.prepare("SELECT in_inbox FROM messages WHERE id = ?").bind(await idOf(mid)).first<{ in_inbox: number }>())!.in_inbox;
  async function skipTagged(name: string, mids: string[]): Promise<string> {
    const tag = (await (await send("POST", "/api/tags", { name })).json<any>()).tag;
    const ids = await Promise.all(mids.map(idOf));
    await send("POST", "/api/messages/tags", { ids, add: [tag.id] });
    await env.DB.prepare(`UPDATE messages SET in_inbox = 0 WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).run();
    return tag.id;
  }
  const visible = async () => {
    const bad = await env.DB.prepare(
      `SELECT id FROM messages WHERE direction = 'in' AND trashed_at IS NULL AND in_inbox = 0 AND archived = 0
       AND NOT EXISTS (SELECT 1 FROM message_tags t WHERE t.message_id = messages.id)`,
    ).all();
    return bad.results.length === 0;
  };

  it("removing the last tag from a skip-inbox message returns it to the inbox; other tags keep it hidden", async () => {
    const t1 = await skipTagged("one", ["s1", "s2"]);
    const t2 = (await (await send("POST", "/api/tags", { name: "two" })).json<any>()).tag.id;
    await send("POST", "/api/messages/tags", { ids: [await idOf("s2")], add: [t2] });
    await send("POST", "/api/messages/tags", { ids: [await idOf("s1"), await idOf("s2")], remove: [t1] });
    expect(await inInbox("s1")).toBe(1);
    expect(await inInbox("s2")).toBe(0); // still tagged t2
    expect(await visible()).toBe(true);
    await send("POST", "/api/messages/tags", { ids: [await idOf("s2")], remove: [t2] });
    expect(await inInbox("s2")).toBe(1);
    expect(await visible()).toBe(true);
  });

  it("deleting a tag returns its sole-tagged skip-inbox mail to the inbox, and trashed mail (so untrash is not a dead end), but not archived mail", async () => {
    const t = await skipTagged("gone", ["s1", "s2", "s3"]);
    await send("PATCH", "/api/messages", { ids: [await idOf("s2")], set: { trashed: true } });
    await env.DB.prepare("UPDATE messages SET archived = 1 WHERE id = ?").bind(await idOf("s3")).run();
    expect((await send("DELETE", `/api/tags/${t}`)).status).toBe(200);
    expect(await inInbox("s1")).toBe(1);
    expect(await inInbox("s2")).toBe(1); // still in Trash only; in_inbox matters once it is untrashed
    expect(await inInbox("s3")).toBe(0);
    expect(await visible()).toBe(true);
  });
});

describe("untrash after losing the last tag", () => {
  it("a skip-inbox message trashed, then stripped of its last tag, is in the inbox once untrashed", async () => {
    const tag = (await (await send("POST", "/api/tags", { name: "skip" })).json<any>()).tag;
    const id = await idOf("s1");
    await send("POST", "/api/messages/tags", { ids: [id], add: [tag.id] });
    await env.DB.prepare("UPDATE messages SET in_inbox = 0 WHERE id = ?").bind(id).run();
    await send("PATCH", "/api/messages", { ids: [id], set: { trashed: true } });
    await send("POST", "/api/messages/tags", { ids: [id], remove: [tag.id] });
    await send("PATCH", "/api/messages", { ids: [id], set: { trashed: false } });
    const latest = (await get("/api/threads?view=inbox")).threads.map((t: any) => t.latestId);
    expect(latest).toContain(id);
  });
});

describe("PATCH invariants", () => {
  it("un-archiving sent mail does not put it in the inbox", async () => {
    await env.DB.prepare(
      `INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, to_addrs, subject, message_id, thread_id, read, in_inbox)
       VALUES ('out2', (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM messages),'sent/out2.json','out',1700000009000,1,'me@example.test','[]','Hi','out2@x','tOut2',1,0)`,
    ).run();
    await send("PATCH", "/api/messages", { ids: ["out2"], set: { archived: true } });
    await send("PATCH", "/api/messages", { ids: ["out2"], set: { archived: false } });
    expect((await env.DB.prepare("SELECT in_inbox, archived FROM messages WHERE id = 'out2'").first<any>())).toEqual({ in_inbox: 0, archived: 0 });
    expect((await get("/api/threads?view=inbox")).threads.map((t: any) => t.latestId)).not.toContain("out2");
    // inbound still returns to the inbox
    const a1 = await idOf("a1");
    await send("PATCH", "/api/messages", { ids: [a1], set: { archived: true } });
    await send("PATCH", "/api/messages", { ids: [a1], set: { archived: false } });
    expect((await env.DB.prepare("SELECT in_inbox FROM messages WHERE id = ?").bind(a1).first<any>()).in_inbox).toBe(1);
  });

  it("trashing an already-trashed message keeps the original trashed_at", async () => {
    const id = await idOf("s1");
    await env.DB.prepare("UPDATE messages SET trashed_at = 12345 WHERE id = ?").bind(id).run();
    await send("PATCH", "/api/messages", { ids: [id], set: { trashed: true } });
    expect((await env.DB.prepare("SELECT trashed_at FROM messages WHERE id = ?").bind(id).first<any>()).trashed_at).toBe(12345);
    await send("PATCH", "/api/messages", { ids: [id], set: { trashed: false } });
    expect((await env.DB.prepare("SELECT trashed_at FROM messages WHERE id = ?").bind(id).first<any>()).trashed_at).toBeNull();
    await send("PATCH", "/api/messages", { ids: [id], set: { trashed: true } });
    expect((await env.DB.prepare("SELECT trashed_at FROM messages WHERE id = ?").bind(id).first<any>()).trashed_at).toBeGreaterThan(12345);
  });
});

describe("in_inbox writers leave spam alone", () => {
  const state = async (id: string) =>
    env.DB.prepare("SELECT in_inbox, spam FROM messages WHERE id = ?").bind(id).first<{ in_inbox: number; spam: number }>();
  it("un-archiving, removing the last tag and deleting a tag keep spam out of the inbox", async () => {
    const id = await idOf("s1");
    await env.DB.prepare("UPDATE messages SET spam = 1, in_inbox = 0 WHERE id = ?").bind(id).run();
    expect((await send("PATCH", "/api/messages", { ids: [id], set: { archived: false } })).status).toBe(200);
    expect(await state(id)).toEqual({ in_inbox: 0, spam: 1 });
    const tag = (await (await send("POST", "/api/tags", { name: "x" })).json<any>()).tag.id;
    await send("POST", "/api/messages/tags", { ids: [id], add: [tag] });
    await send("POST", "/api/messages/tags", { ids: [id], remove: [tag] });
    expect(await state(id)).toEqual({ in_inbox: 0, spam: 1 });
    await send("POST", "/api/messages/tags", { ids: [id], add: [tag] });
    expect((await send("DELETE", `/api/tags/${tag}`)).status).toBe(200);
    expect(await state(id)).toEqual({ in_inbox: 0, spam: 1 });
  });
});

describe("inbox is untagged mail; All Mail is everything not archived", () => {
  const list = async (view: string) => (await get(`/api/threads?view=${view}`)).threads.map((t: any) => t.subject).sort();
  const counts = async () => (await get("/api/counts")).counts;
  const newTag = async (name: string) => (await (await send("POST", "/api/tags", { name })).json<any>()).tag.id as string;

  it("tagging takes mail out of the inbox and keeps it in All Mail; removing the last tag brings it back", async () => {
    const before = await list("all");
    expect(before).toEqual(await list("inbox"));
    const t = await newTag("deals");
    const s1 = await idOf("s1");
    await send("POST", "/api/messages/tags", { ids: [s1], add: [t] });
    expect(await list("inbox")).not.toContain("Deal 1");
    expect(await list("all")).toEqual(before);
    expect(await list(`tag:${t}`)).toEqual(["Deal 1"]);
    const c = await counts();
    expect(c.all).toBe(c.inbox + 1);
    await send("POST", "/api/messages/tags", { ids: [s1], remove: [t] });
    expect(await list("inbox")).toContain("Deal 1");
    expect((await counts()).all).toBe((await counts()).inbox);
  });

  it("All Mail leaves out archived, spam, trashed and sent mail, but shows skip-inbox mail", async () => {
    await send("PATCH", "/api/messages", { ids: [await idOf("s1")], set: { archived: true } });
    await send("PATCH", "/api/messages", { ids: [await idOf("s2")], set: { trashed: true } });
    await send("POST", "/api/spam/mark", { ids: [await idOf("s3")] });
    await env.DB.prepare("UPDATE messages SET in_inbox = 0 WHERE id = ?").bind(await idOf("o1")).run();
    const all = await list("all");
    expect(all).not.toContain("Deal 1");
    expect(all).not.toContain("Deal 2");
    expect(all).not.toContain("Deal 3");
    expect(all).toContain("Other");
    expect(await list("inbox")).not.toContain("Other");
  });

  it("un-archiving tagged mail returns it to All Mail and its tag, not the inbox", async () => {
    const t = await newTag("keep");
    const s1 = await idOf("s1");
    await send("POST", "/api/messages/tags", { ids: [s1], add: [t] });
    await send("PATCH", "/api/messages", { ids: [s1], set: { archived: true } });
    await send("PATCH", "/api/messages", { ids: [s1], set: { archived: false } });
    expect(await list("inbox")).not.toContain("Deal 1");
    expect(await list("all")).toContain("Deal 1");
  });

  it("tagging a sender's existing mail moves it out of the inbox", async () => {
    const t = await newTag("bob");
    await send("PUT", `/api/senders/bob%40example.com/tags/${t}`, { applyToExisting: true });
    const bobInInbox = await env.DB.prepare("SELECT count(*) AS n FROM messages WHERE lower(from_addr) = 'bob@example.com' AND in_inbox = 1").first<{ n: number }>();
    expect(bobInInbox!.n).toBe(0);
  });

  it("rescuing tagged mail from spam puts it back under its tag, not the inbox", async () => {
    const t = await newTag("rescued");
    const s1 = await idOf("s1");
    await send("POST", "/api/messages/tags", { ids: [s1], add: [t] });
    await send("POST", "/api/spam/mark", { ids: [s1] });
    await send("POST", "/api/spam/not-spam", { ids: [s1] });
    expect(await list("inbox")).not.toContain("Deal 1");
    expect(await list("all")).toContain("Deal 1");
  });
});
