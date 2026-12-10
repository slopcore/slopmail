import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { MessageMeta, ThreadSummary } from "../src/api/threads";
import { readMailboxMeta } from "../src/api/rev";
import { api, loginAs } from "./helpers";
import { deliver, mail, resetAll } from "./seed";

beforeEach(async () => {
  await resetAll();
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('mailbox_rev', '1')"),
    env.DB.prepare("DELETE FROM meta WHERE key = 'threading'"),
  ]);
});

async function seedTwoInOneThread(): Promise<{ ids: [string, string]; threadId: string }> {
  await deliver(mail("t1", "Lunch?"), "me@example.test");
  await deliver(mail("t2", "Re: Lunch?", { inReplyTo: "t1", from: "Bob <bob@example.com>" }), "me@example.test");
  await env.DB.batch([
    env.DB.prepare("UPDATE messages SET received_at = 1700000001000 WHERE message_id = 't1@example.com'"),
    env.DB.prepare("UPDATE messages SET received_at = 1700000002000 WHERE message_id = 't2@example.com'"),
  ]);
  const rows = (
    await env.DB.prepare("SELECT id, thread_id FROM messages ORDER BY received_at ASC").all<{
      id: string;
      thread_id: string;
    }>()
  ).results;
  expect(rows).toHaveLength(2);
  expect(rows[0]!.thread_id).toBe(rows[1]!.thread_id);
  return { ids: [rows[0]!.id, rows[1]!.id], threadId: rows[0]!.thread_id };
}

describe("threading preference, unthreaded listing/search, and single-message reader", () => {
  it("GET /api/me returns threading: true by default", async () => {
    const cookie = await loginAs();
    const res = await api("/api/me", { cookie });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { threading: boolean };
    expect(body.threading).toBe(true);
  });

  it("PUT /api/settings/preferences persists threading, updates /api/me, bumps mailbox_rev, and rejects invalid bodies", async () => {
    const cookie = await loginAs();
    const before = await readMailboxMeta(env.DB);
    expect(before).toMatchObject({ rev: 1, threading: true });

    const off = await api("/api/settings/preferences", {
      method: "PUT",
      cookie,
      body: JSON.stringify({ threading: false }),
    });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ threading: false });

    const meOff = (await (await api("/api/me", { cookie })).json()) as { threading: boolean };
    expect(meOff.threading).toBe(false);

    const afterOff = await readMailboxMeta(env.DB);
    expect(afterOff).toMatchObject({ rev: 2, threading: false });

    const on = await api("/api/settings/preferences", {
      method: "PUT",
      cookie,
      body: JSON.stringify({ threading: true }),
    });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ threading: true });
    expect(await readMailboxMeta(env.DB)).toMatchObject({ rev: 3, threading: true });

    for (const badBody of ["{}", '{"threading":"false"}', '{"threading":0}', "not-json"]) {
      const r = await api("/api/settings/preferences", {
        method: "PUT",
        cookie,
        body: badBody,
      });
      expect(r.status).toBe(400);
    }
  });

  it("GET /api/threads groups when threading: true and lists individual messages with cursor pagination when threading: false", async () => {
    const { ids, threadId } = await seedTwoInOneThread();
    const cookie = await loginAs();

    // Threaded (default): 1 row with count: 2
    const threadedRes = await api("/api/threads?view=inbox", { cookie });
    expect(threadedRes.status).toBe(200);
    const threaded = (await threadedRes.json()) as { threads: ThreadSummary[]; nextCursor: string | null };
    expect(threaded.threads).toHaveLength(1);
    expect(threaded.threads[0]!.count).toBe(2);
    expect(threaded.threads[0]!.threadId).toBe(threadId);
    expect(threaded.nextCursor).toBeNull();

    // Turn threading off
    expect(
      (
        await api("/api/settings/preferences", {
          method: "PUT",
          cookie,
          body: JSON.stringify({ threading: false }),
        })
      ).status,
    ).toBe(200);

    // Unthreaded: 2 rows with count: 1, distinct latestId, same threadId
    const unthreadedRes = await api("/api/threads?view=inbox", { cookie });
    expect(unthreadedRes.status).toBe(200);
    const unthreaded = (await unthreadedRes.json()) as { threads: ThreadSummary[]; nextCursor: string | null };
    expect(unthreaded.threads).toHaveLength(2);
    expect(unthreaded.threads.map((t) => t.count)).toEqual([1, 1]);
    expect(unthreaded.threads.map((t) => t.threadId)).toEqual([threadId, threadId]);
    expect(unthreaded.threads.map((t) => t.latestId)).toEqual([ids[1], ids[0]]);
    expect(unthreaded.nextCursor).toBeNull();

    // Cursor pagination with limit=1 returns both pages cleanly without duplicates
    const p1 = (await (await api("/api/threads?view=inbox&limit=1", { cookie })).json()) as {
      threads: ThreadSummary[];
      nextCursor: string | null;
    };
    expect(p1.threads).toHaveLength(1);
    expect(p1.threads[0]!.latestId).toBe(ids[1]);
    expect(p1.nextCursor).not.toBeNull();

    const p2 = (await (
      await api(`/api/threads?view=inbox&limit=1&cursor=${encodeURIComponent(p1.nextCursor!)}`, { cookie })
    ).json()) as { threads: ThreadSummary[]; nextCursor: string | null };
    expect(p2.threads).toHaveLength(1);
    expect(p2.threads[0]!.latestId).toBe(ids[0]);
    expect(p2.nextCursor).toBeNull();
  });

  it("GET /api/search respects threading preference", async () => {
    const { ids, threadId } = await seedTwoInOneThread();
    const cookie = await loginAs();

    // Threaded: 1 matching thread
    const threaded = (await (await api("/api/search?q=Lunch", { cookie })).json()) as { threads: ThreadSummary[] };
    expect(threaded.threads).toHaveLength(1);
    expect(threaded.threads[0]!.count).toBe(2);
    expect(threaded.threads[0]!.threadId).toBe(threadId);

    // Unthreaded: 2 matching messages
    await api("/api/settings/preferences", {
      method: "PUT",
      cookie,
      body: JSON.stringify({ threading: false }),
    });
    const unthreaded = (await (await api("/api/search?q=Lunch", { cookie })).json()) as { threads: ThreadSummary[] };
    expect(unthreaded.threads).toHaveLength(2);
    expect(unthreaded.threads.map((t) => t.count)).toEqual([1, 1]);
    expect(unthreaded.threads.map((t) => t.threadId)).toEqual([threadId, threadId]);
    expect(new Set(unthreaded.threads.map((t) => t.latestId))).toEqual(new Set(ids));
  });

  it("GET /api/messages/:id returns single message with threadId and 404 for unknown ID", async () => {
    const { ids, threadId } = await seedTwoInOneThread();
    const cookie = await loginAs();

    const r = await api(`/api/messages/${ids[0]}`, { cookie });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { messages: MessageMeta[] };
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]!.id).toBe(ids[0]);
    expect(body.messages[0]!.threadId).toBe(threadId);
    expect(body.messages[0]!.subject).toBe("Lunch?");

    const missing = await api("/api/messages/does-not-exist", { cookie });
    expect(missing.status).toBe(404);

    // GET /api/threads/:threadId also includes threadId on each message
    const tr = await api(`/api/threads/${threadId}`, { cookie });
    expect(tr.status).toBe(200);
    const tbody = (await tr.json()) as { messages: MessageMeta[] };
    expect(tbody.messages).toHaveLength(2);
    expect(tbody.messages.every((m) => m.threadId === threadId)).toBe(true);
  });
});
