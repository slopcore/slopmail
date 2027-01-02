import type { Env } from "../env";
import { b64url, fromB64url, hmacSign, hmacVerify } from "../util/crypto";

/**
 * Who is asking for access. Two ways in, both without storing anything:
 * - a Client ID Metadata Document: the client_id is an https URL that serves the client's name and redirect URIs;
 * - dynamic registration: the client_id we hand out is the registration itself, signed.
 */
export interface Client {
  id: string;
  name: string;
  redirectUris: string[];
  /** The host a metadata document came from, so its name can be trusted that far. Null for a self-described client. */
  verifiedHost: string | null;
}

const MAX_URIS = 10;
const MAX_URI = 512;
const MAX_DOC_BYTES = 64 * 1024;
const DOC_TIMEOUT_MS = 5000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Schemes a browser would run, render or read locally instead of handing to an app. */
const UNSAFE_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:", "http:", "ws:", "wss:", "ftp:", "filesystem:", "view-source:"]);

function parseUrl(s: string): URL | null {
  try {
    return new URL(s);
  } catch {
    return null;
  }
}

export const isLoopback = (u: URL) => u.protocol === "http:" && LOOPBACK.has(u.hostname);

/** https anywhere, http only to this computer, or an app's own scheme (cursor://…). */
export function validRedirectUri(s: unknown): s is string {
  if (typeof s !== "string" || s.length > MAX_URI || s.includes("#")) return false;
  const u = parseUrl(s);
  if (!u || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (isLoopback(u)) return true;
  return !UNSAFE_SCHEMES.has(u.protocol) && /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 section 7.3). */
export function redirectAllowed(registered: string[], asked: string): boolean {
  if (registered.includes(asked)) return true;
  const a = parseUrl(asked);
  if (!a || !isLoopback(a)) return false;
  return registered.some((r) => {
    const u = parseUrl(r);
    return u !== null && isLoopback(u) && u.hostname === a.hostname && u.pathname === a.pathname && u.search === a.search;
  });
}

/** What to show the owner for where approval sends them. */
export function redirectHost(uri: string): string {
  const u = new URL(uri);
  if (isLoopback(u)) return "this computer";
  return u.protocol === "https:" ? u.host : `${u.protocol}//${u.host}`;
}

// Control and direction-changing characters could make a name read as something it isn't.
const cleanName = (v: unknown) => (typeof v === "string" ? v.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").trim().slice(0, 60) : "");

const signed = (payload: string) => `agent-client.${payload}`;

export async function registerClient(env: Env, b: Record<string, unknown>): Promise<Client | null> {
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_URIS || !uris.every(validRedirectUri)) return null;
  const name = cleanName(b.client_name) || "Unnamed agent";
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ n: name, r: uris })));
  return { id: `dcr.${payload}.${await hmacSign(env.SESSION_SECRET, signed(payload))}`, name, redirectUris: uris, verifiedHost: null };
}

async function readRegistered(env: Env, id: string): Promise<Client | null> {
  const [, payload, sig, extra] = id.split(".");
  if (!payload || !sig || extra !== undefined || !(await hmacVerify(env.SESSION_SECRET, signed(payload), sig))) return null;
  const p = JSON.parse(new TextDecoder().decode(fromB64url(payload))) as { n: string; r: string[] };
  return { id, name: p.n, redirectUris: p.r, verifiedHost: null };
}

async function readCapped(res: Response): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let size = 0;
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + decoder.decode();
    size += value.byteLength;
    if (size > MAX_DOC_BYTES) {
      await reader.cancel();
      return null;
    }
    out += decoder.decode(value, { stream: true });
  }
}

async function readMetadataDocument(id: string): Promise<Client | null> {
  const u = parseUrl(id);
  // A public host name on the default port, with a path, written the one way URLs normalise to.
  if (!u || u.protocol !== "https:" || u.href !== id || u.port || u.username || u.password || u.hash || u.pathname === "/") return null;
  if (!/\.[a-z][a-z0-9-]*$/i.test(u.hostname)) return null;
  try {
    const res = await fetch(id, { headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(DOC_TIMEOUT_MS) });
    if (res.status !== 200) {
      await res.body?.cancel();
      return null;
    }
    const text = await readCapped(res);
    const d = text === null ? null : (JSON.parse(text) as Record<string, unknown> | null);
    if (!d || d.client_id !== id || !Array.isArray(d.redirect_uris)) return null;
    const redirectUris = d.redirect_uris.slice(0, 50).filter(validRedirectUri);
    return { id, name: cleanName(d.client_name) || u.hostname, redirectUris, verifiedHost: u.hostname };
  } catch {
    return null;
  }
}

export async function readClient(env: Env, id: string): Promise<Client | null> {
  if (id.length > 8192) return null;
  return id.startsWith("dcr.") ? readRegistered(env, id) : readMetadataDocument(id);
}
