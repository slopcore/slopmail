import PostalMime from "postal-mime";
import type { Email } from "postal-mime";
import { newId } from "../util/ids";

// INDEX_MAX_BYTES (wrangler.jsonc) bounds full MIME parsing on the free plan.
// Messages larger than it are indexed from the header block only.
// Measured with scripts/bench-parse.mjs (Node, postal-mime, 20 runs, median):
//   size      median ms
//   64 KiB    0.60
//   128 KiB   0.90
//   256 KiB   1.47
//   512 KiB   2.84   <- largest with median <= 4 ms
//   INDEX_MAX_BYTES = 262144: the 512 KiB bench result halved for edge-CPU headroom.
//   1 MiB     5.60
// Node on a dev laptop; workerd on the free plan may be slower.

const MAX_BODY = 64 * 1024;

export interface ParsedIndex {
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  fromAddr: string;
  fromName: string | null;
  to: string[];
  cc: string[];
  subject: string;
  date: number | null;
  snippet: string;
  bodyText: string;
  hasAttachments: boolean;
  auth: { spf: string; dkim: string; dmarc: string };
  headersOnly: boolean;
}

const stripBrackets = (s: string) => s.trim().replace(/^<|>$/g, "");

// Linear single-pass tag stripper. Input is capped so CPU does not scale with
// attacker-controlled HTML size.
const MAX_HTML = MAX_BODY * 4;
const SKIP = ["style", "script", "head"];

function stripTags(htmlIn: string): string {
  const html = htmlIn.slice(0, MAX_HTML);
  const lower = html.toLowerCase();
  let out = "";
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break; // unclosed tag: drop the rest
    const name = /^<([a-z]+)/.exec(lower.slice(lt, lt + 10))?.[1];
    i = gt + 1;
    if (name && SKIP.includes(name) && lower[lt + 1 + name.length] !== "/") {
      const close = lower.indexOf(`</${name}`, i);
      if (close === -1) break;
      const cgt = html.indexOf(">", close);
      if (cgt === -1) break;
      i = cgt + 1;
    }
    out += " ";
  }
  return out
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, " ")
    .replace(/&gt;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/</g, " ");
}

/** How much of a message the header-only index reads. */
export const HEAD_BYTES = 64 * 1024;
const MAX_HEADER_FALLBACK = HEAD_BYTES;

function headerBlock(raw: ArrayBuffer): Uint8Array {
  const b = new Uint8Array(raw);
  const lim = Math.min(b.length, MAX_HEADER_FALLBACK);
  for (let i = 0; i < lim; i++) {
    if (b[i] !== 10) continue;
    if (b[i + 1] === 10) return b.subarray(0, i + 2);
    if (b[i + 1] === 13 && b[i + 2] === 10) return b.subarray(0, i + 3);
  }
  return b.subarray(0, lim);
}

// The authserv-id Cloudflare Email Routing signs its results with.
const AUTHSERV = /^\s*(i=\d+\s*;\s*)?mx\.cloudflare\.net\s*;/i;

// Cloudflare Email Routing prepends this block above the sender's headers, in this order (checked on real mail):
// Received, ARC-Seal, ARC-Message-Signature, ARC-Authentication-Results, Received-SPF, Authentication-Results,
// X-CF-SpamH-Score.
const CF_BLOCK = new Set([
  "received", "arc-seal", "arc-message-signature", "arc-authentication-results", "received-spf",
  "authentication-results", "x-cf-spamh-score",
]);
const CF_BLOCK_END = "x-cf-spamh-score";

/** The headers Cloudflare added: the leading run of its kinds, ending after its spam score header. */
function cloudflareBlock(headers: Email["headers"]): Email["headers"] {
  const out: Email["headers"] = [];
  for (const h of headers) {
    if (!CF_BLOCK.has(h.key)) break;
    out.push(h);
    if (h.key === CF_BLOCK_END) break;
  }
  return out;
}

/**
 * SPF/DKIM/DMARC as judged by Cloudflare. A sender can write these headers too, so only Cloudflare's own block at
 * the top counts, and within it only a result that carries Cloudflare's id. A sender's copy further down, even
 * when Cloudflare didn't add one, is never read.
 */
function authResult(email: Email, fromAddr: string): { spf: string; dkim: string; dmarc: string } {
  const block = cloudflareBlock(email.headers);
  const trusted = (name: string) => {
    const value = block.find((h) => h.key === name)?.value;
    return value && AUTHSERV.test(value) ? value : undefined;
  };
  // Comments and quoted strings can hold sender-chosen text, so drop them before splitting into results.
  const parts = (trusted("authentication-results") ?? trusted("arc-authentication-results") ?? "")
    .replace(/"(\\.|[^"\\])*"/g, "")
    .replace(/\([^()]*\)/g, "")
    .split(";")
    .map((s) => s.trim().toLowerCase());
  const find = (method: string) => parts.find((s) => s.startsWith(`${method}=`));
  const result = (method: string) => /=(\w+)/.exec(find(method) ?? "")?.[1] ?? "none";
  // DMARC must be about the domain we show: with two From headers they can differ.
  const judged = /\bheader\.from=([^\s;]+)/.exec(find("dmarc") ?? "")?.[1];
  const shown = fromAddr.slice(fromAddr.lastIndexOf("@") + 1).toLowerCase();
  return { spf: result("spf"), dkim: result("dkim"), dmarc: judged && judged !== shown ? "none" : result("dmarc") };
}

function minimal(): ParsedIndex {
  return {
    messageId: `${newId()}@slopmail.invalid`, inReplyTo: null, references: [],
    fromAddr: "(unknown sender)", fromName: null, to: [], cc: [], subject: "", date: null,
    snippet: "", bodyText: "", hasAttachments: false,
    auth: { spf: "none", dkim: "none", dmarc: "none" }, headersOnly: true,
  };
}

/**
 * `raw` may be just the start of the message (at least HEAD_BYTES) when `totalSize`, the full size, is over
 * `maxBytes`: only the header block is parsed then.
 */
export async function parseForIndex(raw: ArrayBuffer, maxBytes: number, totalSize = raw.byteLength): Promise<ParsedIndex> {
  let headersOnly = totalSize > maxBytes;
  let email: Email;
  try {
    email = await PostalMime.parse(headersOnly ? headerBlock(raw) : raw);
  } catch {
    if (headersOnly) return minimal();
    headersOnly = true;
    try {
      email = await PostalMime.parse(headerBlock(raw));
    } catch {
      return minimal();
    }
  }

  let bodyText = "";
  if (!headersOnly) {
    bodyText = (email.text?.trim() || (email.html ? stripTags(email.html) : "")).replace(/\s+/g, " ").trim().slice(0, MAX_BODY);
  }

  const ct = email.headers.find((h) => h.key === "content-type")?.value ?? "";
  const hasAttachments = headersOnly ? /^\s*multipart\/mixed/i.test(ct) : email.attachments.length > 0;

  const t = email.date ? Date.parse(email.date) : NaN;
  const addrs = (l?: { address?: string }[]) => (l ?? []).flatMap((a) => (a.address ? [a.address] : []));

  const clean = (s: string | undefined) => stripBrackets(s ?? "").trim();
  return {
    messageId: clean(email.messageId) || `${newId()}@slopmail.invalid`,
    inReplyTo: clean(email.inReplyTo) || null,
    references: (email.references ?? "").split(/\s+/).map(clean).filter(Boolean),
    fromAddr: email.from?.address || "(unknown sender)",
    fromName: email.from?.name || null,
    to: addrs(email.to),
    cc: addrs(email.cc),
    subject: email.subject ?? "",
    date: Number.isNaN(t) ? null : t,
    snippet: bodyText.slice(0, 200),
    bodyText,
    hasAttachments,
    auth: authResult(email, email.from?.address ?? ""),
    headersOnly,
  };
}
