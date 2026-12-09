// Pictures are kept in R2: one object per sender domain (its logo) and one per address (its Gravatar).
// An empty object records "none found".
import type { Env } from "../env";
import { findGravatar, findLogo, type Logo } from "./lookup";

const FOUND_TTL = 30 * 86_400_000;
const MISSING_TTL = 7 * 86_400_000;

export const logoKey = (domain: string) => `avatars/${domain}`;
/** Domains always contain a dot, so this can't clash with a logo key. */
export const personKey = (hash: string) => `avatars/people/${hash}`;

/**
 * Looks a picture up unless a recent answer is stored, and says whether one is stored now. Only call this while mail
 * is being delivered: a lookup is visible outside, so doing it when a message is viewed would tell them it was read.
 */
async function cache(env: Env, key: string, find: () => Promise<Logo | null>): Promise<boolean> {
  const known = await env.MAIL.head(key);
  if (known && Date.now() - known.uploaded.getTime() < (known.size ? FOUND_TTL : MISSING_TTL)) return known.size > 0;
  const found = await find();
  // A failed refresh keeps the picture we already have (re-stored, so it isn't retried on every message).
  if (!found && known?.size) {
    const old = await env.MAIL.get(key);
    if (old) await env.MAIL.put(key, await old.arrayBuffer(), { httpMetadata: old.httpMetadata });
    return true;
  }
  await env.MAIL.put(key, found?.body ?? new ArrayBuffer(0), found ? { httpMetadata: { contentType: found.type } } : undefined);
  return !!found;
}

export const cacheLogo = (env: Env, domain: string) => cache(env, logoKey(domain), () => findLogo(domain));
export const cacheGravatar = (env: Env, hash: string) => cache(env, personKey(hash), () => findGravatar(hash));
