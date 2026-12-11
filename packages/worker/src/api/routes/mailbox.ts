import { Hono } from "hono";
import type { AppEnv } from "../app";
import { newId } from "../../util/ids";
import { avatarUrl, senderFace } from "../../avatars/domain";
import { MAX_THREADS_PAGE, chunk, decodeCursor, listMessageSummaries, listThreadSummaries, parseView, viewWhere, type MessageMeta, type SpamCheck } from "../threads";
import { readThreading } from "../badge";
import { bumpMailboxRevStmt } from "../rev";
import { getExecutionCtx, notifyHub } from "../../live/hub";
import { emptyTrash } from "../../cron/purge";
import { HAS_NO_TAGS, leaveInboxIfTagged } from "../inbox";

export const mailboxRoutes = new Hono<AppEnv>();

const bad = (c: { json: (b: unknown, s: 400) => Response }) => c.json({ error: "bad_request" }, 400);
const notFound = (c: { json: (b: unknown, s: 404) => Response }) => c.json({ error: "not_found" }, 404);

async function body(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown> | null> {
  try {
    const b = await c.req.json();
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
const isIds = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 500 && v.every((x) => typeof x === "string" && x.length > 0);

/**
 * GET /api/threads?view=&cursor=&limit= -> { threads, nextCursor: string | null }.
 * The cursor is opaque ("<latestAt>.<messageId>"). nextCursor is null only when nothing older remains. A page can be
 * short or even empty with a non-null nextCursor: each request spends a bounded D1 budget (see MAX_D1_CALLS), so
 * clients must keep fetching with the returned cursor until it is null.
 */
mailboxRoutes.get("/threads", async (c) => {
  const view = parseView(c.req.query("view"));
  if (!view) return bad(c);
  const cursorQ = c.req.query("cursor");
  const cursor = cursorQ === undefined ? null : decodeCursor(cursorQ);
  if (cursorQ !== undefined && !cursor) return bad(c);
  const limitQ = c.req.query("limit");
  const limitN = limitQ === undefined ? 50 : Number(limitQ);
  if (!Number.isInteger(limitN) || limitN < 1) return bad(c);
  const threaded = await readThreading(c.env.DB);
  const list = threaded ? listThreadSummaries : listMessageSummaries;
  const r = await list(c.env.DB, viewWhere(view), { cursor, limit: Math.min(limitN, MAX_THREADS_PAGE), ownDomain: c.env.DOMAIN });
  return c.json(r);
});

interface MsgRow {
  id: string;
  thread_id: string;
  direction: "in" | "out";
  received_at: number;
  from_addr: string;
  from_name: string | null;
  to_addrs: string;
  cc_addrs: string;
  subject: string;
  read: number;
  archived: number;
  trashed_at: number | null;
  recipient_local: string | null;
  auth_results: string | null;
  has_attachments: number;
  spam: number;
  spam_score: number | null;
  spam_check: SpamCheck | null;
}

function parseJson<T>(s: string | null, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

async function toMessageMeta(r: MsgRow, tagIds: string[], ownDomain: string): Promise<MessageMeta> {
  return {
    id: r.id,
    threadId: r.thread_id,
    direction: r.direction,
    receivedAt: r.received_at,
    fromAddr: r.from_addr,
    fromName: r.from_name,
    to: parseJson<string[]>(r.to_addrs, []),
    cc: parseJson<string[]>(r.cc_addrs, []),
    subject: r.subject,
    read: r.read === 1,
    archived: r.archived === 1,
    trashedAt: r.trashed_at,
    recipientLocal: r.recipient_local,
    tagIds,
    auth: parseJson<MessageMeta["auth"]>(r.auth_results, null),
    avatar: await avatarUrl(
      senderFace(
        { direction: r.direction, fromAddr: r.from_addr, spam: r.spam === 1, auth: parseJson<MessageMeta["auth"]>(r.auth_results, null) },
        ownDomain,
      ),
    ),
    hasAttachments: r.has_attachments === 1,
    spam: r.spam === 1,
    spamScore: r.spam_score,
    spamCheck: r.spam_check,
  };
}

mailboxRoutes.get("/threads/:threadId", async (c) => {
  const tid = c.req.param("threadId");
  const includeTrash = c.req.query("trash") === "1";
  const spamOnly = c.req.query("spam") === "1";
  // Trash shows everything deleted, spam or not; otherwise spam and non-spam are separate lists.
  const spamClause = spamOnly ? "AND spam = 1" : includeTrash ? "" : "AND spam = 0";
  const [msgs, tags] = await c.env.DB.batch<any>([
    c.env.DB
      .prepare(
        `SELECT id, thread_id, direction, received_at, from_addr, from_name, to_addrs, cc_addrs, subject, read, archived, trashed_at,
                recipient_local, auth_results, has_attachments, spam, spam_score, spam_check
         FROM messages WHERE thread_id = ? ${spamClause} ${includeTrash ? "" : "AND trashed_at IS NULL"} ORDER BY received_at, id`,
      )
      .bind(tid),
    c.env.DB
      .prepare("SELECT mt.message_id, mt.tag_id FROM message_tags mt JOIN messages m ON m.id = mt.message_id WHERE m.thread_id = ?")
      .bind(tid),
  ]);
  const rows = (msgs as D1Result<MsgRow>).results;
  if (rows.length === 0) {
    const any = await c.env.DB.prepare("SELECT 1 AS x FROM messages WHERE thread_id = ? LIMIT 1").bind(tid).first();
    if (!any) return notFound(c);
  }
  const tagsBy = new Map<string, string[]>();
  for (const t of (tags as D1Result<{ message_id: string; tag_id: string }>).results) {
    const l = tagsBy.get(t.message_id);
    if (l) l.push(t.tag_id);
    else tagsBy.set(t.message_id, [t.tag_id]);
  }
  const messages: MessageMeta[] = await Promise.all(rows.map((r) => toMessageMeta(r, (tagsBy.get(r.id) ?? []).sort(), c.env.DOMAIN)));
  return c.json({ messages });
});

mailboxRoutes.get("/messages/:id", async (c) => {
  const id = c.req.param("id");
  const [msgs, tags] = await c.env.DB.batch<any>([
    c.env.DB
      .prepare(
        `SELECT id, thread_id, direction, received_at, from_addr, from_name, to_addrs, cc_addrs, subject, read, archived, trashed_at,
                recipient_local, auth_results, has_attachments, spam, spam_score, spam_check
         FROM messages WHERE id = ?`,
      )
      .bind(id),
    c.env.DB.prepare("SELECT tag_id FROM message_tags WHERE message_id = ?").bind(id),
  ]);
  const row = (msgs as D1Result<MsgRow>).results[0];
  if (!row) return notFound(c);
  const tagIds = (tags as D1Result<{ tag_id: string }>).results.map((t) => t.tag_id).sort();
  return c.json({ messages: [await toMessageMeta(row, tagIds, c.env.DOMAIN)] });
});

mailboxRoutes.get("/messages/:id/raw", async (c) => {
  const row = await c.env.DB.prepare("SELECT r2_key, direction FROM messages WHERE id = ?")
    .bind(c.req.param("id"))
    .first<{ r2_key: string; direction: "in" | "out" }>();
  if (!row) return notFound(c);
  const obj = await c.env.MAIL.get(row.r2_key);
  if (!obj) return notFound(c);
  return new Response(obj.body, {
    headers: {
      "Content-Type": row.direction === "in" ? "message/rfc822" : "application/vnd.slopmail.sent+json",
      "Content-Length": String(obj.size),
      "Cache-Control": "private, no-store",
      // The bytes are the sender's: if this URL is ever opened directly it must download, never render.
      "Content-Disposition": `attachment; filename="${row.direction === "in" ? "message.eml" : "message.json"}"`,
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

mailboxRoutes.patch("/messages", async (c) => {
  const b = await body(c);
  if (!b || !isIds(b.ids) || !b.set || typeof b.set !== "object") return bad(c);
  const set = b.set as Record<string, unknown>;
  const cols: string[] = [];
  const vals: unknown[] = [];
  if ("read" in set) {
    if (typeof set.read !== "boolean") return bad(c);
    cols.push("read = ?");
    vals.push(set.read ? 1 : 0);
  }
  if ("archived" in set) {
    if (typeof set.archived !== "boolean") return bad(c);
    // Only inbound mail ever belongs in the inbox; un-archiving sent mail must not put it there.
    // Spam rows keep archived = 0: archiving must not hide them from the inbox once they are rescued.
    // Tagged mail lives under its tags, not the inbox, so un-archiving it brings it back there and to All Mail.
    cols.push("archived = CASE WHEN spam = 1 THEN archived ELSE ? END", `in_inbox = CASE WHEN direction = 'in' AND spam = 0 AND ${HAS_NO_TAGS} THEN ? ELSE 0 END`);
    vals.push(set.archived ? 1 : 0, set.archived ? 0 : 1);
  }
  if ("trashed" in set) {
    if (typeof set.trashed !== "boolean") return bad(c);
    // Re-trashing keeps the original timestamp so the 30-day purge clock is not reset.
    cols.push(set.trashed ? "trashed_at = COALESCE(trashed_at, ?)" : "trashed_at = ?");
    vals.push(set.trashed ? Date.now() : null);
  }
  if (cols.length === 0) return bad(c);
  if (b.ids.length === 0) return c.json({ updated: 0 });
  const stmts = chunk(b.ids).map((ids) =>
    c.env.DB.prepare(`UPDATE messages SET ${cols.join(", ")} WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...vals, ...ids),
  );
  const updateCount = stmts.length;
  stmts.push(bumpMailboxRevStmt(c.env.DB));
  const res = await c.env.DB.batch(stmts);
  const updated = res.slice(0, updateCount).reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  notifyHub(c.env, getExecutionCtx(c));
  return c.json({ updated });
});

/**
 * Deletes forever everything that was in the trash when the owner asked. The first call fixes that moment and returns
 * it as `before`; a large trash takes several calls, each passing `before` back, while `more` is true.
 */
mailboxRoutes.post("/trash/empty", async (c) => {
  const b = await body(c);
  const now = Date.now();
  const given = b?.before;
  if (given !== undefined && (typeof given !== "number" || !Number.isFinite(given))) return bad(c);
  const before = Math.min(given ?? now, now);
  const r = await emptyTrash(c.env, before + 1);
  if (r.deleted) notifyHub(c.env, getExecutionCtx(c));
  return c.json({ ...r, before });
});

mailboxRoutes.post("/messages/tags", async (c) => {
  const b = await body(c);
  if (!b || !isIds(b.ids)) return bad(c);
  const add = b.add ?? [];
  const remove = b.remove ?? [];
  const small = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 20 && v.every((x) => typeof x === "string" && x.length > 0);
  if (!small(add) || !small(remove)) return bad(c);
  if (add.length > 0) {
    const found = await c.env.DB.prepare(`SELECT id FROM tags WHERE id IN (${add.map(() => "?").join(",")})`).bind(...add).all<{ id: string }>();
    if (found.results.length !== new Set(add).size) return notFound(c);
  }
  const stmts: D1PreparedStatement[] = [];
  for (const ids of chunk(b.ids)) {
    const marks = ids.map(() => "?").join(",");
    for (const t of new Set(add)) {
      stmts.push(
        c.env.DB.prepare(`INSERT OR IGNORE INTO message_tags (message_id, tag_id, received_at) SELECT id, ?, received_at FROM messages WHERE id IN (${marks})`).bind(t, ...ids),
      );
    }
    for (const t of new Set(remove)) {
      stmts.push(c.env.DB.prepare(`DELETE FROM message_tags WHERE tag_id = ? AND message_id IN (${marks})`).bind(t, ...ids));
    }
    // A message that just lost its last tag returns to the inbox (unless archived): the inbox is untagged mail.
    if (remove.length > 0) stmts.push(c.env.DB.prepare(restoreOrphans(`id IN (${marks})`)).bind(...ids));
    // The inbox only holds untagged mail: tagging a message moves it out (it still shows under the tag and in All Mail).
    if (add.length > 0) stmts.push(c.env.DB.prepare(leaveInboxIfTagged(`id IN (${marks})`)).bind(...ids));
  }
  if (stmts.length > 0) {
    stmts.push(bumpMailboxRevStmt(c.env.DB));
    await c.env.DB.batch(stmts);
    notifyHub(c.env, getExecutionCtx(c));
  }
  return c.json({ ok: true });
});

interface TagRow {
  id: string;
  name: string;
  color: string | null;
}

mailboxRoutes.get("/tags", async (c) => {
  const r = await c.env.DB.prepare("SELECT id, name, color FROM tags ORDER BY name COLLATE NOCASE").all<TagRow>();
  return c.json({ tags: r.results });
});

/** UPDATE that returns tag-less hidden inbound mail (matching `cond`) to the inbox. Run after the message_tags deletes. */
const restoreOrphans = (cond: string, extra = ""): string =>
  `UPDATE messages SET in_inbox = 1 WHERE ${cond} AND direction = 'in' AND spam = 0 AND in_inbox = 0 AND archived = 0
   AND NOT EXISTS (SELECT 1 FROM message_tags r WHERE r.message_id = messages.id${extra})`;

const validName = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v.trim().length <= 64;
const validColor = (v: unknown): v is string | null => v === null || (typeof v === "string" && v.length <= 32);
const isUnique = (e: unknown) => String(e instanceof Error ? `${e.message} ${(e as { cause?: unknown }).cause ?? ""}` : e).includes("UNIQUE");

mailboxRoutes.post("/tags", async (c) => {
  const b = await body(c);
  if (!b || !validName(b.name) || (b.color !== undefined && !validColor(b.color))) return bad(c);
  const tag: TagRow = { id: newId(), name: b.name.trim(), color: (b.color as string | null | undefined) ?? null };
  try {
    await c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO tags (id, name, color) VALUES (?, ?, ?)").bind(tag.id, tag.name, tag.color),
      bumpMailboxRevStmt(c.env.DB),
    ]);
  } catch (e) {
    if (isUnique(e)) return c.json({ error: "conflict" }, 409);
    throw e;
  }
  notifyHub(c.env, getExecutionCtx(c));
  return c.json({ tag });
});

mailboxRoutes.patch("/tags/:id", async (c) => {
  const b = await body(c);
  if (!b || ("name" in b && !validName(b.name)) || ("color" in b && !validColor(b.color))) return bad(c);
  const cur = await c.env.DB.prepare("SELECT id, name, color FROM tags WHERE id = ?").bind(c.req.param("id")).first<TagRow>();
  if (!cur) return notFound(c);
  const next: TagRow = {
    id: cur.id,
    name: "name" in b ? (b.name as string).trim() : cur.name,
    color: "color" in b ? (b.color as string | null) : cur.color,
  };
  try {
    await c.env.DB.prepare("UPDATE tags SET name = ?, color = ? WHERE id = ?").bind(next.name, next.color, next.id).run();
  } catch (e) {
    if (isUnique(e)) return c.json({ error: "conflict" }, 409);
    throw e;
  }
  return c.json({ tag: next });
});

mailboxRoutes.delete("/tags/:id", async (c) => {
  const id = c.req.param("id");
  const exists = await c.env.DB.prepare("SELECT 1 AS x FROM tags WHERE id = ?").bind(id).first();
  if (!exists) return notFound(c);
  await c.env.DB.batch([
    // Before the delete: messages whose only tag is this one go back to the inbox.
    c.env.DB.prepare(restoreOrphans("id IN (SELECT message_id FROM message_tags WHERE tag_id = ?)", " AND r.tag_id != ?")).bind(id, id),
    c.env.DB.prepare("DELETE FROM message_tags WHERE tag_id = ?").bind(id),
    c.env.DB.prepare("UPDATE addresses SET tag_id = NULL, action = CASE WHEN action = 'tag' THEN 'inbox' ELSE action END, skip_inbox = 0 WHERE tag_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM sender_tags WHERE tag_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM tags WHERE id = ?").bind(id),
    bumpMailboxRevStmt(c.env.DB),
  ]);
  notifyHub(c.env, getExecutionCtx(c));
  return c.json({ ok: true });
});
