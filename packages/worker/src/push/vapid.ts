import type { Env } from "../env";

function b64u(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const enc = new TextEncoder();
// Per-isolate cache: JWK parse + importKey are too costly to repeat per subscription.
const keyCache = new Map<string, Promise<CryptoKey>>();
function signingKey(jwkJson: string): Promise<CryptoKey> {
  let k = keyCache.get(jwkJson);
  if (!k) {
    k = crypto.subtle.importKey("jwk", JSON.parse(jwkJson) as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    k.catch(() => keyCache.delete(jwkJson));
    keyCache.set(jwkJson, k);
  }
  return k;
}
const part = (o: unknown): string => b64u(enc.encode(JSON.stringify(o)));

/** `vapid t=<ES256 JWT>, k=<public key>`; `now` is epoch milliseconds. */
export async function vapidAuthHeader(env: Env, endpoint: string, now: number): Promise<string> {
  const unsigned =
    part({ typ: "JWT", alg: "ES256" }) +
    "." +
    part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: `mailto:postmaster@${env.DOMAIN}` });
  const key = await signingKey(env.VAPID_PRIVATE_KEY);
  // WebCrypto ECDSA emits raw r||s, which is already the JOSE signature format.
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64u(new Uint8Array(sig))}, k=${env.VAPID_PUBLIC_KEY}`;
}
