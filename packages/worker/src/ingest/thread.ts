import { newId } from "../util/ids";

const MAX_IDS = 20;

/** Exported for the query-plan test. */
export const siblingSql = (n: number): string =>
  `SELECT thread_id FROM messages WHERE in_reply_to IN (${Array.from({ length: n }, () => "?").join(",")}) ORDER BY received_at, id LIMIT 1`;

/**
 * The thread a message belongs to: that of a message it refers to, else that of a stored message replying to the same
 * one. The second covers a conversation joined part-way (e.g. a GitHub pull request), where every mail answers a
 * first message that never arrived here. `messageId` is this message's own id, for a first message that arrives late.
 */
export async function resolveThreadId(
  db: D1Database,
  p: { messageId?: string; inReplyTo: string | null; references: string[] },
): Promise<string> {
  const ids = [...new Set([p.inReplyTo, ...p.references].filter((x): x is string => !!x))].slice(0, MAX_IDS);
  if (ids.length > 0) {
    const row = await db
      .prepare(
        `SELECT thread_id FROM messages WHERE message_id IN (${ids.map(() => "?").join(",")}) ORDER BY received_at, id LIMIT 1`,
      )
      .bind(...ids)
      .first<{ thread_id: string }>();
    if (row) return row.thread_id;
  }
  const answered = [...new Set([...ids, ...(p.messageId ? [p.messageId] : [])])];
  if (answered.length > 0) {
    const row = await db.prepare(siblingSql(answered.length)).bind(...answered).first<{ thread_id: string }>();
    if (row) return row.thread_id;
  }
  return newId();
}
