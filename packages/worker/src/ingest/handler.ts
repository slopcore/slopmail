import { addressHash, senderFace } from "../avatars/domain";
import { cacheGravatar, cacheLogo } from "../avatars/store";
import type { Env } from "../env";
import { newId } from "../util/ids";
import { notifyAll } from "../push/notify";
import { parseForIndex } from "./parse";
import { getOrCreateRule, normaliseLocal, type AddressRule } from "./rules";
import { resolveThreadId } from "./thread";
import { insertMessageStmts } from "./store";
import { decideSpam } from "../spam/decide";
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

  if (rule.action === "delete") {
    try {
      await env.DB.prepare("UPDATE addresses SET dropped_count = dropped_count + 1 WHERE local_part = ?").bind(local).run();
    } catch {
      // counter is best-effort; the message is intentionally discarded anyway
    }
    return;
  }

  // Store first: raw bytes hit R2 before anything else that can fail.
  const buf = await new Response(message.raw).arrayBuffer();
  const id = newId();
  const key = `raw/${id}.eml`;
  await env.MAIL.put(key, buf);

  const p = await parseForIndex(buf, Number(env.INDEX_MAX_BYTES));
  const threadId = await resolveThreadId(env.DB, { inReplyTo: p.inReplyTo, references: p.references });

  const decision = await decideSpam(env, {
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

  const stmts = insertMessageStmts(env, {
    id,
    key,
    size: buf.byteLength,
    now,
    local,
    threadId,
    parsed: p,
    inInbox: !spam && !rule.skipInbox,
    spam: decision,
  });
  stmts.push(
    env.DB.prepare(
      "INSERT INTO spam_senders (address, received) VALUES (lower(?), 1) ON CONFLICT(address) DO UPDATE SET received = received + 1",
    ).bind(p.fromAddr),
  );
  if (!spam && rule.action === "tag" && rule.tagId) {
    stmts.push(env.DB.prepare("INSERT INTO message_tags (message_id, tag_id, received_at) VALUES (?, ?, ?)").bind(id, rule.tagId, now));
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

  // Mail that skips the inbox (tag + skip_inbox) must not ping: there is nothing new in the inbox to look at.
  if (decision.quotaExhausted) ctx.waitUntil(
      sendQuotaNotice(env, now).catch((e) => {
        console.error("spam quota notice failed", e instanceof Error ? e.message : String(e));
        return false;
      }),
    );
  if (!spam && !rule.skipInbox) ctx.waitUntil(onStored(env, ctx, id));
}
