import { Hono } from "hono";
import type { AppEnv } from "../app";
import { spamSettings } from "../../spam/decide";
import { chunk } from "../threads";
import { bumpMailboxRevStmt } from "../rev";
import { getExecutionCtx, notifyHub } from "../../live/hub";
import { HAS_NO_TAGS } from "../inbox";

export const spamRoutes = new Hono<AppEnv>();

const bad = (c: { json: (b: unknown, s: 400) => Response }) => c.json({ error: "bad_request" }, 400);

async function body(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown> | null> {
  try {
    const b = await c.req.json();
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
const isIds = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 500 && v.every((x) => typeof x === "string" && x.length > 0);

const marks = (xs: unknown[]) => xs.map(() => "?").join(",");

/** Messages per sender address, for bumping spam_senders once per message. */
function tally(rows: { from_addr: string }[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) {
    const a = r.from_addr.toLowerCase();
    m.set(a, (m.get(a) ?? 0) + 1);
  }
  return m;
}

/** Moves inbound spam among `ids` back to where its address rule puts it. Returns the ids that moved. */
async function notSpam(db: D1Database, ids: string[]): Promise<string[]> {
  const moved: string[] = [];
  for (const part of chunk(ids)) {
    const m = marks(part);
    const { results } = await db
      .prepare(`SELECT id, from_addr FROM messages WHERE id IN (${m}) AND direction = 'in' AND spam = 1`)
      .bind(...part)
      .all<{ id: string; from_addr: string }>();
    if (results.length === 0) continue;
    moved.push(...results.map((r) => r.id));
    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO message_tags (message_id, tag_id, received_at)
           SELECT m.id, a.tag_id, m.received_at FROM messages m JOIN addresses a ON a.local_part = m.recipient_local
           WHERE m.id IN (${m}) AND m.direction = 'in' AND m.spam = 1 AND a.action = 'tag' AND a.tag_id IS NOT NULL`,
        )
        .bind(...part),
      db
        .prepare(
          `UPDATE messages SET spam = 0, spam_at = NULL,
             in_inbox = CASE WHEN EXISTS (SELECT 1 FROM addresses a WHERE a.local_part = messages.recipient_local AND a.skip_inbox = 1)
                               OR NOT ${HAS_NO_TAGS} THEN 0 ELSE 1 END
           WHERE id IN (${m}) AND direction = 'in' AND spam = 1`,
        )
        .bind(...part),
      ...[...tally(results)].map(([addr, n]) =>
        db
          .prepare(
            "INSERT INTO spam_senders (address, marked_not_spam) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET marked_not_spam = marked_not_spam + excluded.marked_not_spam",
          )
          .bind(addr, n),
      ),
      bumpMailboxRevStmt(db),
    ]);
  }
  return moved;
}

/**
 * Reverses notSpam (and the allow listing that came with it). Unlike markSpam this is not a new judgement about the
 * sender: it takes back the not-spam count and leaves sent_recipients alone. `disallow` is only the addresses the
 * undone action added.
 */
async function undoNotSpam(db: D1Database, ids: string[], disallow: string[]): Promise<number> {
  const now = Date.now();
  let updated = 0;
  for (const part of chunk(ids)) {
    const m = marks(part);
    const { results } = await db
      .prepare(`SELECT from_addr FROM messages WHERE id IN (${m}) AND direction = 'in' AND spam = 0`)
      .bind(...part)
      .all<{ from_addr: string }>();
    if (results.length === 0) continue;
    updated += results.length;
    await db.batch([
      db.prepare(`UPDATE messages SET spam = 1, spam_at = ?, in_inbox = 0, archived = 0 WHERE id IN (${m}) AND direction = 'in' AND spam = 0`).bind(now, ...part),
      ...[...tally(results)].map(([addr, n]) =>
        db.prepare("UPDATE spam_senders SET marked_not_spam = MAX(marked_not_spam - ?, 0) WHERE address = ?").bind(n, addr),
      ),
      bumpMailboxRevStmt(db),
    ]);
  }
  for (const part of chunk(disallow)) {
    await db.batch(part.map((a) => db.prepare("DELETE FROM spam_allow WHERE address = ?").bind(a.toLowerCase())));
  }
  return updated;
}

/** Files inbound non-spam among `ids` as spam and withdraws trust from their senders. Returns how many moved. */
async function markSpam(db: D1Database, ids: string[]): Promise<number> {
  const now = Date.now();
  let updated = 0;
  for (const part of chunk(ids)) {
    const m = marks(part);
    const { results } = await db
      .prepare(`SELECT from_addr FROM messages WHERE id IN (${m}) AND direction = 'in' AND spam = 0`)
      .bind(...part)
      .all<{ from_addr: string }>();
    if (results.length === 0) continue;
    updated += results.length;
    await db.batch([
      db.prepare(`UPDATE messages SET spam = 1, spam_at = ?, in_inbox = 0, archived = 0 WHERE id IN (${m}) AND direction = 'in' AND spam = 0`).bind(now, ...part),
      ...[...tally(results)].flatMap(([addr, n]) => [
        db
          .prepare(
            "INSERT INTO spam_senders (address, marked_spam) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET marked_spam = marked_spam + excluded.marked_spam",
          )
          .bind(addr, n),
        db.prepare("DELETE FROM spam_allow WHERE address = ?").bind(addr),
        db.prepare("DELETE FROM sent_recipients WHERE address = ?").bind(addr),
      ]),
      bumpMailboxRevStmt(db),
    ]);
  }
  return updated;
}

spamRoutes.post("/not-spam", async (c) => {
  const b = await body(c);
  if (!b || !isIds(b.ids)) return bad(c);
  const updated = (await notSpam(c.env.DB, b.ids)).length;
  if (updated > 0) notifyHub(c.env, getExecutionCtx(c));
  return c.json({ updated });
});

spamRoutes.post("/undo-not-spam", async (c) => {
  const b = await body(c);
  if (!b || !isIds(b.ids) || (b.disallow !== undefined && !isIds(b.disallow))) return bad(c);
  const updated = await undoNotSpam(c.env.DB, b.ids, (b.disallow as string[] | undefined) ?? []);
  if (updated > 0) notifyHub(c.env, getExecutionCtx(c));
  return c.json({ updated });
});

spamRoutes.post("/mark", async (c) => {
  const b = await body(c);
  if (!b || !isIds(b.ids)) return bad(c);
  const updated = await markSpam(c.env.DB, b.ids);
  if (updated > 0) notifyHub(c.env, getExecutionCtx(c));
  return c.json({ updated });
});

spamRoutes.post("/allow", async (c) => {
  const b = await body(c);
  if (!b || !isIds(b.ids) || (b.rescueOthers !== undefined && typeof b.rescueOthers !== "boolean")) return bad(c);
  const db = c.env.DB;
  const found = new Set<string>();
  for (const part of chunk(b.ids)) {
    const { results } = await db
      .prepare(`SELECT DISTINCT lower(from_addr) AS a FROM messages WHERE id IN (${marks(part)}) AND direction = 'in'`)
      .bind(...part)
      .all<{ a: string }>();
    for (const r of results) found.add(r.a);
  }
  const allowed = [...found];
  const moved = await notSpam(db, b.ids);
  const already = new Set<string>();
  for (const part of chunk(allowed)) {
    const { results } = await db.prepare(`SELECT address FROM spam_allow WHERE address IN (${marks(part)})`).bind(...part).all<{ address: string }>();
    for (const r of results) already.add(r.address);
  }
  const now = Date.now();
  for (const part of chunk(allowed)) {
    await db.batch(part.map((a) => db.prepare("INSERT OR IGNORE INTO spam_allow (address, created_at) VALUES (?, ?)").bind(a, now)));
  }
  if (b.rescueOthers === true) {
    for (const part of chunk(allowed)) {
      const { results } = await db
        .prepare(`SELECT id FROM messages WHERE direction = 'in' AND spam = 1 AND lower(from_addr) IN (${marks(part)})`)
        .bind(...part)
        .all<{ id: string }>();
      moved.push(
        ...(await notSpam(
          db,
          results.map((r) => r.id),
        )),
      );
    }
  }
  if (moved.length > 0) notifyHub(c.env, getExecutionCtx(c));
  // `moved` and `added` are what an undo has to reverse.
  return c.json({ updated: moved.length, allowed, moved, added: allowed.filter((a) => !already.has(a)) });
});

spamRoutes.get("/allow", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT address, created_at FROM spam_allow ORDER BY created_at DESC, address").all<{
    address: string;
    created_at: number;
  }>();
  return c.json({ addresses: results.map((r) => ({ address: r.address, createdAt: r.created_at })) });
});

spamRoutes.delete("/allow/:address", async (c) => {
  await c.env.DB.prepare("DELETE FROM spam_allow WHERE address = ?").bind(c.req.param("address").toLowerCase()).run();
  return c.json({ ok: true });
});

// What the spam check knows about senders, so the owner can see and correct it (see spam/decide.ts).
const PAGE = 50;

/** One page ordered by address. `next` is the cursor for `?after=`, or null on the last page. */
function paged<T extends { address: string }>(rows: T[]): { rows: T[]; next: string | null } {
  const page = rows.slice(0, PAGE);
  return { rows: page, next: rows.length > PAGE ? page[page.length - 1]!.address : null };
}

/** Senders the owner has judged. Others only have a received count, which isn't a choice anyone made. */
spamRoutes.get("/senders", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT address, received, marked_spam, marked_not_spam FROM spam_senders WHERE (marked_spam > 0 OR marked_not_spam > 0) AND address > ? ORDER BY address LIMIT ?",
  )
    .bind(c.req.query("after") ?? "", PAGE + 1)
    .all<{ address: string; received: number; marked_spam: number; marked_not_spam: number }>();
  const { rows, next } = paged(results);
  return c.json({
    senders: rows.map((r) => ({ address: r.address, received: r.received, markedSpam: r.marked_spam, markedNotSpam: r.marked_not_spam })),
    next,
  });
});

/** Forgets the owner's judgements of a sender. The received count stays: it is a fact, not a judgement. */
spamRoutes.delete("/senders/:address", async (c) => {
  await c.env.DB.prepare("UPDATE spam_senders SET marked_spam = 0, marked_not_spam = 0 WHERE address = ?").bind(c.req.param("address").toLowerCase()).run();
  return c.json({ ok: true });
});

/** People the owner has emailed: their mail is never checked. */
spamRoutes.get("/trusted", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT address FROM sent_recipients WHERE address > ? ORDER BY address LIMIT ?")
    .bind(c.req.query("after") ?? "", PAGE + 1)
    .all<{ address: string }>();
  const { rows, next } = paged(results);
  return c.json({ addresses: rows.map((r) => r.address), next });
});

spamRoutes.delete("/trusted/:address", async (c) => {
  await c.env.DB.prepare("DELETE FROM sent_recipients WHERE address = ?").bind(c.req.param("address").toLowerCase()).run();
  return c.json({ ok: true });
});

spamRoutes.put("/allow/:address", async (c) => {
  const address = c.req.param("address").trim().toLowerCase();
  if (!address.includes("@") || address.length > 320) return bad(c);
  await c.env.DB.prepare("INSERT OR IGNORE INTO spam_allow (address, created_at) VALUES (?, ?)").bind(address, Date.now()).run();
  return c.json({ ok: true });
});

async function settingsJson(env: AppEnv["Bindings"]) {
  const s = await spamSettings(env.DB);
  return { enabled: s.enabled, threshold: s.threshold, available: Boolean(env.AI) };
}

spamRoutes.get("/settings", async (c) => c.json(await settingsJson(c.env)));

spamRoutes.put("/settings", async (c) => {
  const b = await body(c);
  if (!b) return bad(c);
  const { enabled, threshold } = b;
  if (enabled !== undefined && typeof enabled !== "boolean") return bad(c);
  if (threshold !== undefined && (typeof threshold !== "number" || !(threshold >= 0.5 && threshold <= 0.99))) return bad(c);
  const up = "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
  const stmts: D1PreparedStatement[] = [];
  if (enabled !== undefined) stmts.push(c.env.DB.prepare(up).bind("spam_enabled", enabled ? "1" : "0"));
  if (threshold !== undefined) stmts.push(c.env.DB.prepare(up).bind("spam_threshold", String(threshold)));
  if (stmts.length) await c.env.DB.batch(stmts);
  return c.json(await settingsJson(c.env));
});
