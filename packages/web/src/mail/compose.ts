import { ulid } from "ulid";
import { ApiError } from "../api/client";
import { send } from "../api/endpoints";
import type { MessageMeta } from "../api/types";

export interface Draft {
  clientId: string;
  fromLocal: string;
  fromName: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  replyToMessageId?: string;
  uploads: { id: string; filename: string; size: number }[];
}

export const MAX_RECIPIENTS = 50;
export const MAX_UPLOADS = 19;
/** floor(40 MiB / 1.37): base64 overhead on the provider's 40 MiB limit (matches the Worker). */
export const MAX_TOTAL_BYTES = Math.floor((40 * 1024 * 1024) / 1.37);
const LOCAL_RE = /^[a-z0-9._+-]{1,64}$/i;

/** Header values must be single-line: collapse CR/LF runs to one space. */
export const oneLine = (s: string): string => s.replace(/[\r\n]+/g, " ");
export const newClientId = (): string => ulid();

/** clientId is generated once here and reused for every retry of the draft. */
export function createDraft(init: Partial<Draft> = {}): Draft {
  return {
    fromLocal: "",
    to: [],
    cc: [],
    bcc: [],
    text: "",
    uploads: [],
    ...init,
    subject: oneLine(init.subject ?? ""),
    fromName: oneLine(init.fromName ?? ""),
    clientId: init.clientId ?? ulid(),
  };
}

/** Split a comma/space/semicolon separated string into trimmed, non-empty tokens. */
export function splitAddresses(s: string): string[] {
  return s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
}

export function isEmailLike(s: string): boolean {
  return /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(s);
}

export function totalUploadBytes(d: Pick<Draft, "uploads">): number {
  return d.uploads.reduce((n, u) => n + u.size, 0);
}

export function validateDraft(d: Draft): string | null {
  if (!LOCAL_RE.test(d.fromLocal)) return "Enter a valid From address (letters, digits and . _ + -).";
  if (/[\r\n]/.test(d.subject) || /[\r\n]/.test(d.fromName)) return "Subject and name must be a single line.";
  const all = [...d.to, ...d.cc, ...d.bcc];
  if (all.length === 0) return "Add at least one recipient.";
  if (all.length > MAX_RECIPIENTS) return `Too many recipients (limit ${MAX_RECIPIENTS}).`;
  const bad = all.find((a) => !isEmailLike(a));
  if (bad) return `"${bad}" is not a valid email address.`;
  if (d.uploads.length > MAX_UPLOADS) return `Too many attachments (limit ${MAX_UPLOADS}).`;
  if (totalUploadBytes(d) > MAX_TOTAL_BYTES) return "Attachments are too large (limit about 29 MB in total).";
  return null;
}

const dedupe = (xs: string[]) => {
  const seen = new Set<string>();
  return xs.filter((x) => {
    const k = x.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

export function replyDraft(
  orig: MessageMeta & { text: string | null },
  mode: "reply" | "replyAll" | "forward",
  ownDomain: string,
): Draft {
  const suffix = `@${ownDomain}`.toLowerCase();
  const isOwn = (a: string) => a.toLowerCase().endsWith(suffix);
  const forward = mode === "forward";
  const prefix = forward ? "Fwd: " : "Re: ";
  const subject = orig.subject.toLowerCase().startsWith(prefix.toLowerCase()) ? orig.subject : `${prefix}${orig.subject}`;
  const when = new Date(orig.receivedAt).toUTCString();
  const who = orig.fromName ? `${orig.fromName} <${orig.fromAddr}>` : orig.fromAddr;
  const quoted = (orig.text ?? "").replace(/\r\n?/g, "\n").split("\n").map((l) => `> ${l}`).join("\n");
  const header = forward ? `---------- Forwarded message ----------\nFrom: ${who}\nDate: ${when}\nSubject: ${orig.subject}\nTo: ${orig.to.join(", ")}\n` : `On ${when}, ${who} wrote:`;
  const text = `\n\n${header}\n${quoted}\n`;

  let toList: string[] = [];
  let ccList: string[] = [];
  if (!forward) {
    // Replying to our own sent message goes to its recipients, not to ourselves.
    toList = orig.direction === "out" ? [...orig.to] : [orig.fromAddr];
    if (mode === "replyAll" && orig.direction === "out") toList = toList.filter((a) => !isOwn(a));
    if (mode === "replyAll") {
      const taken = new Set(toList.map((a) => a.toLowerCase()));
      ccList = dedupe([...(orig.direction === "out" ? orig.cc : [...orig.to, ...orig.cc])]).filter(
        (a) => !isOwn(a) && !taken.has(a.toLowerCase()),
      );
    }
  }
  const fromLocal = orig.direction === "out" ? orig.fromAddr.split("@")[0]! : (orig.recipientLocal ?? "me");
  return createDraft({
    fromLocal,
    to: toList,
    cc: ccList,
    subject: oneLine(subject),
    text,
    ...(forward ? {} : { replyToMessageId: orig.id }),
  });
}

export type SendOutcome =
  | { kind: "sent"; id: string; threadId: string; stored: boolean }
  | { kind: "error"; message: string; retryable: boolean; offline?: boolean };

/** Retryable: network failure (offline: true, the caller queues it in the Outbox), 5xx, 502. Everything else is shown to the user as-is. */
export async function sendDraft(d: Draft): Promise<SendOutcome> {
  try {
    const r = await send({
      fromLocal: d.fromLocal,
      ...(d.fromName ? { fromName: d.fromName } : {}),
      to: d.to,
      cc: d.cc,
      bcc: d.bcc,
      subject: d.subject,
      text: d.text,
      ...(d.replyToMessageId ? { replyToMessageId: d.replyToMessageId } : {}),
      uploadIds: d.uploads.map((u) => u.id),
      clientId: d.clientId,
    });
    return { kind: "sent", id: r.id, threadId: r.threadId, stored: r.stored };
  } catch (e) {
    if (e instanceof ApiError) {
      if (e.status === 0) return { kind: "error", retryable: true, offline: true, message: "Network error." };
      if (e.status >= 500) {
        return { kind: "error", retryable: true, message: "Sending failed on the server. You can retry; it won't send twice." };
      }
      const msg: Record<number, string> = {
        400: "The message was rejected as invalid. Check the addresses and attachments.",
        404: "The message you're replying to no longer exists.",
        409: "Sending isn't set up for this domain.",
        413: "The message is too large to send.",
      };
      return { kind: "error", retryable: false, message: msg[e.status] ?? `Sending failed (${e.code}).` };
    }
    return { kind: "error", retryable: true, offline: true, message: "Network error." };
  }
}

/** Plain-text fallback when the original has no text part. */
export function htmlToPlain(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style").forEach((n) => n.remove());
  return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}
