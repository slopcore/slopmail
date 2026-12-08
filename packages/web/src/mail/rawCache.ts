import { buildInlineMap, parseRawMessage, parseSentManifest, type ParsedMessage } from "./parse";
import { rawMessage } from "../api/endpoints";
import type { MessageMeta, SentManifest } from "../api/types";

export interface LoadedMessage {
  parsed: ParsedMessage;
  inline: Map<string, string>;
  /** Raw RFC 822 bytes for inbound mail (for the .eml fallback); null for sent messages. */
  raw: ArrayBuffer | null;
}

// Raw bodies are immutable per id, so cache the load for the session, bounded LRU by count and bytes.
export const MAX_ENTRIES = 50;
export const MAX_BYTES = 100 * 1024 * 1024;

interface Entry { p: Promise<LoadedMessage>; bytes: number }
const cache = new Map<string, Entry>(); // insertion order = LRU order (oldest first)
let total = 0;
let epoch = 0;

export function clearRawCache(): void {
  epoch++;
  cache.clear();
  total = 0;
}

export function cacheStats(): { entries: number; bytes: number } {
  return { entries: cache.size, bytes: total };
}

function approxBytes(l: LoadedMessage): number {
  let n = l.raw?.byteLength ?? 0;
  n += (l.parsed.html?.length ?? 0) + (l.parsed.text?.length ?? 0) + (l.parsed.rawText?.length ?? 0);
  for (const a of l.parsed.attachments) n += a.size;
  for (const v of l.inline.values()) n += v.length;
  return n;
}

function evict(keep: string) {
  for (const [k, e] of cache) {
    if (cache.size <= MAX_ENTRIES && total <= MAX_BYTES) break;
    if (k === keep) continue;
    cache.delete(k);
    total -= e.bytes;
  }
}

export function loadMessage(m: Pick<MessageMeta, "id" | "direction">): Promise<LoadedMessage> {
  const hit = cache.get(m.id);
  if (hit) {
    cache.delete(m.id); // refresh recency
    cache.set(m.id, hit);
    return hit.p;
  }
  const myEpoch = epoch;
  const p = (async (): Promise<LoadedMessage> => {
    const res = await rawMessage(m.id);
    if (m.direction === "out") {
      return { parsed: parseSentManifest((await res.json()) as SentManifest), inline: new Map(), raw: null };
    }
    const raw = await res.arrayBuffer();
    const parsed = await parseRawMessage(raw);
    // Keep the raw bytes only for the ok=false .eml fallback.
    return { parsed, inline: await buildInlineMap(parsed.attachments), raw: parsed.ok ? null : raw };
  })();
  const entry: Entry = { p, bytes: 0 };
  cache.set(m.id, entry);
  evict(m.id);
  p.then(
    (l) => {
      if (epoch !== myEpoch || cache.get(m.id) !== entry) return;
      entry.bytes = approxBytes(l);
      total += entry.bytes;
      evict(m.id);
    },
    () => {
      if (cache.get(m.id) === entry) cache.delete(m.id);
    },
  );
  return p;
}
