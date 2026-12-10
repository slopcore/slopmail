import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { BADGE_MAX } from "../src/api/badge";
import { bumpMailboxRevStmt } from "../src/api/rev";
import { api, counting, loginAs } from "./helpers";
import { deliver, mail, resetAll } from "./seed";

beforeEach(async () => {
  await resetAll();
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('mailbox_rev', '1')"),
    env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('threading', '1')"),
  ]);
});

async function seedFolderMix() {
  // Inbox: 2 unread messages in the same thread (t1: a1, a2), 1 unread in another thread (t2: b1), 1 read (c1)
  await deliver(mail("a1", "Thread 1"), "me@example.test");
  await deliver(mail("a2", "Re: Thread 1", { inReplyTo: "a1", from: "Bob <bob@example.com>" }), "me@example.test");
  await deliver(mail("b1", "Thread 2"), "me@example.test");
  await deliver(mail("c1", "Read msg"), "me@example.test");
  await env.DB.prepare("UPDATE messages SET read = 1 WHERE message_id = 'c1@example.com'").run();

  // Sent: 2 unread outbound messages in the same thread
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, to_addrs, subject, message_id, thread_id, read, in_inbox, archived, spam)
       VALUES ('out1', 9001, 'k/out1', 'out', ?, 10, 'me@example.test', '["a@b.c"]', 'Out 1', 'out1@example.com', 'th-out', 0, 0, 0, 0)`,
    ).bind(now),
    env.DB.prepare(
      `INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, to_addrs, subject, message_id, thread_id, read, in_inbox, archived, spam)
       VALUES ('out2', 9002, 'k/out2', 'out', ?, 10, 'me@example.test', '["a@b.c"]', 'Re: Out 1', 'out2@example.com', 'th-out', 0, 0, 0, 0)`,
    ).bind(now + 1),
  ]);

  // Archive: 1 unread archived message
  await deliver(mail("arch1", "Archived"), "me@example.test");
  await env.DB.prepare("UPDATE messages SET archived = 1 WHERE message_id = 'arch1@example.com'").run();

  // Trash: 1 unread trashed message
  await deliver(mail("tr1", "Trashed"), "me@example.test");
  await env.DB.prepare("UPDATE messages SET trashed_at = ? WHERE message_id = 'tr1@example.com'").bind(now).run();

  // Spam: 1 unread spam message (not in inbox, not trashed)
  await deliver(mail("sp1", "Spammy"), "me@example.test");
  await env.DB.prepare("UPDATE messages SET spam = 1, in_inbox = 0 WHERE message_id = 'sp1@example.com'").run();
}

describe("GET /api/counts, /api/badge, and /api/notifications/latest", () => {
  it("requires a session", async () => {
    expect((await api("/api/counts")).status).toBe(401);
  });

  it("counts distinct unread threads per folder when threading = '1'", async () => {
    await seedFolderMix();
    const cookie = await loginAs();
    const r = await api("/api/counts", { cookie });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({
      rev: 8,
      changed: true,
      threading: true,
      counts: {
        inbox: 2, // (a1+a2) as 1 thread + b1 as 1 thread
        sent: 1, // (out1+out2) as 1 thread
        archive: 1,
        trash: 1,
        spam: 1,
        tags: {},
      },
    });

    const badge = (await (await api("/api/badge", { cookie })).json()) as { unread: number };
    expect(badge).toEqual({ unread: 2 });

    const notif = (await (await api("/api/notifications/latest", { cookie })).json()) as {
      unread: number;
      threading: boolean;
      items: unknown[];
    };
    expect(notif.threading).toBe(true);
    expect(notif.unread).toBe(2);
  });

  it("counts individual unread messages when meta.threading = '0'", async () => {
    await seedFolderMix();
    await env.DB.prepare("UPDATE meta SET value = '0' WHERE key = 'threading'").run();
    const cookie = await loginAs();

    const r = await api("/api/counts", { cookie });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      rev: 8,
      changed: true,
      threading: false,
      counts: {
        inbox: 3, // a1, a2, b1
        sent: 2, // out1, out2
        archive: 1,
        trash: 1,
        spam: 1,
        tags: {},
      },
    });

    const badge = (await (await api("/api/badge", { cookie })).json()) as { unread: number };
    expect(badge).toEqual({ unread: 3 });

    const notif = (await (await api("/api/notifications/latest", { cookie })).json()) as {
      unread: number;
      threading: boolean;
      items: unknown[];
    };
    expect(notif.threading).toBe(false);
    expect(notif.unread).toBe(3);
  });

  it("short-circuits when ?since=<currentRev> and returns changed: true after bumpMailboxRevStmt", async () => {
    await seedFolderMix();
    const cookie = await loginAs();

    const first = (await (await api("/api/counts", { cookie })).json()) as { rev: number; changed: boolean };
    expect(first.changed).toBe(true);
    const rev1 = first.rev;

    // With matching since, should not run folder count queries
    const { db, calls } = counting(env.DB);
    const wrappedEnv = Object.assign(Object.create(Object.getPrototypeOf(env)), env, { DB: db });
    const unchanged = await api(`/api/counts?since=${rev1}`, { cookie, env: wrappedEnv });
    expect(unchanged.status).toBe(200);
    const unchangedBody = (await unchanged.json()) as Record<string, unknown>;
    expect(unchangedBody).toMatchObject({ rev: rev1, changed: false });
    expect("counts" in unchangedBody).toBe(false);
    // 1 call for session check + 1 call for meta lookup = 2 calls (no batch count queries)
    expect(calls()).toBe(2);

    await bumpMailboxRevStmt(env.DB).run();

    const afterBump = await api(`/api/counts?since=${rev1}`, { cookie });
    expect(afterBump.status).toBe(200);
    const afterBody = (await afterBump.json()) as { rev: number; changed: boolean; threading: boolean; counts: unknown };
    expect(afterBody.changed).toBe(true);
    expect(afterBody.rev).toBe(rev1 + 1);
    expect(afterBody.threading).toBe(true);
    expect(afterBody.counts).toBeDefined();
  });

  it("excludes trashed and spam messages from tag unread counts and respects threading", async () => {
    await deliver(mail("t1a", "Tagged 1"), "me@example.test");
    await deliver(mail("t1b", "Re: Tagged 1", { inReplyTo: "t1a" }), "me@example.test");
    await deliver(mail("t2", "Tagged trashed"), "me@example.test");
    await deliver(mail("t3", "Tagged spam"), "me@example.test");
    await deliver(mail("t4", "Tagged read"), "me@example.test");

    await env.DB.prepare("INSERT INTO tags (id, name) VALUES ('tag-work', 'work')").run();
    const rows = (
      await env.DB.prepare("SELECT id, message_id, received_at FROM messages").all<{
        id: string;
        message_id: string;
        received_at: number;
      }>()
    ).results;
    const byMid = new Map(rows.map((r) => [r.message_id, r]));
    const now = Date.now();
    await env.DB.batch([
      ...rows.map((r) =>
        env.DB.prepare("INSERT INTO message_tags (message_id, tag_id, received_at) VALUES (?, 'tag-work', ?)").bind(r.id, r.received_at),
      ),
      env.DB.prepare("UPDATE messages SET trashed_at = ? WHERE id = ?").bind(now, byMid.get("t2@example.com")!.id),
      env.DB.prepare("UPDATE messages SET spam = 1, in_inbox = 0 WHERE id = ?").bind(byMid.get("t3@example.com")!.id),
      env.DB.prepare("UPDATE messages SET read = 1 WHERE id = ?").bind(byMid.get("t4@example.com")!.id),
    ]);

    const cookie = await loginAs();
    // Threaded: t1a + t1b share a thread -> 1; t2 trashed -> excluded; t3 spam -> excluded; t4 read -> excluded
    const threaded = (await (await api("/api/counts", { cookie })).json()) as { counts: { tags: Record<string, number> } };
    expect(threaded.counts.tags).toEqual({ "tag-work": 1 });

    // Unthreaded: t1a and t1b count separately -> 2
    await env.DB.prepare("UPDATE meta SET value = '0' WHERE key = 'threading'").run();
    const unthreaded = (await (await api("/api/counts", { cookie })).json()) as { counts: { tags: Record<string, number> } };
    expect(unthreaded.counts.tags).toEqual({ "tag-work": 2 });
  });

  it("caps folder and tag counts at BADGE_MAX (999)", async () => {
    await env.DB.prepare("INSERT INTO tags (id, name) VALUES ('tag-bulk', 'bulk')").run();
    const total = BADGE_MAX + 5;
    const now = Date.now();
    const chunkSize = 100;
    for (let start = 0; start < total; start += chunkSize) {
      const end = Math.min(start + chunkSize, total);
      const stmts: D1PreparedStatement[] = [];
      for (let i = start; i < end; i++) {
        const id = `bulk-${i}`;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, to_addrs, subject, message_id, thread_id, read, in_inbox, archived, spam)
             VALUES (?, ?, ?, 'in', ?, 10, 's@example.com', '["me@example.test"]', 'sub', ?, ?, 0, 1, 0, 0)`,
          ).bind(id, 20000 + i, `k/${id}`, now + i, `${id}@example.com`, `th-${id}`),
        );
        stmts.push(
          env.DB.prepare("INSERT INTO message_tags (message_id, tag_id, received_at) VALUES (?, 'tag-bulk', ?)").bind(id, now + i),
        );
      }
      await env.DB.batch(stmts);
    }

    const cookie = await loginAs();
    const res = (await (await api("/api/counts", { cookie })).json()) as {
      counts: { inbox: number; tags: Record<string, number> };
    };
    expect(res.counts.inbox).toBe(BADGE_MAX);
    expect(res.counts.tags["tag-bulk"]).toBe(BADGE_MAX);

    const badge = (await (await api("/api/badge", { cookie })).json()) as { unread: number };
    expect(badge.unread).toBe(BADGE_MAX);
  });
});
