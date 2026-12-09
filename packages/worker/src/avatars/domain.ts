// Which senders may get a picture, and which domains we'll look a logo up for.

/** Mailbox providers: their logo would sit on every person who uses them, so those senders can only get a Gravatar. */
const PERSONAL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.co.uk", "live.com", "msn.com",
  "yahoo.com", "yahoo.co.uk", "aol.com", "icloud.com", "me.com", "mac.com", "proton.me", "protonmail.com",
  "fastmail.com", "hey.com", "gmx.com", "gmx.de", "mail.com", "zoho.com", "btinternet.com", "yandex.com",
]);

/** A public hostname: no IPs, ports or paths. */
export function isDomain(d: string): boolean {
  return d.length <= 253 && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(d);
}

/** The domain, then its registrable parent (mail.example.com → example.com). Approximate: no public suffix list. */
export function lookupDomains(domain: string): string[] {
  const parts = domain.split(".");
  const keep = parts.length > 2 && parts.at(-1)!.length === 2 && /^(co|com|org|net|ac|gov|edu)$/.test(parts.at(-2)!) ? 3 : 2;
  const parent = parts.slice(-keep).join(".");
  return parent === domain || parts.length <= keep ? [domain] : [domain, parent];
}

/** Who an avatar may be shown for: the sender's address, and their domain unless it is a mailbox provider. */
export interface Face {
  address: string;
  /** Set when the domain's own logo may stand for the sender. */
  domain: string | null;
}

/**
 * Whose picture may be shown for a message, or null. A picture reads as "this is really them", so it needs a DMARC
 * pass and never appears on spam.
 */
export function senderFace(
  m: { direction: string; fromAddr: string; spam: boolean; auth: { dmarc?: string } | null },
  ownDomain: string,
): Face | null {
  if (m.direction !== "in" || m.spam || m.auth?.dmarc !== "pass") return null;
  const address = m.fromAddr.trim().toLowerCase();
  const domain = address.slice(address.lastIndexOf("@") + 1);
  if (!isDomain(domain) || domain === ownDomain.toLowerCase()) return null;
  return { address, domain: PERSONAL.has(domain) ? null : domain };
}

/** SHA-256 of the address, as hex: how Gravatar names a person, and how we store their picture. */
export async function addressHash(address: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address.trim().toLowerCase()));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The URL the web app loads a sender's picture from, or null for none. */
export async function avatarUrl(face: Face | null): Promise<string | null> {
  if (!face) return null;
  const path = `/api/avatars/${await addressHash(face.address)}`;
  return face.domain ? `${path}?domain=${face.domain}` : path;
}
