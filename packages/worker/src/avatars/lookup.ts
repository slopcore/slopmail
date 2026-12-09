// Finds a domain's logo (its BIMI record, then its website icon) or a person's Gravatar. The Worker fetches, never
// the browser.
import { lookupDomains } from "./domain";

export interface Logo {
  body: ArrayBuffer;
  type: string;
  source: "bimi" | "icon" | "gravatar";
}

const MAX_BYTES = 100 * 1024;
const TIMEOUT_MS = 3000;

async function get(url: string, headers?: Record<string, string>): Promise<Response | null> {
  try {
    // Some sites refuse requests with no User-Agent, which is what Workers send. It names no install or owner.
    const res = await fetch(url, { headers: { "user-agent": "slopmail", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return res.ok ? res : null;
  } catch {
    return null;
  }
}

/** The body, or null if it is empty or over the limit (without reading the rest). */
async function readCapped(res: Response): Promise<ArrayBuffer | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return size ? new Blob(chunks as BlobPart[]).arrayBuffer() : null;
}

/** The image type from the file itself: sites often answer an icon URL with an HTML page. */
export function sniff(body: ArrayBuffer): string | null {
  const b = new Uint8Array(body);
  const starts = (...sig: number[]) => sig.every((v, i) => b[i] === v);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0x00, 0x00, 0x01, 0x00)) return "image/x-icon";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x52, 0x49, 0x46, 0x46) && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
  const head = new TextDecoder().decode(b.slice(0, 1024)).trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  return null;
}

async function image(url: string, source: Logo["source"]): Promise<Logo | null> {
  const res = await get(url);
  const body = res && (await readCapped(res));
  const type = body && sniff(body);
  if (!body || !type || (source === "bimi" && type !== "image/svg+xml") || (source === "gravatar" && type === "image/svg+xml")) return null;
  return { body, type, source };
}

/** The logo URL from `default._bimi.<domain>`, over DNS-over-HTTPS (Workers have no DNS API). */
async function bimiUrl(domain: string): Promise<string | null> {
  const res = await get(`https://cloudflare-dns.com/dns-query?name=default._bimi.${domain}&type=TXT`, {
    accept: "application/dns-json",
  });
  if (!res) return null;
  const json = (await res.json().catch(() => null)) as { Answer?: { type: number; data: string }[] } | null;
  for (const a of json?.Answer ?? []) {
    if (a.type !== 16) continue;
    // TXT data arrives as one or more quoted strings.
    const text = a.data.replace(/"\s+"/g, "").replace(/^"|"$/g, "");
    if (!/^v=BIMI1\s*;/i.test(text)) continue;
    const url = /;\s*l=\s*(https:\/\/[^;\s]+)/i.exec(text)?.[1];
    if (url) return url;
  }
  return null;
}

export async function findLogo(domain: string): Promise<Logo | null> {
  const domains = lookupDomains(domain);
  for (const d of domains) {
    const url = await bimiUrl(d);
    const logo = url ? await image(url, "bimi") : null;
    if (logo) return logo;
  }
  for (const d of domains) {
    for (const host of [d, `www.${d}`]) {
      for (const path of ["/apple-touch-icon.png", "/favicon.ico"]) {
        const logo = await image(`https://${host}${path}`, "icon");
        if (logo) return logo;
      }
    }
  }
  return null;
}

/** The Gravatar for an address hash (SHA-256), or null. d=404 makes "no Gravatar" a 404 rather than a stock image. */
export function findGravatar(hash: string): Promise<Logo | null> {
  return image(`https://gravatar.com/avatar/${hash}?s=128&d=404&r=g`, "gravatar");
}
