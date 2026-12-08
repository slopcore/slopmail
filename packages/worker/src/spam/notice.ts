import type { Env } from "../env";
import { newId } from "../util/ids";
import { notifyAll } from "../push/notify";
import { parseForIndex } from "../ingest/parse";
import { resolveThreadId } from "../ingest/thread";
import { insertMessageStmts } from "../ingest/store";

/** Once per UTC day: files a notice in the inbox that spam checking is paused. True when it stored one. */
export async function sendQuotaNotice(env: Env, now: number): Promise<boolean> {
  const day = new Date(now).toISOString().slice(0, 10);
  const claim = await env.DB.prepare(
    "INSERT INTO meta (key, value) VALUES ('spam_quota_notice_day', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value <> excluded.value",
  )
    .bind(day)
    .run();
  if (claim.meta.changes !== 1) return false;

  const raw = [
    `Message-ID: <spam-quota-${day}@${env.DOMAIN}>`,
    `From: slopmail@${env.DOMAIN}`,
    `To: slopmail@${env.DOMAIN}`,
    "Subject: Spam checking paused until 00:00 UTC",
    `Date: ${new Date(now).toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "The daily free Workers AI allowance has run out, so spam checking is paused until 00:00 UTC.",
    "Mail is arriving unchecked until then.",
    "",
    "Workers Paid removes the daily limit. You can also turn spam checking off in Settings > Spam.",
    "",
  ].join("\r\n");
  const buf = new TextEncoder().encode(raw);
  const id = newId();
  const key = `raw/${id}.eml`;
  await env.MAIL.put(key, buf);
  const parsed = await parseForIndex(buf.buffer as ArrayBuffer, Number(env.INDEX_MAX_BYTES));
  const threadId = await resolveThreadId(env.DB, { inReplyTo: parsed.inReplyTo, references: parsed.references });
  await env.DB.batch(insertMessageStmts(env, { id, key, size: buf.byteLength, now, local: "slopmail", threadId, parsed, inInbox: true }));
  try {
    await notifyAll(env);
  } catch (e) {
    console.error("push notify failed", e instanceof Error ? e.message : String(e));
  }
  return true;
}
