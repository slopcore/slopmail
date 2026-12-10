import { topicRevs, type LiveTopic } from "../live/topics";

/** Prepared statement to atomically bump meta.mailbox_rev (include in a D1 batch on mailbox mutations). */
export function bumpMailboxRevStmt(db: D1Database): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO meta (key, value) VALUES ('mailbox_rev', '1')
     ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
  );
}

/** Reads mailbox_rev, threading and the live topic revisions from meta in a single D1 query. */
export async function readMailboxMeta(db: D1Database): Promise<{ rev: number; threading: boolean; topics: Record<LiveTopic, number> }> {
  const { results } = await db
    .prepare("SELECT key, value FROM meta WHERE key IN ('mailbox_rev', 'threading') OR key LIKE 'rev:%'")
    .all<{ key: string; value: string }>();
  let rev = 1;
  let threading = true;
  for (const row of results) {
    if (row.key === "mailbox_rev") {
      const parsed = Number.parseInt(row.value, 10);
      if (Number.isFinite(parsed)) rev = parsed;
    } else if (row.key === "threading") {
      threading = row.value !== "0";
    }
  }
  return { rev, threading, topics: topicRevs(results) };
}
