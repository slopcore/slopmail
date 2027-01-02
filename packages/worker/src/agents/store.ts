import { bumpTopicRevStmt } from "../live/topics";
import { randomToken, sha256Hex } from "../util/crypto";
import { newId } from "../util/ids";

/** What an agent may do. The owner picks these on the approval screen. */
export const SCOPES = ["mail.read", "mail.organize", "mail.send"] as const;
export type Scope = (typeof SCOPES)[number];

/** Known scopes in a space-separated list, in SCOPES order. */
export function parseScopes(raw: string): Scope[] {
  const asked = new Set(raw.split(/\s+/));
  return SCOPES.filter((s) => asked.has(s));
}

const CODE_TTL_MS = 5 * 60 * 1000;
export const ACCESS_TTL_MS = 60 * 60 * 1000;
/** An agent unused for this long has to be approved again. */
export const REFRESH_TTL_MS = 90 * 24 * 3600 * 1000;
/** A client whose refresh response got lost may repeat the request this long; later reuse means the token leaked. */
export const REUSE_GRACE_MS = 60 * 1000;
const TOUCH_EVERY_MS = 5 * 60 * 1000;

export interface CodeGrant {
  name: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  scopes: Scope[];
}

export interface TokenPair {
  access: string;
  refresh: string;
  scopes: string;
}

export async function createCode(db: D1Database, g: CodeGrant, now: number): Promise<string> {
  const code = randomToken(32);
  await db
    .prepare("INSERT INTO agent_codes (code_hash, name, client_id, redirect_uri, challenge, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(await sha256Hex(code), g.name, g.clientId, g.redirectUri, g.challenge, g.scopes.join(" "), now + CODE_TTL_MS)
    .run();
  return code;
}

/** Single-use: the row is deleted whether or not the rest of the exchange checks out. */
export async function takeCode(db: D1Database, code: string, now: number): Promise<CodeGrant | null> {
  const r = await db
    .prepare("DELETE FROM agent_codes WHERE code_hash = ? RETURNING name, client_id, redirect_uri, challenge, scopes, expires_at")
    .bind(await sha256Hex(code))
    .first<{ name: string; client_id: string; redirect_uri: string; challenge: string; scopes: string; expires_at: number }>();
  if (!r || r.expires_at <= now) return null;
  return { name: r.name, clientId: r.client_id, redirectUri: r.redirect_uri, challenge: r.challenge, scopes: parseScopes(r.scopes) };
}

async function newPair(db: D1Database, agentId: string, now: number): Promise<{ access: string; refresh: string; stmts: D1PreparedStatement[] }> {
  const access = `sma_${randomToken(32)}`;
  const refresh = `smr_${randomToken(32)}`;
  const insert = async (token: string, kind: "access" | "refresh", ttl: number) =>
    db.prepare("INSERT INTO agent_tokens (token_hash, agent_id, kind, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256Hex(token), agentId, kind, now + ttl);
  return { access, refresh, stmts: [await insert(access, "access", ACCESS_TTL_MS), await insert(refresh, "refresh", REFRESH_TTL_MS)] };
}

/** Adds the agent the owner approved and gives it its first tokens. */
export async function createAgent(db: D1Database, g: CodeGrant, host: string, now: number): Promise<TokenPair> {
  const id = newId();
  const scopes = g.scopes.join(" ");
  const pair = await newPair(db, id, now);
  await db.batch([
    db
      .prepare("INSERT INTO agents (id, name, client_id, host, scopes, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)")
      .bind(id, g.name, g.clientId, host, scopes, now),
    ...pair.stmts,
    bumpTopicRevStmt(db, "account"),
  ]);
  return { access: pair.access, refresh: pair.refresh, scopes };
}

/** Swaps a refresh token for a new pair. One that was already swapped ends the agent's access: it may have been stolen. */
export async function refreshTokens(db: D1Database, token: string, clientId: string | null, now: number): Promise<TokenPair | null> {
  const hash = await sha256Hex(token);
  const r = await db
    .prepare(
      `SELECT t.agent_id, t.expires_at, t.used_at, a.client_id, a.scopes FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
       WHERE t.token_hash = ? AND t.kind = 'refresh'`,
    )
    .bind(hash)
    .first<{ agent_id: string; expires_at: number; used_at: number | null; client_id: string; scopes: string }>();
  if (!r || r.expires_at <= now || (clientId !== null && clientId !== r.client_id)) return null;
  if (r.used_at !== null && now - r.used_at > REUSE_GRACE_MS) {
    await removeAgent(db, r.agent_id);
    return null;
  }
  const pair = await newPair(db, r.agent_id, now);
  await db.batch([db.prepare("UPDATE agent_tokens SET used_at = COALESCE(used_at, ?) WHERE token_hash = ?").bind(now, hash), ...pair.stmts]);
  return { access: pair.access, refresh: pair.refresh, scopes: r.scopes };
}

export async function readAccess(db: D1Database, token: string, now: number): Promise<{ agentId: string; scopes: Scope[] } | null> {
  const r = await db
    .prepare(
      `SELECT t.expires_at, a.id, a.scopes, a.last_used_at FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
       WHERE t.token_hash = ? AND t.kind = 'access'`,
    )
    .bind(await sha256Hex(token))
    .first<{ expires_at: number; id: string; scopes: string; last_used_at: number | null }>();
  if (!r || r.expires_at <= now) return null;
  if (r.last_used_at === null || now - r.last_used_at > TOUCH_EVERY_MS) {
    await db.prepare("UPDATE agents SET last_used_at = ? WHERE id = ?").bind(now, r.id).run();
  }
  return { agentId: r.id, scopes: parseScopes(r.scopes) };
}

export async function removeAgent(db: D1Database, id: string): Promise<boolean> {
  const [, r] = await db.batch([
    db.prepare("DELETE FROM agent_tokens WHERE agent_id = ?").bind(id),
    db.prepare("DELETE FROM agents WHERE id = ?").bind(id),
  ]);
  return (r!.meta.changes ?? 0) > 0;
}

/** Hourly cleanup: expired codes and tokens, then agents with no way left to sign in. */
export function agentCleanupStmts(db: D1Database, now: number): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM agent_codes WHERE expires_at < ?").bind(now),
    db.prepare("DELETE FROM agent_tokens WHERE expires_at < ?").bind(now),
    db.prepare("DELETE FROM agents WHERE NOT EXISTS (SELECT 1 FROM agent_tokens t WHERE t.agent_id = agents.id)"),
  ];
}
