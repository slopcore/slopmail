import type { Env } from "../env";
import type { SpamCheck } from "../api/threads";
import type { ParsedIndex } from "./parse";

const FTS_BODY_MAX = 64 * 1024;

export interface StoreArgs {
  id: string;
  key: string;
  size: number;
  now: number;
  local: string;
  threadId: string;
  parsed: ParsedIndex;
  inInbox: boolean;
  /** Filed straight to Trash by an auto-delete rule: already read, so it doesn't add to Trash's unread count. */
  trashed?: boolean;
  spam?: { spam: boolean; score: number | null; check: SpamCheck };
}

/** The D1 statements that record one inbound message (row + search index + address counter). */
export function insertMessageStmts(env: Env, a: StoreArgs): D1PreparedStatement[] {
  const p = a.parsed;
  const spam = a.spam ?? { spam: false, score: null, check: "off" as SpamCheck };
  return [
    env.DB.prepare(
      `INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, from_name, to_addrs, cc_addrs, subject, snippet,
        message_id, in_reply_to, thread_id, recipient_local, read, in_inbox, archived, has_attachments, auth_results, spam, spam_score, spam_check, spam_at, trashed_at)
       VALUES (?, (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM messages), ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      a.id,
      a.key,
      a.now,
      a.size,
      p.fromAddr,
      p.fromName,
      JSON.stringify(p.to),
      JSON.stringify(p.cc),
      p.subject,
      p.snippet,
      p.messageId,
      p.inReplyTo,
      a.threadId,
      a.local,
      a.trashed ? 1 : 0,
      a.inInbox ? 1 : 0,
      p.hasAttachments ? 1 : 0,
      JSON.stringify(p.auth),
      spam.spam ? 1 : 0,
      spam.score,
      spam.check,
      spam.spam ? a.now : null,
      a.trashed ? a.now : null,
    ),
    env.DB.prepare(
      "INSERT INTO messages_fts (rowid, message_id, from_text, to_text, subject, body) VALUES ((SELECT fts_rowid FROM messages WHERE id = ?1), ?1, ?2, ?3, ?4, ?5)",
    ).bind(
      a.id,
      `${p.fromName ?? ""} ${p.fromAddr}`.trim(),
      [...p.to, ...p.cc].join(" "),
      p.subject,
      p.bodyText.slice(0, FTS_BODY_MAX),
    ),
    env.DB.prepare("UPDATE addresses SET message_count = message_count + 1 WHERE local_part = ?").bind(a.local),
  ];
}
