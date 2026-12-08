// Which senders may get a logo, and which domains we'll look one up for.

/** Mailbox providers: their logo would sit on every person who uses them, so those senders keep an initial. */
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

/**
 * The domain whose logo may be shown for a message, or null. A logo reads as "this is really them", so it needs
 * a DMARC pass and never appears on spam.
 */
export function logoDomain(
  m: { direction: string; fromAddr: string; spam: boolean; auth: { dmarc?: string } | null },
  ownDomain: string,
): string | null {
  if (m.direction !== "in" || m.spam || m.auth?.dmarc !== "pass") return null;
  const domain = m.fromAddr.slice(m.fromAddr.lastIndexOf("@") + 1).toLowerCase();
  if (!isDomain(domain) || domain === ownDomain.toLowerCase() || PERSONAL.has(domain)) return null;
  return domain;
}
