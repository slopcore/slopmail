import { newId } from "../util/ids";

const MAX_IDS = 20;

export async function resolveThreadId(
  db: D1Database,
  p: { inReplyTo: string | null; references: string[] },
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
  return newId();
}
