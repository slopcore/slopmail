import PostalMime from "postal-mime";
import type { SentManifest } from "../api/types";

export interface ParsedAttachment {
  filename: string;
  mimeType: string;
  size: number;
  contentId: string | null;
  inline: boolean;
  /** Set for sent-manifest attachments, which are fetched lazily via /api/uploads/:id. */
  uploadId?: string;
  blob(): Blob;
}

export interface ParsedMessage {
  ok: boolean;
  subject: string;
  from: { name: string | null; address: string } | null;
  to: string[];
  cc: string[];
  date: Date | null;
  html: string | null;
  text: string | null;
  attachments: ParsedAttachment[];
  /** Set when ok=false. */
  rawText?: string;
}

interface PmAddress { name?: string; address?: string; group?: PmAddress[] }

function flatten(list: PmAddress[] | undefined): string[] {
  const out: string[] = [];
  for (const a of list ?? []) {
    if (a.group) out.push(...flatten(a.group));
    else if (a.address) out.push(a.address);
  }
  return out;
}

function toBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array<ArrayBuffer> {
  if (typeof content === "string") return new TextEncoder().encode(content);
  if (content instanceof Uint8Array) return new Uint8Array(content);
  return new Uint8Array(content);
}

/** Never throws: on parser failure returns ok=false with the raw bytes decoded as text. */
export async function parseRawMessage(raw: ArrayBuffer): Promise<ParsedMessage> {
  try {
    const e = await new PostalMime().parse(raw);
    const date = e.date ? new Date(e.date) : null;
    return {
      ok: true,
      subject: e.subject ?? "",
      from: e.from?.address ? { name: e.from.name || null, address: e.from.address } : null,
      to: flatten(e.to as PmAddress[] | undefined),
      cc: flatten(e.cc as PmAddress[] | undefined),
      date: date && !Number.isNaN(date.getTime()) ? date : null,
      html: e.html ?? null,
      text: e.text ?? null,
      attachments: (e.attachments ?? []).map((a) => {
        const bytes = toBytes(a.content as ArrayBuffer | string);
        const mimeType = a.mimeType || "application/octet-stream";
        const contentId = a.contentId ?? null;
        return {
          filename: a.filename ?? "attachment",
          mimeType,
          size: bytes.byteLength,
          contentId,
          inline: a.disposition === "inline" && !!contentId,
          blob: () => new Blob([bytes], { type: "application/octet-stream" }) /* never the sender-declared type */,
        };
      }),
    };
  } catch {
    let rawText = "";
    try {
      rawText = new TextDecoder("utf-8").decode(raw);
    } catch { /* fall through */ }
    return {
      ok: false, subject: "", from: null, to: [], cc: [], date: null, html: null, text: null, attachments: [],
      rawText: rawText || "(unreadable message)",
    };
  }
}

export function parseSentManifest(m: SentManifest): ParsedMessage {
  return {
    ok: true,
    subject: m.subject,
    from: { name: null, address: m.from },
    to: m.to,
    cc: m.cc,
    date: new Date(m.date),
    html: m.html,
    text: m.text,
    attachments: m.attachments.map((a) => ({
      filename: a.filename,
      mimeType: a.contentType,
      size: a.size,
      contentId: null,
      inline: false,
      uploadId: a.uploadId,
      blob: () => {
        throw new Error(`attachment ${a.uploadId} must be fetched via /api/uploads/${a.uploadId}`);
      },
    })),
  };
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Map of contentId (without <>) -> data: URL for inline image attachments. */
export async function buildInlineMap(attachments: ParsedAttachment[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const a of attachments) {
    if (!a.inline || !a.contentId || !a.mimeType.toLowerCase().startsWith("image/")) continue;
    const bytes = new Uint8Array(await a.blob().arrayBuffer());
    map.set(a.contentId.replace(/^<|>$/g, ""), `data:${a.mimeType};base64,${toBase64(bytes)}`);
  }
  return map;
}
