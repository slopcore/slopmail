import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Env } from "../env";
import { fromB64url, hmacSign, hmacVerify, randomToken } from "../util/crypto";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export function expectedOrigins(env: Env): string[] {
  const origins = [`https://${env.HOSTNAME}`];
  if (env.HOSTNAME === "localhost") origins.push("http://localhost");
  return origins;
}

/** Origin check for localhost, where any port is acceptable. */
function localhostOrigin(origin: string): boolean {
  return /^https?:\/\/localhost(:\d+)?$/.test(origin);
}

/**
 * simplewebauthn compares origins by exact match, so for localhost we read the
 * origin out of clientDataJSON ourselves and then require it to match the pattern.
 */
function originsFor(env: Env, response: { response: { clientDataJSON: string } }): string[] {
  const base = expectedOrigins(env);
  if (env.HOSTNAME !== "localhost") return base;
  try {
    const cd = JSON.parse(new TextDecoder().decode(fromB64url(response.response.clientDataJSON))) as { origin?: unknown };
    if (typeof cd.origin === "string" && localhostOrigin(cd.origin)) return [...base, cd.origin];
  } catch {
    // fall through to the strict list
  }
  return base;
}

async function storeChallenge(db: D1Database, challenge: string): Promise<string> {
  const id = randomToken(16);
  await db
    .prepare("INSERT INTO challenges (id, challenge, expires_at) VALUES (?, ?, ?)")
    .bind(id, challenge, Date.now() + CHALLENGE_TTL_MS)
    .run();
  return id;
}

/** Single-use: the row is deleted whether or not it is still valid. */
export async function takeChallenge(db: D1Database, id: string): Promise<string | null> {
  const row = await db
    .prepare("DELETE FROM challenges WHERE id = ? RETURNING challenge, expires_at")
    .bind(id)
    .first<{ challenge: string; expires_at: number }>();
  if (!row || row.expires_at <= Date.now()) return null;
  return row.challenge;
}

async function webauthnUserId(db: D1Database): Promise<Uint8Array<ArrayBuffer>> {
  const fresh = randomToken(32);
  await db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('webauthn_user_id', ?)").bind(fresh).run();
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'webauthn_user_id'").first<{ value: string }>();
  return fromB64url(row!.value) as Uint8Array<ArrayBuffer>;
}

export async function enrollOptions(env: Env) {
  const existing = await env.DB.prepare("SELECT id, transports FROM passkeys").all<{ id: string; transports: string | null }>();
  const options = await generateRegistrationOptions({
    rpID: env.HOSTNAME,
    rpName: "slopmail · " + env.DOMAIN,
    userName: "owner@" + env.DOMAIN,
    userID: await webauthnUserId(env.DB),
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    excludeCredentials: existing.results.map((p) => ({
      id: p.id,
      transports: p.transports ? (JSON.parse(p.transports) as string[]) : undefined,
    })),
  });
  const challengeId = await storeChallenge(env.DB, options.challenge);
  return { ...options, challengeId };
}

/**
 * Login options are public, so they store nothing: the challenge travels in a signed, expiring id
 * (`<challenge>.<expires>.<hmac>`). Only a verified login writes a row, in `useLoginChallenge`, to stop replays.
 */
export async function loginOptions(env: Env, now = Date.now()) {
  const options = await generateAuthenticationOptions({ rpID: env.HOSTNAME, userVerification: "required" });
  const exp = now + CHALLENGE_TTL_MS;
  const sig = await hmacSign(env.SESSION_SECRET, `login.${options.challenge}.${exp}`);
  return { ...options, challengeId: `${options.challenge}.${exp}.${sig}` };
}

/** The challenge inside a login challenge id, or null if it is malformed, forged or expired. Writes nothing. */
export async function readLoginChallenge(env: Env, id: string, now = Date.now()): Promise<{ challenge: string; exp: number } | null> {
  const parts = id.split(".");
  if (parts.length !== 3) return null;
  const [challenge, expStr, sig] = parts as [string, string, string];
  if (!challenge || !/^\d+$/.test(expStr)) return null;
  const exp = Number(expStr);
  if (exp <= now || exp > now + CHALLENGE_TTL_MS) return null;
  if (!(await hmacVerify(env.SESSION_SECRET, `login.${challenge}.${exp}`, sig))) return null;
  return { challenge, exp };
}

/** Marks a login challenge used, after its assertion verified. False if it was used before (a replay). */
export async function useLoginChallenge(db: D1Database, c: { challenge: string; exp: number }): Promise<boolean> {
  const r = await db
    .prepare("INSERT INTO challenges (id, challenge, expires_at) VALUES (?, '', ?) ON CONFLICT(id) DO NOTHING")
    .bind(`used:${c.challenge}`, c.exp)
    .run();
  return (r.meta.changes ?? 0) > 0;
}

export type AssertionResult =
  | { ok: true; passkeyId: string }
  | { ok: false; status: 400 | 401; error: "bad_request" | "bad_challenge" | "unauthorized" };

/**
 * Checks a passkey assertion made against `loginOptions` (for a login, or to confirm a sensitive change):
 * signed challenge, signature, single use. Updates the passkey's counter on success.
 */
export async function checkAssertion(env: Env, b: Record<string, unknown> | null): Promise<AssertionResult> {
  const challengeId = typeof b?.challengeId === "string" ? b.challengeId : "";
  if (!b || !challengeId || typeof b.response !== "object" || !b.response) return { ok: false, status: 400, error: "bad_request" };
  const c = await readLoginChallenge(env, challengeId);
  if (!c) return { ok: false, status: 400, error: "bad_challenge" };
  const r = await verifyLogin(env, c.challenge, b.response as AuthenticationResponseJSON);
  if (!r) return { ok: false, status: 401, error: "unauthorized" };
  if (!(await useLoginChallenge(env.DB, c))) return { ok: false, status: 400, error: "bad_challenge" };
  await env.DB.prepare("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?")
    .bind(r.newCounter, Date.now(), r.passkeyId)
    .run();
  return { ok: true, passkeyId: r.passkeyId };
}

export type VerifiedPasskey ={ id: string; publicKey: Uint8Array; counter: number; transports: string[] | null };

export async function verifyEnrollment(
  env: Env,
  challenge: string,
  response: RegistrationResponseJSON,
): Promise<VerifiedPasskey | null> {
  let v;
  try {
    v = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: originsFor(env, response),
      expectedRPID: env.HOSTNAME,
      requireUserVerification: true,
    });
  } catch {
    return null;
  }
  if (!v.verified || !v.registrationInfo) return null;
  const c = v.registrationInfo.credential;
  return {
    id: c.id,
    publicKey: c.publicKey,
    counter: c.counter,
    transports: (c.transports as string[] | undefined) ?? null,
  };
}

export async function verifyLogin(
  env: Env,
  challenge: string,
  response: AuthenticationResponseJSON,
): Promise<{ passkeyId: string; newCounter: number } | null> {
  const row = await env.DB.prepare("SELECT id, public_key, counter, transports FROM passkeys WHERE id = ?")
    .bind(response.id)
    .first<{ id: string; public_key: ArrayBuffer; counter: number; transports: string | null }>();
  if (!row) return null;
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: originsFor(env, response),
      expectedRPID: env.HOSTNAME,
      requireUserVerification: true,
      credential: {
        id: row.id,
        publicKey: new Uint8Array(row.public_key),
        counter: row.counter,
        transports: row.transports ? JSON.parse(row.transports) : undefined,
      },
    });
  } catch {
    return null;
  }
  if (!v.verified) return null;
  return { passkeyId: row.id, newCounter: v.authenticationInfo?.newCounter ?? row.counter };
}

