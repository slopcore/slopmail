import { Hono } from "hono";
import type { AppEnv } from "../app";
import { normaliseLocal, type AddressAction, type AddressRule } from "../../ingest/rules";
import { bumpMailboxRevStmt } from "../rev";
import { getExecutionCtx, notifyHub } from "../../live/hub";

export const addressRoutes = new Hono<AppEnv>();

interface Row {
  local_part: string;
  action: AddressAction;
  tag_id: string | null;
  skip_inbox: number;
  reviewed: number;
  first_seen: number;
  dropped_count: number;
  message_count: number;
}

const MAX_ADDRESSES_PAGE = 200;
const encAddrCursor = (firstSeen: number, local: string) => `${firstSeen}.${encodeURIComponent(local)}`;
function decAddrCursor(s: string): { firstSeen: number; local: string } | null {
  const m = /^(\d{1,16})\.(.+)$/.exec(s);
  if (!m) return null;
  try {
    return { firstSeen: Number(m[1]), local: decodeURIComponent(m[2]!) };
  } catch {
    return null;
  }
}

/** GET /api/addresses?cursor=&limit=50&unreviewed=1 -> { addresses, nextCursor }, ordered first_seen DESC, local_part. */
addressRoutes.get("/", async (c) => {
  const limitQ = c.req.query("limit");
  const limitN = limitQ === undefined ? 50 : Number(limitQ);
  if (!Number.isInteger(limitN) || limitN < 1) return c.json({ error: "bad_request" }, 400);
  const limit = Math.min(limitN, MAX_ADDRESSES_PAGE);
  const cursorQ = c.req.query("cursor");
  const cur = cursorQ === undefined ? null : decAddrCursor(cursorQ);
  if (cursorQ !== undefined && !cur) return c.json({ error: "bad_request" }, 400);
  const unreviewed = c.req.query("unreviewed") === "1";
  const r = await c.env.DB.prepare(
    `SELECT local_part, action, tag_id, skip_inbox, reviewed, first_seen, dropped_count, message_count FROM addresses
     WHERE ${unreviewed ? "reviewed = 0" : "1"}${cur ? " AND first_seen <= ? AND (first_seen < ? OR local_part > ?)" : ""}
     ORDER BY first_seen DESC, local_part LIMIT ?`,
  )
    .bind(...(cur ? [cur.firstSeen, cur.firstSeen, cur.local] : []), limit + 1)
    .all<Row>();
  const page = r.results.slice(0, limit);
  const last = page[page.length - 1];
  const addresses: (AddressRule & { firstSeen: number; messageCount: number; droppedCount: number })[] = page.map((a) => ({
    localPart: a.local_part,
    action: a.action,
    tagId: a.tag_id,
    skipInbox: a.skip_inbox === 1,
    reviewed: a.reviewed === 1,
    firstSeen: a.first_seen,
    messageCount: a.message_count,
    droppedCount: a.dropped_count,
  }));
  return c.json({ addresses, nextCursor: r.results.length > limit && last ? encAddrCursor(last.first_seen, last.local_part) : null });
});

addressRoutes.put("/:local", async (c) => {
  const local = normaliseLocal(c.req.param("local"));
  let b: Record<string, unknown>;
  try {
    b = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "bad_request" }, 400);
  }
  const action = b?.action;
  if (!local || (action !== "inbox" && action !== "tag" && action !== "delete") || typeof b.applyToExisting !== "boolean") {
    return c.json({ error: "bad_request" }, 400);
  }
  if (b.skipInbox !== undefined && typeof b.skipInbox !== "boolean") return c.json({ error: "bad_request" }, 400);
  let tagId: string | null = null;
  if (action === "tag") {
    if (typeof b.tagId !== "string" || !b.tagId) return c.json({ error: "bad_request" }, 400);
    const t = await c.env.DB.prepare("SELECT 1 AS x FROM tags WHERE id = ?").bind(b.tagId).first();
    if (!t) return c.json({ error: "not_found" }, 404);
    tagId = b.tagId;
  }
  const skipInbox = action === "tag" && b.skipInbox === true;
  const now = Date.now();
  const db = c.env.DB;
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO addresses (local_part, first_seen, reviewed, action, tag_id, skip_inbox) VALUES (?, ?, 1, ?, ?, ?)
         ON CONFLICT(local_part) DO UPDATE SET reviewed = 1, action = excluded.action, tag_id = excluded.tag_id, skip_inbox = excluded.skip_inbox`,
      )
      .bind(local, now, action, tagId, skipInbox ? 1 : 0),
  ];
  let affected = 0;
  if (b.applyToExisting && action !== "inbox") {
    const n = await db
      .prepare("SELECT count(*) AS n FROM messages WHERE recipient_local = ? AND trashed_at IS NULL")
      .bind(local)
      .first<{ n: number }>();
    affected = n?.n ?? 0;
    if (action === "delete") {
      stmts.push(db.prepare("UPDATE messages SET trashed_at = ? WHERE recipient_local = ? AND trashed_at IS NULL").bind(now, local));
    } else {
      stmts.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO message_tags (message_id, tag_id, received_at) SELECT id, ?, received_at FROM messages WHERE recipient_local = ? AND trashed_at IS NULL AND spam = 0",
          )
          .bind(tagId, local),
      );
      // Tagged mail leaves the inbox, with or without skip_inbox.
      stmts.push(db.prepare("UPDATE messages SET in_inbox = 0 WHERE recipient_local = ? AND trashed_at IS NULL AND spam = 0").bind(local));
    }
  }
  if (affected > 0) stmts.push(bumpMailboxRevStmt(db));
  await db.batch(stmts);
  if (affected > 0) notifyHub(c.env, getExecutionCtx(c));
  return c.json({ affected });
});

addressRoutes.post("/:local/review", async (c) => {
  const r = await c.env.DB.prepare("UPDATE addresses SET reviewed = 1 WHERE local_part = ?").bind(normaliseLocal(c.req.param("local"))).run();
  return (r.meta.changes ?? 0) > 0 ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
});
