import { addressHash, senderFace } from "../avatars/domain";
import { cacheGravatar, cacheLogo } from "../avatars/store";
import type { Env } from "../env";
import { newId } from "../util/ids";
import { notifyAll } from "../push/notify";
import { HEAD_BYTES, parseForIndex } from "./parse";
import { getOrCreateRule, normaliseLocal, type AddressRule } from "./rules";
import { resolveThreadId } from "./thread";
import { insertMessageStmts } from "./store";
import { decideSpam, type SpamDecision } from "../spam/decide";
import { sendQuotaNotice } from "../spam/notice";
import { bumpMailboxRevStmt } from "../api/rev";
import { notifyHub } from "../live/hub";
import { countAiCheckStmt } from "../usage/usage";

export async function onStored(env: Env, _ctx: ExecutionContext, _messageId: string): Promise<void> {
  try {
    await notifyAll(env);
  } catch (e) {
    console.error("push notify failed", e instanceof Error ? e.message : String(e));
  }
}

export async function handleEmail(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
  const local = normaliseLocal(message.to);
  const now = Date.now();

  // A D1 failure on the rule lookup must never drop mail: fall back to inbox.
  let rule: AddressRule & { created: boolean };
  try {
    rule = await getOrCreateRule(env.DB, local, now);
  } catch {
    rule = { localPart: local, action: "inbox", tagId: null, skipInbox: false, reviewed: false, created: false };
  }

  // Auto-delete files mail in Trash, where it can be restored until the 30-day purge. It is never discarded here.
  const trashed = rule.action === "delete";

  // Store first: raw bytes hit R2 before anything else that can fail.
  const id = newId();
  const key = `raw/${id}.eml`;
  const maxBytes = Number(env.INDEX_MAX_BYTES);
  const size = message.rawSize;
  let indexBytes: ArrayBuffer;
  if (size > maxBytes) {
    // Large mail (big attachments, up to Email Routing's 25 MiB) is piped straight to R2 instead of being copied into
    // the Worker: buffering ~20 MiB costs more CPU than the Free plan's 10 ms, and a Worker that runs out fails the
    // delivery with a temporary error, so the sender retries for days before bouncing. Only the header block is read
    // back, since that is all the index uses for messages this big.
    await env.MAIL.put(key, message.raw.pipeThrough(new FixedLengthStream(size)));
    const head = await env.MAIL.get(key, { range: { offset: 0, length: HEAD_BYTES } });
    if (!head) throw new Error(`stored message ${key} not readable`);
    indexBytes = await head.arrayBuffer();
  } else {
    indexBytes = await new Response(message.raw).arrayBuffer();
    await env.MAIL.put(key, indexBytes);
  }

  const p = await parseForIndex(indexBytes, maxBytes, size);
  const threadId = await resolveThreadId(env.DB, { messageId: p.messageId, inReplyTo: p.inReplyTo, references: p.references });

  // Mail on its way to Trash isn't worth a spam check (it uses the daily AI quota).
  const unchecked: SpamDecision = { spam: false, score: null, check: "off", quotaExhausted: false };
  const decision = trashed ? unchecked : await decideSpam(env, {
    fromAddr: p.fromAddr,
    fromName: p.fromName,
    recipientLocal: local,
    subject: p.subject,
    auth: p.auth,
    hasAttachments: p.hasAttachments,
    bodyText: p.bodyText,
    addressIsNew: rule.created,
  });
  const spam = decision.spam;
  const tagIds = new Set<string>();
  if (!spam && !trashed) {
    if (rule.action === "tag" && rule.tagId) tagIds.add(rule.tagId);
    // Sender rules are best-effort: a failed lookup must never drop mail.
    try {
      const { results } = await env.DB.prepare("SELECT tag_id FROM sender_tags WHERE address = lower(?)")
        .bind(p.fromAddr)
        .all<{ tag_id: string }>();
      for (const r of results) tagIds.add(r.tag_id);
    } catch (e) {
      console.error("sender rule lookup failed", e instanceof Error ? e.message : String(e));
    }
  }

  // The inbox is untagged mail: anything tagged on arrival (address or sender rule) goes straight to its tags and All Mail.
  const inInbox = !spam && !rule.skipInbox && tagIds.size === 0;
  const stmts = insertMessageStmts(env, {
    id,
    key,
    size,
    now,
    local,
    threadId,
    parsed: p,
    inInbox,
    trashed,
    spam: decision,
  });
  if (trashed) stmts.push(env.DB.prepare("UPDATE addresses SET dropped_count = dropped_count + 1 WHERE local_part = ?").bind(local));
  else stmts.push(
    env.DB.prepare(
      "INSERT INTO spam_senders (address, received) VALUES (lower(?), 1) ON CONFLICT(address) DO UPDATE SET received = received + 1",
    ).bind(p.fromAddr),
  );
  for (const tagId of tagIds) {
    stmts.push(env.DB.prepare("INSERT INTO message_tags (message_id, tag_id, received_at) VALUES (?, ?, ?)").bind(id, tagId, now));
  }
  if (decision.check === "checked" || decision.check === "failed") stmts.push(countAiCheckStmt(env.DB, now));
  stmts.push(bumpMailboxRevStmt(env.DB));

  try {
    await env.DB.batch(stmts);
  } catch (e) {
    const msg = e instanceof Error ? `${e.message} ${(e as { cause?: unknown }).cause ?? ""}` : String(e);
    if (msg.includes("UNIQUE constraint failed") && /messages_dedupe|messages\.message_id/.test(msg)) {
      await env.MAIL.delete(key); // duplicate delivery
      return;
    }
    throw e; // Email Routing will retry; the R2 object is kept (no data loss)
  }

  notifyHub(env, ctx);
  if (trashed) return; // no sender lookup and no notification

  // Fetched now rather than when the message is viewed, so the sender can't tell when it was read. Gravatar is only
  // asked when the domain has no logo, so it hears about as few senders as possible.
  const face = senderFace({ direction: "in", fromAddr: p.fromAddr, spam, auth: p.auth }, env.DOMAIN);
  if (face) ctx.waitUntil(
      (async () => {
        if (face.domain && (await cacheLogo(env, face.domain))) return;
        await cacheGravatar(env, await addressHash(face.address));
      })().catch((e) => {
        console.error("avatar lookup failed", e instanceof Error ? e.message : String(e));
      }),
    );

  if (decision.quotaExhausted) ctx.waitUntil(
      sendQuotaNotice(env, now).catch((e) => {
        console.error("spam quota notice failed", e instanceof Error ? e.message : String(e));
        return false;
      }),
    );
  // Every kept message pings, tagged or not (it shows in All Mail); only spam stays quiet.
  if (!spam) ctx.waitUntil(onStored(env, ctx, id));
}
