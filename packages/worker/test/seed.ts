import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { handleEmail } from "../src/ingest/handler";
import { fakeEmail } from "./helpers";

export function mail(id: string, subject: string, extra: { from?: string; inReplyTo?: string } = {}): string {
  return [
    `Message-ID: <${id}@example.com>`,
    `From: ${extra.from ?? "Sender <sender@example.com>"}`,
    "To: me@example.test",
    `Subject: ${subject}`,
    ...(extra.inReplyTo ? [`In-Reply-To: <${extra.inReplyTo}@example.com>`] : []),
    "Content-Type: text/plain; charset=utf-8",
    "",
    `Body of ${subject}`,
    "",
  ].join("\r\n");
}

export async function deliver(raw: string, to: string): Promise<void> {
  const ctx = createExecutionContext();
  await handleEmail(fakeEmail(raw, to), env, ctx);
  await waitOnExecutionContext(ctx);
}

export async function resetAll(): Promise<void> {
  await env.DB.exec("DELETE FROM message_tags");
  await env.DB.exec("DELETE FROM messages_fts");
  await env.DB.exec("DELETE FROM messages");
  await env.DB.exec("DELETE FROM addresses");
  await env.DB.exec("DELETE FROM tags");
  for (const o of (await env.MAIL.list()).objects) await env.MAIL.delete(o.key);
}

/** me@: reply pair (a1,a2). shop@: s1,s2,s3. other@: o1. received_at is forced to be distinct and increasing. */
export async function seedStandard(): Promise<void> {
  await deliver(mail("a1", "Lunch?"), "me@example.test");
  await deliver(mail("a2", "Re: Lunch?", { inReplyTo: "a1", from: "Bob <bob@example.com>" }), "me@example.test");
  await deliver(mail("s1", "Deal 1"), "shop@example.test");
  await deliver(mail("s2", "Deal 2"), "shop@example.test");
  await deliver(mail("s3", "Deal 3"), "shop@example.test");
  await deliver(mail("o1", "Other"), "other@example.test");
  const order = ["a1", "a2", "s1", "s2", "s3", "o1"];
  for (let i = 0; i < order.length; i++) {
    await env.DB.prepare("UPDATE messages SET received_at = ? WHERE message_id = ?").bind(1_700_000_000_000 + i * 1000, `${order[i]}@example.com`).run();
    await env.DB.prepare("UPDATE message_tags SET received_at = (SELECT received_at FROM messages WHERE id = message_id)").run();
  }
}
