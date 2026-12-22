import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { resolveThreadId, siblingSql } from "../src/ingest/thread";

async function seed(id: string, mid: string, thread: string, at: number) {
  await env.DB.prepare(
    "INSERT INTO messages (id,fts_rowid,r2_key,direction,received_at,size,from_addr,to_addrs,message_id,thread_id) VALUES (?,(SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM messages),?,?,?,?,?,?,?,?)",
  ).bind(id, "k/" + id, "out", at, 1, "a@b", "[]", mid, thread).run();
}

describe("resolveThreadId", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM messages");
  });
  it("matches inReplyTo", async () => {
    await seed("1", "m1", "T1", 10);
    expect(await resolveThreadId(env.DB, { inReplyTo: "m1", references: [] })).toBe("T1");
  });
  it("matches a references entry only", async () => {
    await seed("1", "m1", "T1", 10);
    expect(await resolveThreadId(env.DB, { inReplyTo: null, references: ["zzz", "m1"] })).toBe("T1");
  });
  it("picks earliest received when several match", async () => {
    await seed("1", "m1", "T1", 20);
    await seed("2", "m2", "T2", 10);
    expect(await resolveThreadId(env.DB, { inReplyTo: "m1", references: ["m2"] })).toBe("T2");
  });
  it("returns fresh ULID when nothing matches", async () => {
    const t = await resolveThreadId(env.DB, { inReplyTo: "nope", references: [] });
    expect(t).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });
  it("looks up replies to a missing message through an index", async () => {
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${siblingSql(2)}`).bind("a", "b").all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join("\n")).toContain("messages_in_reply_to");
  });
  it("handles empty/null/duplicate ids and >20 ids", async () => {
    await seed("1", "m1", "T1", 10);
    const refs = Array.from({ length: 30 }, (_, i) => "x" + i);
    expect(await resolveThreadId(env.DB, { inReplyTo: "", references: ["", "m1", "m1", ...refs] })).toBe("T1");
    const t = await resolveThreadId(env.DB, { inReplyTo: null, references: [] });
    expect(t).toHaveLength(26);
  });
});
