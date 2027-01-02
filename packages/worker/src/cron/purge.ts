import { agentCleanupStmts } from "../agents/store";
import type { Env } from "../env";
import { bumpMailboxRevStmt } from "../api/rev";
import { notifyHub } from "../live/hub";

const DAY = 24 * 60 * 60 * 1000;
const TRASH_RETENTION = 30 * DAY;
const SPAM_RETENTION = 30 * DAY;
const ORPHAN_UPLOAD_AGE = DAY;
const IN_CHUNK = 90; // D1 allows 100 bound parameters per statement

function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** Exported for the FTS query-plan test. */
export const deleteSql = (table: string, column: string, n: number): string =>
  `DELETE FROM ${table} WHERE ${column} IN (${Array.from({ length: n }, () => "?").join(",")})`;

function deleteIn(env: Env, table: string, column: string, ids: (string | number)[]): D1PreparedStatement[] {
  return chunks(ids, IN_CHUNK).map((c) => env.DB.prepare(deleteSql(table, column, c.length)).bind(...c));
}

const R2_DELETE_MAX = 1000; // MAIL.delete accepts at most 1000 keys per call

async function deleteR2(env: Env, keys: string[]): Promise<void> {
  for (const c of chunks(keys, R2_DELETE_MAX)) await env.MAIL.delete(c);
}

interface PurgeRow {
  id: string;
  r2_key: string;
  recipient_local: string | null;
  fts_rowid: number;
}

/** Hard-deletes the given messages (R2 first, then one D1 batch). Costs 2 D1 calls. */
async function deleteMessages(env: Env, msgs: PurgeRow[]): Promise<{ messages: number; uploads: number }> {
  const ids = msgs.map((m) => m.id);
  const upIds = (
    await env.DB.prepare(`SELECT id FROM uploads WHERE message_id IN (${ids.map(() => "?").join(",")})`)
      .bind(...ids)
      .all<{ id: string }>()
  ).results.map((u) => u.id);
  await deleteR2(env, [...msgs.map((m) => m.r2_key), ...upIds.map((id) => `uploads/${id}`)]);
  const perLocal = new Map<string, number>();
  for (const m of msgs) if (m.recipient_local) perLocal.set(m.recipient_local, (perLocal.get(m.recipient_local) ?? 0) + 1);
  await env.DB.batch([
    ...[...perLocal].map(([local, n]) =>
      env.DB.prepare("UPDATE addresses SET message_count = max(0, message_count - ?) WHERE local_part = ?").bind(n, local),
    ),
    ...deleteIn(env, "messages_fts", "rowid", msgs.map((m) => m.fts_rowid)),
    ...deleteIn(env, "message_tags", "message_id", ids),
    ...deleteIn(env, "uploads", "id", upIds),
    ...deleteIn(env, "messages", "id", ids),
    bumpMailboxRevStmt(env.DB),
  ]);
  return { messages: msgs.length, uploads: upIds.length };
}

const TRASHED_SQL =
  "SELECT id, r2_key, recipient_local, fts_rowid FROM messages WHERE trashed_at IS NOT NULL AND trashed_at < ? ORDER BY trashed_at ASC LIMIT ?";

/**
 * "Empty trash now": hard-deletes mail trashed before `before`, in rounds of `batch`, until it's gone or the D1 budget
 * (3 calls a round) runs out. `more` says another call is needed. Mail trashed after `before` stays, so a click
 * only removes what was in the trash when it was made.
 */
export async function emptyTrash(env: Env, before: number, batch = 50, maxD1Calls = 30): Promise<{ deleted: number; more: boolean }> {
  let d1 = 0;
  let deleted = 0;
  while (d1 + 3 <= maxD1Calls) {
    const msgs = (await env.DB.prepare(TRASHED_SQL).bind(before, batch).all<PurgeRow>()).results;
    d1++;
    if (msgs.length === 0) return { deleted, more: false };
    deleted += (await deleteMessages(env, msgs)).messages;
    d1 += 2;
    if (msgs.length < batch) return { deleted, more: false };
  }
  return { deleted, more: true };
}

/**
 * Hard-deletes trashed mail (> 30 days) and spam (> 30 days since it was filed as spam), abandoned uploads (> 1 day, unattached) and expired
 * auth rows. R2 objects go first: if R2 fails we stop that phase with D1 untouched and retry next run.
 *
 * Throughput: loops in rounds of `batch` messages (then `batch` orphan uploads) until nothing is left or the D1 call
 * budget (`maxD1Calls`, default 40 of the Free plan's 50 per invocation) is spent. Housekeeping always runs; if any
 * phase threw, the first error is rethrown at the end.
 */
export async function purge(env: Env, now: number, batch = 50, maxD1Calls = 40): Promise<{ messages: number; uploads: number }> {
  let d1 = 0;
  let messages = 0;
  let uploads = 0;
  let failure: unknown;
  const note = (what: string, e: unknown) => {
    console.error(`purge ${what} failed`, e instanceof Error ? e.message : String(e));
    failure ??= e;
  };

  // Trashed mail first, then spam older than 30 days. A message round costs 3 D1 calls; keep 10 in reserve for the
  // orphan phase and housekeeping, so both phases share one budget.
  const phases: [string, string, number][] = [
    [
      "messages",
      TRASHED_SQL,
      now - TRASH_RETENTION,
    ],
    [
      "spam",
      "SELECT id, r2_key, recipient_local, fts_rowid FROM messages WHERE spam = 1 AND trashed_at IS NULL AND spam_at < ? ORDER BY spam_at ASC LIMIT ?",
      now - SPAM_RETENTION,
    ],
  ];
  for (const [what, sql, cutoff] of phases) {
    try {
      while (d1 + 3 <= maxD1Calls - 10) {
        const msgs = (await env.DB.prepare(sql).bind(cutoff, batch).all<PurgeRow>()).results;
        d1++;
        if (msgs.length === 0) break;
        const r = await deleteMessages(env, msgs);
        d1 += 2;
        messages += r.messages;
        uploads += r.uploads;
        if (msgs.length < batch) break;
      }
    } catch (e) {
      note(what, e);
    }
  }

  try {
    while (d1 + 2 <= maxD1Calls - 1) {
      const orphans = (
        await env.DB.prepare("SELECT id FROM uploads WHERE message_id IS NULL AND created_at < ? LIMIT ?")
          .bind(now - ORPHAN_UPLOAD_AGE, batch)
          .all<{ id: string }>()
      ).results.map((u) => u.id);
      d1++;
      if (orphans.length === 0) break;
      await deleteR2(env, orphans.map((id) => `uploads/${id}`));
      await env.DB.batch(deleteIn(env, "uploads", "id", orphans));
      d1++;
      uploads += orphans.length;
      if (orphans.length < batch) break;
    }
  } catch (e) {
    note("orphan uploads", e);
  }

  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
      env.DB.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(now),
      env.DB.prepare("DELETE FROM enroll_tokens WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)").bind(now, now - DAY),
      ...agentCleanupStmts(env.DB, now),
    ]);
    d1++;
  } catch (e) {
    note("housekeeping", e);
  }

  if (messages > 0) await notifyHub(env);
  if (failure !== undefined) throw failure;
  return { messages, uploads };
}
