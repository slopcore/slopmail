import { randomToken, sha256Hex } from "../util/crypto";

export const ENROLL_TOKEN_TTL_MS = 60 * 60 * 1000;

export async function createEnrollToken(db: D1Database, now: number): Promise<string> {
  const token = randomToken(32);
  await db
    .prepare("INSERT INTO enroll_tokens (token_hash, expires_at) VALUES (?, ?)")
    .bind(await sha256Hex(token), now + ENROLL_TOKEN_TTL_MS)
    .run();
  return token;
}

/** Non-consuming check, used when issuing registration options. */
export async function isEnrollTokenValid(db: D1Database, token: string, now: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM enroll_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
    .bind(await sha256Hex(token), now)
    .first();
  return row !== null;
}

/** Atomic single-use consume. */
export async function consumeEnrollToken(db: D1Database, token: string, now: number): Promise<boolean> {
  const r = await db
    .prepare("UPDATE enroll_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
    .bind(now, await sha256Hex(token), now)
    .run();
  return (r.meta.changes ?? 0) > 0;
}
