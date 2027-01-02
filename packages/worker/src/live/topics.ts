import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../api/app";
import { bumpMailboxRevStmt } from "../api/rev";
import { getExecutionCtx, notifyHub } from "./hub";

/**
 * Parts of the app's state other than the mailbox that a client shows and another device can change.
 * Each has its own revision in `meta` (`rev:<topic>`), returned by GET /api/counts, so a client that sees one move
 * reloads just that part. Mail itself keeps using `mailbox_rev`.
 */
export const LIVE_TOPICS = ["tags", "addresses", "images", "spam", "account"] as const;
export type LiveTopic = (typeof LIVE_TOPICS)[number];

/** What a successful write to `path` changes. "mailbox" means the mailbox rev, for writes that change how rows show. */
export function topicsForWrite(method: string, path: string): (LiveTopic | "mailbox")[] {
  if (method === "GET" || method === "HEAD") return [];
  // Deleting a tag also clears address rules that used it.
  if (/^\/api\/tags\/[^/]+$/.test(path) && method === "DELETE") return ["tags", "addresses"];
  if (/^\/api\/tags(\/[^/]+)?$/.test(path)) return ["tags"];
  // Reviewing an address or changing its rule changes the "new address" banner on mailbox rows.
  if (path.startsWith("/api/addresses/")) return ["addresses", "mailbox"];
  // Sender rules are filters too: they show with the address rules. Tagging existing mail bumps the mailbox itself.
  if (path.startsWith("/api/senders/")) return ["addresses"];
  if (path.startsWith("/api/images/")) return ["images"];
  if (path.startsWith("/api/spam/")) return ["spam"];
  if (/^\/api\/agents\/[^/]+$/.test(path) && method === "DELETE") return ["account"];
  if (/^\/api\/settings\/(passkeys|sessions)\//.test(path)) return ["account"];
  if (/^\/api\/auth\/(enroll\/verify|login\/verify|logout)$/.test(path)) return ["account"];
  return [];
}

export function bumpTopicRevStmt(db: D1Database, topic: LiveTopic): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO meta (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
    )
    .bind(`rev:${topic}`);
}

/** Every topic's revision (0 for one never changed), from the rows of `meta` whose key starts with `rev:`. */
export function topicRevs(rows: { key: string; value: string }[]): Record<LiveTopic, number> {
  const out = Object.fromEntries(LIVE_TOPICS.map((t) => [t, 0])) as Record<LiveTopic, number>;
  for (const row of rows) {
    if (!row.key.startsWith("rev:")) continue;
    const t = row.key.slice(4) as LiveTopic;
    const n = Number.parseInt(row.value, 10);
    if ((LIVE_TOPICS as readonly string[]).includes(t) && Number.isFinite(n)) out[t] = n;
  }
  return out;
}

/**
 * After a successful write that changes something other devices show, bumps its revision and tells every open client,
 * so they reload it without a refresh. One place for every route, so a new route only needs a line in topicsForWrite.
 */
export const liveTopics: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  const topics = topicsForWrite(c.req.method, c.req.path);
  if (topics.length === 0 || c.res.status >= 400) return;
  try {
    await c.env.DB.batch(topics.map((t) => (t === "mailbox" ? bumpMailboxRevStmt(c.env.DB) : bumpTopicRevStmt(c.env.DB, t))));
  } catch (e) {
    // The write itself succeeded; other devices just catch up later.
    console.error("live topic bump failed", e instanceof Error ? e.message : String(e));
    return;
  }
  notifyHub(c.env, getExecutionCtx(c));
};
