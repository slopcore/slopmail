// Logos are kept in R2, one object per sender domain; an empty object records "none found".
import type { Env } from "../env";
import { findLogo } from "./lookup";

const FOUND_TTL = 30 * 86_400_000;
const MISSING_TTL = 7 * 86_400_000;

export const logoKey = (domain: string) => `avatars/${domain}`;

/**
 * Looks a domain's logo up unless a recent answer is stored. Only call this while mail is being delivered: a lookup
 * is visible to the sender, so doing it when a message is viewed would tell them it had been read.
 */
export async function cacheLogo(env: Env, domain: string): Promise<void> {
  const key = logoKey(domain);
  const known = await env.MAIL.head(key);
  if (known && Date.now() - known.uploaded.getTime() < (known.size ? FOUND_TTL : MISSING_TTL)) return;
  const logo = await findLogo(domain);
  // A failed refresh keeps the logo we already have (re-stored, so it isn't retried on every message).
  if (!logo && known?.size) {
    const old = await env.MAIL.get(key);
    if (old) await env.MAIL.put(key, await old.arrayBuffer(), { httpMetadata: old.httpMetadata });
    return;
  }
  await env.MAIL.put(key, logo?.body ?? new ArrayBuffer(0), logo ? { httpMetadata: { contentType: logo.type } } : undefined);
}
