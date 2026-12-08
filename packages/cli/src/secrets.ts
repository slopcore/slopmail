import { createHash, randomBytes, webcrypto } from "node:crypto";

const ENROLL_TOKEN_TTL_MS = 3_600_000;

export function newSessionSecret(): string {
  return randomBytes(32).toString("base64url");
}

export async function newVapidKeys(): Promise<{ publicKey: string; privateJwk: string }> {
  const subtle = globalThis.crypto?.subtle ?? webcrypto.subtle;
  const pair = await subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const rawPublicKey = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  const publicKey = Buffer.from(rawPublicKey).toString("base64url");
  const privateJwk = JSON.stringify(await subtle.exportKey("jwk", pair.privateKey));
  return { publicKey, privateJwk };
}

export function newEnrollToken(now: number): { token: string; hash: string; expiresAt: number } {
  const token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(token).digest("hex");
  return {
    token,
    hash,
    expiresAt: now + ENROLL_TOKEN_TTL_MS,
  };
}
