import { randomToken, sha256Hex } from "../util/crypto";

/** `__Host-` makes the browser refuse the cookie unless it is Secure, host-only and Path=/. */
export const SESSION_COOKIE = "__Host-sm_session";
/** The name before 0.13: still accepted, and swapped for SESSION_COOKIE on first use, so nobody is logged out. */
export const LEGACY_SESSION_COOKIE = "sm_session";
export const SESSION_TTL_S = 30 * 24 * 3600;
const TTL_MS = SESSION_TTL_S * 1000;
const SLIDE_BELOW_MS = 29 * 24 * 3600 * 1000;
/** A session keeps sliding while in use, but never past this age: then the passkey is needed again. */
export const SESSION_MAX_AGE_MS = 90 * 24 * 3600 * 1000;

export function sessionCookieHeader(value: string): string {
  return `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_S}`;
}

export function clearCookieHeader(): string {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}

export function clearLegacyCookieHeader(): string {
  return `${LEGACY_SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}

export async function createSession(db: D1Database, passkeyId: string, ua: string | null): Promise<{ cookie: string }> {
  const cookie = randomToken(32);
  const now = Date.now();
  await db
    .prepare("INSERT INTO sessions (id_hash, passkey_id, user_agent, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(cookie), passkeyId, ua, now, now + TTL_MS)
    .run();
  return { cookie };
}

export async function readSession(
  db: D1Database,
  cookieValue: string,
  now: number,
): Promise<{ idHash: string; refreshed: boolean } | null> {
  const idHash = await sha256Hex(cookieValue);
  const row = await db
    .prepare("SELECT created_at, expires_at FROM sessions WHERE id_hash = ?")
    .bind(idHash)
    .first<{ created_at: number; expires_at: number }>();
  if (!row || row.expires_at <= now) return null;
  const hardEnd = row.created_at + SESSION_MAX_AGE_MS;
  if (hardEnd <= now) return null;
  if (row.expires_at - now < SLIDE_BELOW_MS && row.expires_at < hardEnd) {
    await db.prepare("UPDATE sessions SET expires_at = ? WHERE id_hash = ?").bind(Math.min(now + TTL_MS, hardEnd), idHash).run();
    return { idHash, refreshed: true };
  }
  return { idHash, refreshed: false };
}

export async function deleteSession(db: D1Database, idHash: string): Promise<boolean> {
  const r = await db.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(idHash).run();
  return (r.meta.changes ?? 0) > 0;
}
