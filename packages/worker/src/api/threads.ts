import { avatarUrl, senderFace } from "../avatars/domain";

export type SpamCheck = "allowed" | "checked" | "failed" | "off";

export type View = "inbox" | "all" | "spam" | "sent" | "archive" | "trash" | `tag:${string}` | `address:${string}`;

export interface ThreadSummary {
  threadId: string;
  latestId: string;
  latestAt: number;
  subject: string;
  participants: string[];
  snippet: string;
  count: number;
  unread: number;
  recipientLocal: string | null;
  newAddress: boolean;
  tagIds: string[];
  hasAttachments: boolean;
  spamScore: number | null;
  /** Who the row's avatar stands for: the newest incoming message's sender, else the newest message's. */
  sender: { name: string | null; address: string };
  /** Where that sender's picture is served from, when one may be shown (see avatars/domain.ts). */
  avatar: string | null;
}

export interface MessageMeta {
  id: string;
  threadId: string;
  direction: "in" | "out";
  receivedAt: number;
  fromAddr: string;
  fromName: string | null;
  to: string[];
  cc: string[];
  subject: string;
  read: boolean;
  archived: boolean;
  trashedAt: number | null;
  recipientLocal: string | null;
  tagIds: string[];
  auth: { spf: string; dkim: string; dmarc: string } | null;
  hasAttachments: boolean;
  spam: boolean;
  spamScore: number | null;
  spamCheck: SpamCheck | null;
  avatar: string | null;
}

export interface Where {
  sql: string;
  params: unknown[];
  /** Set for tag views: the recency scan is driven from message_tags (tag_id, received_at, message_id). */
  tagId?: string;
}

/** D1 allows at most 100 bound parameters per statement. */
export const MAX_THREADS_PAGE = 80;

export function parseView(raw: string | undefined): View | null {
  if (!raw) return null;
  if (raw === "inbox" || raw === "all" || raw === "spam" || raw === "sent" || raw === "archive" || raw === "trash") return raw;
  if (raw.startsWith("tag:") && raw.length > 4) return raw as View;
  if (raw.startsWith("address:") && raw.length > 8) return `address:${raw.slice(8).toLowerCase()}`;
  return null;
}

/**
 * Predicate over `messages m` selecting the messages that belong to a view.
 * The view predicates are literal constants on purpose: SQLite only matches a partial index
 * (messages_v_* in 0001_init.sql) when the query repeats the index WHERE clause verbatim.
 */
export function viewWhere(view: View): Where {
  switch (view) {
    case "inbox":
      // in_inbox is kept at 0 for tagged mail (see api/inbox.ts), so this is the untagged inbound mail.
      return { sql: "m.in_inbox = 1 AND m.archived = 0 AND m.trashed_at IS NULL AND m.direction = 'in'", params: [] };
    case "all":
      // All Mail: every inbound message that isn't archived, spam or trashed, whatever its tags (or skip-inbox rule).
      return { sql: "m.direction = 'in' AND m.spam = 0 AND m.archived = 0 AND m.trashed_at IS NULL", params: [] };
    case "spam":
      return { sql: "m.spam = 1 AND m.trashed_at IS NULL", params: [] };
    case "sent":
      return { sql: "m.direction = 'out' AND m.trashed_at IS NULL", params: [] };
    case "archive":
      return { sql: "m.archived = 1 AND m.trashed_at IS NULL", params: [] };
    case "trash":
      return { sql: "m.trashed_at IS NOT NULL", params: [] };
    default:
      if (view.startsWith("tag:")) {
        return {
          sql: "m.trashed_at IS NULL AND m.spam = 0 AND m.id IN (SELECT vt.message_id FROM message_tags vt WHERE vt.tag_id = ?)",
          params: [view.slice(4)],
          tagId: view.slice(4),
        };
      }
      return { sql: "m.trashed_at IS NULL AND m.spam = 0 AND m.recipient_local = ?", params: [view.slice(8)] };
  }
}

interface AggRow {
  thread_id: string;
}
interface MsgRow {
  id: string;
  thread_id: string;
  received_at: number;
  from_addr: string;
  from_name: string | null;
  subject: string;
  snippet: string;
  recipient_local: string | null;
  read: number;
  has_attachments: number;
  reviewed: number | null;
  spam: number;
  spam_score: number | null;
  direction: "in" | "out";
  auth_results: string | null;
}

async function avatarOf(r: MsgRow, ownDomain: string): Promise<Pick<ThreadSummary, "sender" | "avatar">> {
  let auth: { dmarc?: string } | null = null;
  try {
    auth = r.auth_results ? JSON.parse(r.auth_results) : null;
  } catch {
    // unreadable: treat as unauthenticated
  }
  return {
    sender: { name: r.from_name, address: r.from_addr },
    avatar: await avatarUrl(senderFace({ direction: r.direction, fromAddr: r.from_addr, spam: r.spam === 1, auth }, ownDomain)),
  };
}

export interface ScanStats {
  rowsRead: number;
}
function addRows(stats: ScanStats | undefined, r: unknown): void {
  if (stats) stats.rowsRead += (r as { meta?: { rows_read?: number } }).meta?.rows_read ?? 0;
}

/**
 * SQL for one keyset-ordered recency scan of a view: rows are (id, thread_id, received_at) in
 * (received_at DESC, id DESC) order, strictly older than `cursor` when given. Binds: view params, cursor (at, id), limit.
 * Exported so tests can EXPLAIN it.
 */
export function scanSql(where: Where, hasCursor: boolean): string {
  if (where.tagId !== undefined) {
    return `SELECT mt.message_id AS id, m.thread_id AS thread_id, mt.received_at AS received_at
      FROM message_tags mt JOIN messages m ON m.id = mt.message_id
      WHERE mt.tag_id = ? AND m.trashed_at IS NULL${hasCursor ? " AND (mt.received_at, mt.message_id) < (?, ?)" : ""}
      ORDER BY mt.received_at DESC, mt.message_id DESC LIMIT ?`;
  }
  return `SELECT m.id AS id, m.thread_id AS thread_id, m.received_at AS received_at FROM messages m
    WHERE ${where.sql}${hasCursor ? " AND (m.received_at, m.id) < (?, ?)" : ""}
    ORDER BY m.received_at DESC, m.id DESC LIMIT ?`;
}

/** Opaque pagination cursor: the (received_at, message id) position of the last message consumed by the scan. */
export interface Cursor {
  at: number;
  id: string;
}
export const encodeCursor = (c: Cursor): string => `${c.at}.${c.id}`;
export function decodeCursor(s: string): Cursor | null {
  const m = /^(\d{1,16})\.([0-9A-Za-z_-]{1,64})$/.exec(s);
  return m ? { at: Number(m[1]), id: m[2]! } : null;
}

/** Workers Free allows 50 D1 queries per invocation; one listing request may spend at most this many (a batch counts as 1). */
export const MAX_D1_CALLS = 8;

/**
 * Newest-first page of threads without grouping the whole mailbox: scan matching messages in
 * (received_at DESC, id DESC) order in bounded batches, keep each thread's first occurrence, and drop threads
 * already shown on an earlier page (those with a matching message at or after the cursor position).
 *
 * D1 budget: one scan call per round, plus one batched shown-check call per round when a cursor is given,
 * plus one reserved call for the caller's summaries. When the budget runs out the scan position is returned
 * as the cursor even if the page is short or empty; the cursor is null only when nothing older remains.
 */
async function pageByRecency(
  db: D1Database,
  where: Where,
  cursor: Cursor | null,
  limit: number,
  stats?: ScanStats,
): Promise<{ rows: { thread_id: string; latest_at: number }[]; next: Cursor | null }> {
  const scan = limit * 5;
  const seen = new Set<string>();
  const out: { thread_id: string; latest_at: number }[] = [];
  let calls = 1; // reserved for the summaries batch
  let pos: Cursor | null = cursor;
  const perRound = cursor ? 2 : 1;
  while (calls + perRound <= MAX_D1_CALLS) {
    const params: unknown[] = [...where.params];
    if (pos) params.push(pos.at, pos.id);
    params.push(scan);
    const res = await db.prepare(scanSql(where, pos !== null)).bind(...params).all<{ id: string; thread_id: string; received_at: number }>();
    calls++;
    addRows(stats, res);
    const rows = res.results;
    const fresh: { thread_id: string; latest_at: number; id: string }[] = [];
    for (const r of rows) {
      if (seen.has(r.thread_id)) continue;
      seen.add(r.thread_id);
      fresh.push({ thread_id: r.thread_id, latest_at: r.received_at, id: r.id });
    }
    const shown = new Set<string>();
    if (cursor && fresh.length > 0) {
      const batch = chunk(fresh.map((f) => f.thread_id), 80).map((ids) =>
        db
          .prepare(
            `SELECT DISTINCT m.thread_id FROM messages m INDEXED BY messages_thread WHERE ${where.sql} AND m.thread_id IN (${ids.map(() => "?").join(",")})
             AND (m.received_at > ? OR (m.received_at = ? AND m.id >= ?))`,
          )
          .bind(...where.params, ...ids, cursor.at, cursor.at, cursor.id),
      );
      const rs = await db.batch<{ thread_id: string }>(batch);
      calls++;
      for (const q of rs) {
        addRows(stats, q);
        for (const r of q.results) shown.add(r.thread_id);
      }
    }
    for (const f of fresh) {
      if (shown.has(f.thread_id)) continue;
      out.push({ thread_id: f.thread_id, latest_at: f.latest_at });
      if (out.length === limit) {
        // Cut at this thread's newest message: older messages of the thread are dropped next page via the shown-check.
        const cutIdx = rows.findIndex((r) => r.id === f.id);
        const exhausted = rows.length < scan && cutIdx === rows.length - 1;
        return { rows: out, next: exhausted ? null : { at: f.latest_at, id: f.id } };
      }
    }
    const last = rows[rows.length - 1];
    if (rows.length < scan || !last) return { rows: out, next: null };
    pos = { at: last.received_at, id: last.id };
  }
  return { rows: out, next: pos };
}

/**
 * One page of thread summaries. `where` is a plain predicate over `messages m`; a thread is listed if any
 * message matches, and every summary field is computed over the matching messages only.
 * With orderByRank, `rankSql` (an aggregate, e.g. "min(f.r)"; `rankJoin` is an optional subquery aliased f joined on f.rid = m.fts_rowid) orders ascending and there is no keyset paging.
 * Total D1 calls per invocation are at most MAX_D1_CALLS. The returned nextCursor is opaque; an empty `threads`
 * with a non-null nextCursor means the budget ran out mid-scan and the caller should keep fetching.
 */
export async function listThreadSummaries(
  db: D1Database,
  where: Where,
  opts: { cursor?: Cursor | null; limit: number; orderByRank?: boolean; rankSql?: string; rankJoin?: Where; stats?: ScanStats; ownDomain?: string },
): Promise<{ threads: ThreadSummary[]; nextCursor: string | null }> {
  const limit = Math.max(1, Math.min(opts.limit, MAX_THREADS_PAGE));
  const ranked = opts.orderByRank && opts.rankSql;
  let pageRows: { thread_id: string; latest_at: number }[];
  let next: Cursor | null = null;
  if (ranked) {
    const page = await db
      .prepare(
        `SELECT m.thread_id AS thread_id, max(m.received_at) AS latest_at FROM messages m
         ${opts.rankJoin ? `JOIN (${opts.rankJoin.sql}) f ON f.rid = m.fts_rowid` : ""}
         WHERE ${where.sql} GROUP BY m.thread_id ORDER BY ${opts.rankSql}, max(m.received_at) DESC, m.thread_id DESC LIMIT ?`,
      )
      .bind(...(opts.rankJoin?.params ?? []), ...where.params, limit + 1)
      .all<{ thread_id: string; latest_at: number }>();
    addRows(opts.stats, page);
    pageRows = page.results.slice(0, limit);
  } else {
    const r = await pageByRecency(db, where, opts.cursor ?? null, limit, opts.stats);
    pageRows = r.rows;
    next = r.next;
  }
  const nextCursor = next ? encodeCursor(next) : null;
  if (pageRows.length === 0) return { threads: [], nextCursor };
  const ids = pageRows.map((r) => r.thread_id);
  const marks = ids.map(() => "?").join(",");
  const bind = [...where.params, ...ids];
  const [msgs, tags] = await db.batch<any>([
    db
      .prepare(
        `SELECT m.id, m.thread_id, m.received_at, m.from_addr, m.from_name, m.subject, m.snippet, m.recipient_local,
                m.read, m.has_attachments, m.spam, m.spam_score, a.reviewed, m.direction, m.auth_results
         FROM messages m INDEXED BY messages_thread LEFT JOIN addresses a ON a.local_part = m.recipient_local
         WHERE ${where.sql} AND m.thread_id IN (${marks}) ORDER BY m.received_at DESC, m.id DESC`,
      )
      .bind(...bind),
    db
      .prepare(
        `SELECT DISTINCT m.thread_id, mt.tag_id FROM messages m INDEXED BY messages_thread JOIN message_tags mt ON mt.message_id = m.id
         WHERE ${where.sql} AND m.thread_id IN (${marks})`,
      )
      .bind(...bind),
  ]);
  addRows(opts.stats, msgs);
  addRows(opts.stats, tags);
  const byThread = new Map<string, MsgRow[]>();
  for (const r of (msgs as D1Result<MsgRow>).results) {
    const l = byThread.get(r.thread_id);
    if (l) l.push(r);
    else byThread.set(r.thread_id, [r]);
  }
  const tagsBy = new Map<string, string[]>();
  for (const r of (tags as D1Result<{ thread_id: string; tag_id: string }>).results) {
    const l = tagsBy.get(r.thread_id);
    if (l) l.push(r.tag_id);
    else tagsBy.set(r.thread_id, [r.tag_id]);
  }
  const threads: ThreadSummary[] = [];
  for (const { thread_id } of pageRows) {
    const list = byThread.get(thread_id);
    const latest = list?.[0];
    if (!list || !latest) continue;
    const participants: string[] = [];
    for (const r of list) {
      const p = r.from_name || r.from_addr;
      if (!participants.includes(p)) participants.push(p);
      if (participants.length === 3) break;
    }
    threads.push({
      threadId: thread_id,
      latestId: latest.id,
      latestAt: latest.received_at,
      subject: latest.subject,
      participants,
      snippet: latest.snippet,
      count: list.length,
      unread: list.filter((r) => r.read === 0).length,
      recipientLocal: latest.recipient_local,
      newAddress: latest.reviewed === 0,
      tagIds: (tagsBy.get(thread_id) ?? []).sort(),
      hasAttachments: list.some((r) => r.has_attachments === 1),
      spamScore: list.reduce<number | null>((mx, r) => (r.spam === 1 && r.spam_score !== null && (mx === null || r.spam_score > mx) ? r.spam_score : mx), null),
      ...(await avatarOf(list.find((r) => r.direction === "in") ?? latest, opts.ownDomain ?? "")),
    });
  }
  return { threads, nextCursor };
}

/**
 * One page of unthreaded message summaries, shaped as ThreadSummary (count: 1, latestId: m.id, threadId: m.thread_id).
 * Scans `scanSql` with `limit + 1` (or ranked FTS query without GROUP BY when `orderByRank` is set), then loads
 * full message rows + tags in 1 D1 batch.
 */
export async function listMessageSummaries(
  db: D1Database,
  where: Where,
  opts: { cursor?: Cursor | null; limit: number; orderByRank?: boolean; rankSql?: string; rankJoin?: Where; stats?: ScanStats; ownDomain?: string },
): Promise<{ threads: ThreadSummary[]; nextCursor: string | null }> {
  const limit = Math.max(1, Math.min(opts.limit, MAX_THREADS_PAGE));
  const ranked = opts.orderByRank && opts.rankSql;
  let pageRows: { id: string; thread_id: string; received_at: number }[];
  let next: Cursor | null = null;
  if (ranked) {
    const page = await db
      .prepare(
        `SELECT m.id AS id, m.thread_id AS thread_id, m.received_at AS received_at FROM messages m
         ${opts.rankJoin ? `JOIN (${opts.rankJoin.sql}) f ON f.rid = m.fts_rowid` : ""}
         WHERE ${where.sql} ORDER BY ${opts.rankSql}, m.received_at DESC, m.id DESC LIMIT ?`,
      )
      .bind(...(opts.rankJoin?.params ?? []), ...where.params, limit + 1)
      .all<{ id: string; thread_id: string; received_at: number }>();
    addRows(opts.stats, page);
    pageRows = page.results.slice(0, limit);
  } else {
    const cursor = opts.cursor ?? null;
    const params: unknown[] = [...where.params];
    if (cursor) params.push(cursor.at, cursor.id);
    params.push(limit + 1);
    const res = await db
      .prepare(scanSql(where, cursor !== null))
      .bind(...params)
      .all<{ id: string; thread_id: string; received_at: number }>();
    addRows(opts.stats, res);
    const hasMore = res.results.length > limit;
    pageRows = hasMore ? res.results.slice(0, limit) : res.results;
    const last = pageRows[pageRows.length - 1];
    next = hasMore && last ? { at: last.received_at, id: last.id } : null;
  }
  const nextCursor = next ? encodeCursor(next) : null;
  if (pageRows.length === 0) return { threads: [], nextCursor };
  const ids = pageRows.map((r) => r.id);
  const marks = ids.map(() => "?").join(",");
  const [msgs, tags] = await db.batch<any>([
    db
      .prepare(
        `SELECT m.id, m.thread_id, m.received_at, m.from_addr, m.from_name, m.subject, m.snippet, m.recipient_local,
                m.read, m.has_attachments, m.spam, m.spam_score, a.reviewed, m.direction, m.auth_results
         FROM messages m LEFT JOIN addresses a ON a.local_part = m.recipient_local
         WHERE m.id IN (${marks})`,
      )
      .bind(...ids),
    db.prepare(`SELECT message_id, tag_id FROM message_tags WHERE message_id IN (${marks})`).bind(...ids),
  ]);
  addRows(opts.stats, msgs);
  addRows(opts.stats, tags);
  const byId = new Map<string, MsgRow>();
  for (const r of (msgs as D1Result<MsgRow>).results) byId.set(r.id, r);
  const tagsBy = new Map<string, string[]>();
  for (const r of (tags as D1Result<{ message_id: string; tag_id: string }>).results) {
    const l = tagsBy.get(r.message_id);
    if (l) l.push(r.tag_id);
    else tagsBy.set(r.message_id, [r.tag_id]);
  }
  const threads: ThreadSummary[] = [];
  for (const { id } of pageRows) {
    const r = byId.get(id);
    if (!r) continue;
    if (where.tagId !== undefined && r.spam === 1) continue;
    threads.push({
      threadId: r.thread_id,
      latestId: r.id,
      latestAt: r.received_at,
      subject: r.subject,
      participants: [r.from_name || r.from_addr],
      snippet: r.snippet,
      count: 1,
      unread: r.read === 0 ? 1 : 0,
      recipientLocal: r.recipient_local,
      newAddress: r.reviewed === 0,
      tagIds: (tagsBy.get(r.id) ?? []).sort(),
      hasAttachments: r.has_attachments === 1,
      spamScore: r.spam === 1 ? r.spam_score : null,
      ...(await avatarOf(r, opts.ownDomain ?? "")),
    });
  }
  return { threads, nextCursor };
}

export function chunk<T>(xs: T[], n = 90): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}
