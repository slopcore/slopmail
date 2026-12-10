import { Hono } from "hono";
import type { AppEnv } from "../app";
import { isAllowedPushEndpoint } from "../../push/endpoint";
import { folderUnreadCounts, readThreading, unreadCount } from "../badge";
import { readMailboxMeta } from "../rev";

export const pushRoutes = new Hono<AppEnv>();

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

pushRoutes.post("/push/subscribe", async (c) => {
  const b = (await c.req.json().catch(() => null)) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  const endpoint = b?.endpoint;
  const p256dh = b?.keys?.p256dh;
  const auth = b?.keys?.auth;
  if (!isAllowedPushEndpoint(endpoint) || !nonEmpty(p256dh) || !nonEmpty(auth)) return c.json({ error: "bad_request" }, 400);
  await c.env.DB.prepare(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
  )
    .bind(endpoint, p256dh, auth, Date.now())
    .run();
  return c.json({ ok: true });
});

pushRoutes.post("/push/unsubscribe", async (c) => {
  const b = (await c.req.json().catch(() => null)) as { endpoint?: unknown } | null;
  if (!nonEmpty(b?.endpoint)) return c.json({ error: "bad_request" }, 400);
  await c.env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(b.endpoint).run();
  return c.json({ ok: true });
});

/** App icon badge count (Badging API). */
pushRoutes.get("/badge", async (c) => c.json({ unread: await unreadCount(c.env.DB) }));

/** Per-folder and per-tag unread counts, with cheap ?since=<rev> short-circuit. `topics` always comes back (see live/topics.ts). */
pushRoutes.get("/counts", async (c) => {
  const { rev, threading, topics } = await readMailboxMeta(c.env.DB);
  const sinceRaw = c.req.query("since");
  if (sinceRaw !== undefined && /^\d+$/.test(sinceRaw) && Number(sinceRaw) === rev) {
    return c.json({ rev, changed: false, topics });
  }
  const counts = await folderUnreadCounts(c.env.DB, threading);
  return c.json({ rev, changed: true, threading, counts, topics });
});

pushRoutes.get("/notifications/latest", async (c) => {
  const threading = await readThreading(c.env.DB);
  const unread = unreadCount(c.env.DB, threading);
  const r = await c.env.DB.prepare(
    `SELECT id, thread_id, from_name, from_addr, subject, received_at FROM messages
     WHERE read = 0 AND in_inbox = 1 AND archived = 0 AND trashed_at IS NULL AND direction = 'in' AND received_at >= ?
     ORDER BY received_at DESC, id DESC LIMIT 5`,
  )
    .bind(Date.now() - 10 * 60 * 1000)
    .all<{ id: string; thread_id: string; from_name: string | null; from_addr: string; subject: string; received_at: number }>();
  return c.json({
    unread: await unread,
    threading,
    items: r.results.map((m) => ({
      id: m.id,
      threadId: m.thread_id,
      fromName: m.from_name,
      fromAddr: m.from_addr,
      subject: m.subject,
      receivedAt: m.received_at,
    })),
  });
});
