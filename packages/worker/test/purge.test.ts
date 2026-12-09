import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { emptyTrash, purge } from "../src/cron/purge";
import { api, counting, loginAs } from "./helpers";
import { resetAll } from "./seed";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

async function addMessage(id: string, trashedAt: number | null, direction: "in" | "out" = "in"): Promise<string> {
  const key = direction === "in" ? `raw/${id}.eml` : `sent/${id}.json`;
  await env.MAIL.put(key, "x");
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, to_addrs, message_id, thread_id, trashed_at) VALUES (?, (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM messages), ?, ?, 1, 1, 'a@b', '[]', ?, ?, ?)",
    ).bind(id, key, direction, `${id}@x`, id, trashedAt),
    env.DB.prepare("INSERT INTO messages_fts (rowid, message_id, from_text, to_text, subject, body) VALUES ((SELECT fts_rowid FROM messages WHERE id = ?1), ?1, 'a', 'b', 's', 'body')").bind(id),
  ]);
  return key;
}

async function addUpload(id: string, createdAt: number, messageId: string | null): Promise<void> {
  await env.MAIL.put(`uploads/${id}`, "u");
  await env.DB.prepare("INSERT INTO uploads (id, filename, content_type, size, created_at, message_id) VALUES (?, 'f', 'text/plain', 1, ?, ?)")
    .bind(id, createdAt, messageId)
    .run();
}

const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;

beforeEach(async () => {
  await resetAll();
  await env.DB.exec("DELETE FROM uploads");
  await env.DB.exec("DELETE FROM sessions");
  await env.DB.exec("DELETE FROM challenges");
  await env.DB.exec("DELETE FROM enroll_tokens");
});

describe("purge", () => {
  it("removes messages trashed over 30 days ago from D1, FTS and R2, and keeps newer ones", async () => {
    const oldKey = await addMessage("old", NOW - 31 * DAY);
    const newKey = await addMessage("new", NOW - 29 * DAY);
    const liveKey = await addMessage("live", null);
    const edgeKey = await addMessage("edge", NOW - 30 * DAY);
    await env.DB.prepare("INSERT INTO tags (id, name) VALUES ('t1', 't')").run();
    await env.DB.prepare("INSERT INTO message_tags (message_id, tag_id, received_at) VALUES ('old', 't1', 1), ('new', 't1', 1)").run();

    const r = await purge(env, NOW);
    expect(r.messages).toBe(1);
    expect(await env.DB.prepare("SELECT id FROM messages ORDER BY id").all()).toMatchObject({
      results: [{ id: "edge" }, { id: "live" }, { id: "new" }],
    });
    expect(await count("SELECT count(*) n FROM messages_fts WHERE message_id = 'old'")).toBe(0);
    expect(await count("SELECT count(*) n FROM messages_fts")).toBe(3);
    expect(await count("SELECT count(*) n FROM message_tags")).toBe(1);
    expect(await env.MAIL.head(oldKey)).toBeNull();
    for (const k of [newKey, liveKey, edgeKey]) expect(await env.MAIL.head(k)).not.toBeNull();
  });

  it("honours the D1 budget across calls", async () => {
    for (let i = 0; i < 60; i++) await addMessage(`m${i}`, NOW - 40 * DAY + i);
    // maxD1Calls 13 leaves room for exactly one 3-call message round.
    expect(await purge(env, NOW, 50, 13)).toMatchObject({ messages: 50 });
    expect(await count("SELECT count(*) n FROM messages")).toBe(10);
    expect(await purge(env, NOW, 50, 13)).toMatchObject({ messages: 10 });
    expect(await count("SELECT count(*) n FROM messages")).toBe(0);
    expect((await env.MAIL.list()).objects).toHaveLength(0);
  });

  it("removes old orphan uploads but keeps recent ones and attached ones", async () => {
    await addUpload("orphan-old", NOW - 2 * DAY, null);
    await addUpload("orphan-new", NOW - 3600_000, null);
    await addMessage("sent1", NOW - 31 * DAY, "out");
    await addMessage("sent2", null, "out");
    await addUpload("att1", NOW - 40 * DAY, "sent1");
    await addUpload("att2", NOW - 40 * DAY, "sent2");

    const r = await purge(env, NOW);
    expect(r.messages).toBe(1);
    expect(r.uploads).toBe(2);
    const ids = (await env.DB.prepare("SELECT id FROM uploads ORDER BY id").all<{ id: string }>()).results.map((x) => x.id);
    expect(ids).toEqual(["att2", "orphan-new"]);
    const keys = (await env.MAIL.list({ prefix: "uploads/" })).objects.map((o) => o.key).sort();
    expect(keys).toEqual(["uploads/att2", "uploads/orphan-new"]);
  });

  it("deletes expired sessions, challenges and enroll tokens only", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO sessions (id_hash, created_at, expires_at) VALUES ('s-old', 1, ?), ('s-ok', 1, ?)").bind(NOW - 1, NOW + 1000),
      env.DB.prepare("INSERT INTO challenges (id, challenge, expires_at) VALUES ('c-old', 'x', ?), ('c-ok', 'x', ?)").bind(NOW - 1, NOW + 1000),
      env.DB.prepare(
        "INSERT INTO enroll_tokens (token_hash, expires_at, used_at) VALUES ('t-exp', ?, NULL), ('t-used', ?, ?), ('t-usedrecent', ?, ?), ('t-ok', ?, NULL)",
      ).bind(NOW - 1, NOW + 1000, NOW - 2 * DAY, NOW + 1000, NOW - 3600_000, NOW + 1000),
    ]);
    await purge(env, NOW);
    const ids = async (sql: string) => (await env.DB.prepare(sql).all<{ id: string }>()).results.map((x) => x.id);
    expect(await ids("SELECT id_hash id FROM sessions")).toEqual(["s-ok"]);
    expect(await ids("SELECT id FROM challenges")).toEqual(["c-ok"]);
    expect((await ids("SELECT token_hash id FROM enroll_tokens ORDER BY 1"))).toEqual(["t-ok", "t-usedrecent"]);
  });
});

describe("purge FTS delete", () => {
  it("looks FTS rows up by rowid instead of scanning the virtual table", async () => {
    const { deleteSql } = await import("../src/cron/purge");
    const plan = async (sql: string) =>
      (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...[1, 2, 3]).all<{ detail: string }>()).results.map((r) => r.detail).join("\n");
    const byRowid = await plan(deleteSql("messages_fts", "rowid", 3));
    expect(byRowid).toMatch(/messages_fts VIRTUAL TABLE INDEX 0:=/);
    // sanity: the old UNINDEXED message_id predicate is the full scan this replaces
    expect(await plan(deleteSql("messages_fts", "message_id", 3))).toMatch(/INDEX 0:$/m);
  });
});

describe("purge candidate query", () => {
  it("searches the messages_purge index on trashed_at with no temp b-tree", async () => {
    const sql =
      "SELECT id, r2_key, recipient_local, fts_rowid FROM messages WHERE trashed_at IS NOT NULL AND trashed_at < ? ORDER BY trashed_at ASC LIMIT ?";
    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(1, 50).all<{ detail: string }>()).results.map((r) => r.detail).join("\n");
    expect(plan).toMatch(/SEARCH messages USING INDEX messages_purge \(trashed_at/);
    expect(plan).not.toMatch(/TEMP B-TREE/);
  });
});

describe("purge throughput", () => {
  it("purges 120 eligible messages in one call", async () => {
    for (let i = 0; i < 120; i++) await addMessage(`m${i}`, NOW - 40 * DAY + i);
    expect(await purge(env, NOW)).toMatchObject({ messages: 120 });
    expect(await count("SELECT count(*) n FROM messages")).toBe(0);
    expect(await count("SELECT count(*) n FROM messages_fts")).toBe(0);
    expect((await env.MAIL.list()).objects).toHaveLength(0);
  });

  it("stays within 40 D1 calls however much is eligible, and drains orphans too", async () => {
    for (let i = 0; i < 700; i += 50) {
      await env.DB.batch(
        Array.from({ length: 50 }, (_, j) =>
          env.DB.prepare(
            "INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, to_addrs, message_id, thread_id, trashed_at) VALUES (?, (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM messages), 'k', 'in', 1, 1, 'a@b', '[]', ?, ?, ?)",
          ).bind(`b${i + j}`, `b${i + j}@x`, `b${i + j}`, NOW - 40 * DAY),
        ),
      );
    }
    for (let i = 0; i < 120; i++) await addUpload(`o${i}`, NOW - 2 * DAY, null);
    const c = counting(env.DB);
    const wrapped = Object.assign(Object.create(Object.getPrototypeOf(env)), env, { DB: c.db }) as typeof env;
    const r = await purge(wrapped, NOW);
    expect(c.calls()).toBeLessThanOrEqual(40);
    expect(r.messages).toBeGreaterThanOrEqual(400);
    expect(r.uploads).toBe(120);
  });

  it("deletes R2 keys in chunks of at most 1000", async () => {
    const sizes: number[] = [];
    const wrapped = Object.assign(Object.create(Object.getPrototypeOf(env)), env, {
      MAIL: new Proxy(env.MAIL, {
        get: (t, k) => (k === "delete" ? async (keys: string | string[]) => { sizes.push(Array.isArray(keys) ? keys.length : 1); } : (t as any)[k].bind(t)),
      }),
    }) as typeof env;
    await addMessage("big", NOW - 40 * DAY, "out");
    for (let i = 0; i < 1500; i++) {
      await env.DB.prepare("INSERT INTO uploads (id, filename, content_type, size, created_at, message_id) VALUES (?, 'f', 't', 1, 1, 'big')").bind(`u${i}`).run();
    }
    await purge(wrapped, NOW);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(1501);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1000);
  });

  it("runs housekeeping even when a message round throws, then rethrows", async () => {
    await addMessage("old", NOW - 40 * DAY);
    await env.DB.prepare("INSERT INTO sessions (id_hash, created_at, expires_at) VALUES ('s-old', 1, ?)").bind(NOW - 1).run();
    const wrapped = Object.assign(Object.create(Object.getPrototypeOf(env)), env, {
      MAIL: new Proxy(env.MAIL, {
        get: (t, k) => (k === "delete" ? async () => { throw new Error("r2 down"); } : (t as any)[k].bind(t)),
      }),
    }) as typeof env;
    await expect(purge(wrapped, NOW)).rejects.toThrow("r2 down");
    expect(await count("SELECT count(*) n FROM sessions")).toBe(0);
    expect(await count("SELECT count(*) n FROM messages")).toBe(1); // D1 untouched, retried next run
  });
});

describe("spam purge", () => {
  it("purges spam older than 30 days", async () => {
    const old = await addMessage("sp-old", null);
    const young = await addMessage("sp-young", null);
    const ham = await addMessage("ham-old", null);
    await env.DB.exec("UPDATE messages SET recipient_local = 'shop'");
    await env.DB.prepare("INSERT INTO addresses (local_part, first_seen, message_count) VALUES ('shop', 1, 3)").run();
    await env.DB.prepare("UPDATE messages SET spam = 1, spam_at = ? WHERE id = 'sp-old'").bind(NOW - 31 * DAY).run();
    await env.DB.prepare("UPDATE messages SET spam = 1, spam_at = ? WHERE id = 'sp-young'").bind(NOW - 29 * DAY).run();
    await env.DB.prepare("UPDATE messages SET received_at = ? WHERE id = 'ham-old'").bind(NOW - 31 * DAY).run();
    const r = await purge(env, NOW);
    expect(r.messages).toBe(1);
    expect(await env.DB.prepare("SELECT id FROM messages ORDER BY id").all().then((x) => x.results.map((m: any) => m.id))).toEqual(["ham-old", "sp-young"]);
    expect(await count("SELECT count(*) AS n FROM messages_fts")).toBe(2);
    expect(await env.MAIL.head(old)).toBeNull();
    expect(await env.MAIL.head(young)).not.toBeNull();
    expect(await env.MAIL.head(ham)).not.toBeNull();
    expect(await count("SELECT message_count AS n FROM addresses WHERE local_part = 'shop'")).toBe(2);
  });

  it("keeps old mail that was only just marked as spam", async () => {
    const id = await addMessage("marked", null);
    await env.DB.prepare("UPDATE messages SET received_at = ?, spam = 1, spam_at = ? WHERE id = 'marked'").bind(NOW - 40 * DAY, NOW).run();
    const r = await purge(env, NOW);
    expect(r.messages).toBe(0);
    expect(await env.MAIL.head(id)).not.toBeNull();
  });
});

describe("empty trash now", () => {
  it("deletes everything trashed up to the click, whatever its age, and nothing else", async () => {
    const oldKey = await addMessage("old", NOW - 40 * DAY);
    const recentKey = await addMessage("recent", NOW - 1000);
    const atKey = await addMessage("at", NOW);
    const laterKey = await addMessage("later", NOW + 1);
    const liveKey = await addMessage("live", null);
    expect(await emptyTrash(env, NOW + 1)).toEqual({ deleted: 3, more: false });
    expect(await env.DB.prepare("SELECT id FROM messages ORDER BY id").all()).toMatchObject({ results: [{ id: "later" }, { id: "live" }] });
    expect(await count("SELECT count(*) n FROM messages_fts")).toBe(2);
    for (const k of [oldKey, recentKey, atKey]) expect(await env.MAIL.head(k)).toBeNull();
    for (const k of [laterKey, liveKey]) expect(await env.MAIL.head(k)).not.toBeNull();
  });

  it("says when another call is needed", async () => {
    for (let i = 0; i < 60; i++) await addMessage(`m${i}`, NOW - i);
    expect(await emptyTrash(env, NOW + 1, 50, 3)).toEqual({ deleted: 50, more: true });
    expect(await emptyTrash(env, NOW + 1, 50, 3)).toEqual({ deleted: 10, more: false });
    expect(await count("SELECT count(*) n FROM messages")).toBe(0);
  });

  it("is an API call that fixes the moment on the server", async () => {
    await addMessage("t", Date.now() - 1000);
    const post = (body: unknown, cookie?: string) => api("/api/trash/empty", { method: "POST", body: JSON.stringify(body), cookie });
    expect((await post({})).status).toBe(401);
    const cookie = await loginAs();
    expect((await post({ before: "soon" }, cookie)).status).toBe(400);
    const r = await post({}, cookie);
    expect(r.status).toBe(200);
    const j = await r.json<{ deleted: number; more: boolean; before: number }>();
    expect(j).toMatchObject({ deleted: 1, more: false });
    // Mail trashed after that moment survives the follow-up calls.
    await addMessage("after", j.before + 5);
    expect(await (await post({ before: j.before }, cookie)).json()).toMatchObject({ deleted: 0, more: false });
  });
});
