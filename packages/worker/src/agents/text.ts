import PostalMime from "postal-mime";
import type { Env } from "../env";
import type { SentManifest } from "../api/routes/send";

const SKIP = new Set(["style", "script", "head", "title"]);
const BREAKS = new Set(["br", "p", "div", "tr", "table", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "hr", "section", "article", "header", "footer", "pre"]);
const ENTITIES: Record<string, string> = { nbsp: " ", lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", euro: "€", pound: "£", zwnj: "", zwj: "", shy: "" };

const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? whole;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n < 0xe000) ? String.fromCodePoint(n) : "";
  });

/** Readable text from an HTML email: line breaks kept, links as "text (url)". One pass, so its cost is linear. */
export function htmlToText(html: string): string {
  const lower = html.toLowerCase();
  let out = "";
  let href = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    out += decode(html.slice(i, lt === -1 ? html.length : lt).replace(/\s+/g, " "));
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break;
    i = gt + 1;
    const m = /^<(\/?)([a-z][a-z0-9]*)/.exec(lower.slice(lt, Math.min(gt, lt + 20)));
    if (!m) continue;
    const closing = m[1] === "/";
    const name = m[2]!;
    if (!closing && SKIP.has(name)) {
      const close = lower.indexOf(`</${name}`, i);
      if (close === -1) break;
      i = close;
    } else if (name === "a") {
      if (closing) {
        if (href) out += ` (${href})`;
        href = "";
      } else {
        const h = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html.slice(lt, Math.min(gt, lt + 4096)));
        const url = decode(h?.[1] ?? h?.[2] ?? h?.[3] ?? "").trim();
        href = /^(https?:|mailto:)/i.test(url) ? url : "";
      }
    } else if (BREAKS.has(name)) out += "\n";
    else if (name === "td" || name === "th") out += " ";
  }
  return tidy(out);
}

const tidy = (s: string) =>
  s
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

export interface FullMessage {
  text: string;
  /** Where a reply should go, when the sender asked for somewhere other than the From address. */
  replyTo: string[];
  attachments: { filename: string; type: string; size: number | null }[];
  /** Only the start of a large message is read, so the last attachments may be missing. */
  partial: boolean;
}

/** Reads a stored message in full, or its first INDEX_MAX_BYTES: that is as much parsing as the free plan's CPU allows. */
export async function readFull(env: Env, key: string, direction: "in" | "out"): Promise<FullMessage | null> {
  const max = Number(env.INDEX_MAX_BYTES);
  if (direction === "out") {
    const obj = await env.MAIL.get(key);
    if (!obj) return null;
    const m = await obj.json<SentManifest>();
    return {
      text: m.text,
      replyTo: [],
      attachments: m.attachments.map((a) => ({ filename: a.filename, type: a.contentType, size: a.size })),
      partial: false,
    };
  }
  const obj = await env.MAIL.get(key, { range: { offset: 0, length: max } });
  if (!obj) return null;
  const partial = obj.size > max;
  const email = await PostalMime.parse(await obj.arrayBuffer());
  return {
    text: email.text?.trim() ? email.text.replace(/\r\n?/g, "\n").trim() : htmlToText(email.html ?? ""),
    replyTo: (email.replyTo ?? []).flatMap((a) => (a.address ? [a.address] : [])),
    attachments: email.attachments.map((a, i) => ({
      filename: a.filename || "unnamed",
      type: a.mimeType,
      // The last one may have been cut short.
      size: partial && i === email.attachments.length - 1 ? null : typeof a.content === "string" ? a.content.length : a.content.byteLength,
    })),
    partial,
  };
}
