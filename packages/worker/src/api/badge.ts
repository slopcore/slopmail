/** Badges stop counting here: the scan stays bounded and no icon shows more digits than this anyway. */
export const BADGE_MAX = 999;

export interface FolderCounts {
  inbox: number;
  all: number;
  sent: number;
  archive: number;
  trash: number;
  spam: number;
  tags: Record<string, number>;
}

/** Reads the account-wide threading preference from meta (defaults to true). */
export async function readThreading(db: D1Database): Promise<boolean> {
  const r = await db.prepare("SELECT value FROM meta WHERE key = 'threading'").first<{ value: string }>();
  return r?.value !== "0";
}

function folderCountSql(index: string, where: string, threaded: boolean): string {
  const select = threaded ? "SELECT DISTINCT thread_id" : "SELECT 1";
  return `SELECT COUNT(*) AS n FROM (${select} FROM messages INDEXED BY ${index} WHERE ${where} LIMIT ?)`;
}

const INBOX_WHERE = "read = 0 AND direction = 'in' AND in_inbox = 1 AND archived = 0 AND trashed_at IS NULL";
const ALL_WHERE = "read = 0 AND direction = 'in' AND spam = 0 AND archived = 0 AND trashed_at IS NULL";
const SENT_WHERE = "read = 0 AND direction = 'out' AND trashed_at IS NULL";
const ARCHIVE_WHERE = "read = 0 AND archived = 1 AND trashed_at IS NULL";
const TRASH_WHERE = "read = 0 AND trashed_at IS NOT NULL";
const SPAM_WHERE = "read = 0 AND spam = 1 AND trashed_at IS NULL";

/** Unread inbox threads (when threaded) or messages (when unthreaded), capped at BADGE_MAX. */
export async function unreadCount(db: D1Database, threaded?: boolean): Promise<number> {
  const isThreaded = threaded ?? (await readThreading(db));
  // The app badge counts unread mail across the inbox and every tag: All Mail, not just the (untagged) inbox.
  const r = await db.prepare(folderCountSql("messages_unread_all", ALL_WHERE, isThreaded)).bind(BADGE_MAX).first<{ n: number }>();
  return r?.n ?? 0;
}

/** Bounded unread counts for all folders and tags in a single D1 batch. */
export async function folderUnreadCounts(db: D1Database, threaded: boolean): Promise<FolderCounts> {
  const inboxIndex = threaded ? "messages_unread_inbox_t" : "messages_unread_inbox";
  const tagAgg = threaded ? "COUNT(DISTINCT m.thread_id)" : "COUNT(*)";
  const tagSql = `SELECT mt.tag_id, ${tagAgg} AS n
     FROM messages m INDEXED BY messages_unread_active
     JOIN message_tags mt ON mt.message_id = m.id
     WHERE m.read = 0 AND m.trashed_at IS NULL AND m.spam = 0
     GROUP BY mt.tag_id`;

  const [inboxRes, allRes, sentRes, archiveRes, trashRes, spamRes, tagsRes] = await db.batch([
    db.prepare(folderCountSql(inboxIndex, INBOX_WHERE, threaded)).bind(BADGE_MAX),
    db.prepare(folderCountSql("messages_unread_all", ALL_WHERE, threaded)).bind(BADGE_MAX),
    db.prepare(folderCountSql("messages_unread_sent", SENT_WHERE, threaded)).bind(BADGE_MAX),
    db.prepare(folderCountSql("messages_unread_archive", ARCHIVE_WHERE, threaded)).bind(BADGE_MAX),
    db.prepare(folderCountSql("messages_unread_trash", TRASH_WHERE, threaded)).bind(BADGE_MAX),
    db.prepare(folderCountSql("messages_unread_spam", SPAM_WHERE, threaded)).bind(BADGE_MAX),
    db.prepare(tagSql),
  ]);

  const countOf = (res: D1Result): number => ((res.results[0] as { n?: number } | undefined)?.n ?? 0);
  const tags: Record<string, number> = {};
  for (const row of tagsRes!.results as { tag_id: string; n: number }[]) {
    if (row.n > 0) tags[row.tag_id] = Math.min(row.n, BADGE_MAX);
  }

  return {
    inbox: countOf(inboxRes!),
    all: countOf(allRes!),
    sent: countOf(sentRes!),
    archive: countOf(archiveRes!),
    trash: countOf(trashRes!),
    spam: countOf(spamRes!),
    tags,
  };
}
