import { Hono } from "hono";
import type { AppEnv } from "../app";
import { bumpMailboxRevStmt } from "../rev";
import { getExecutionCtx, notifyHub } from "../../live/hub";
import { leaveInboxIfTagged } from "../inbox";

/** Sender rules: new mail from an address gets a tag ("always tag mail from this sender"). Applied in ingest/handler.ts. */
export const senderRoutes = new Hono<AppEnv>();

const normAddress = (s: string) => s.trim().toLowerCase();
const validAddress = (s: string) => s.includes("@") && s.length <= 320;

/** GET /api/senders/tags -> { rules: [{ address, tagId, createdAt }] }, newest first. */
senderRoutes.get("/tags", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT address, tag_id, created_at FROM sender_tags ORDER BY created_at DESC, address, tag_id",
  ).all<{ address: string; tag_id: string; created_at: number }>();
  return c.json({ rules: results.map((r) => ({ address: r.address, tagId: r.tag_id, createdAt: r.created_at })) });
});

/** PUT /api/senders/:address/tags/:tagId { applyToExisting?: boolean } -> { affected } */
senderRoutes.put("/:address/tags/:tagId", async (c) => {
  const address = normAddress(c.req.param("address"));
  const tagId = c.req.param("tagId");
  if (!validAddress(address)) return c.json({ error: "bad_request" }, 400);
  let b: Record<string, unknown> = {};
  const text = await c.req.text();
  if (text) {
    try {
      b = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return c.json({ error: "bad_request" }, 400);
    }
  }
  if (b.applyToExisting !== undefined && typeof b.applyToExisting !== "boolean") return c.json({ error: "bad_request" }, 400);
  const db = c.env.DB;
  if (!(await db.prepare("SELECT 1 AS x FROM tags WHERE id = ?").bind(tagId).first())) return c.json({ error: "not_found" }, 404);
  const stmts: D1PreparedStatement[] = [
    db.prepare("INSERT OR IGNORE INTO sender_tags (address, tag_id, created_at) VALUES (?, ?, ?)").bind(address, tagId, Date.now()),
  ];
  let affected = 0;
  if (b.applyToExisting === true) {
    // Inbound, not trashed, not spam: the same mail the rule would have tagged on arrival.
    const where = "direction = 'in' AND lower(from_addr) = ? AND trashed_at IS NULL AND spam = 0";
    const n = await db
      .prepare(`SELECT count(*) AS n FROM messages WHERE ${where} AND id NOT IN (SELECT message_id FROM message_tags WHERE tag_id = ?)`)
      .bind(address, tagId)
      .first<{ n: number }>();
    affected = n?.n ?? 0;
    if (affected > 0) {
      stmts.push(
        db
          .prepare(`INSERT OR IGNORE INTO message_tags (message_id, tag_id, received_at) SELECT id, ?, received_at FROM messages WHERE ${where}`)
          .bind(tagId, address),
        // Tagged mail leaves the inbox.
        db.prepare(leaveInboxIfTagged(where)).bind(address),
        bumpMailboxRevStmt(db),
      );
    }
  }
  await db.batch(stmts);
  if (affected > 0) notifyHub(c.env, getExecutionCtx(c));
  return c.json({ affected });
});

senderRoutes.delete("/:address/tags/:tagId", async (c) => {
  await c.env.DB.prepare("DELETE FROM sender_tags WHERE address = ? AND tag_id = ?")
    .bind(normAddress(c.req.param("address")), c.req.param("tagId"))
    .run();
  return c.json({ ok: true });
});
