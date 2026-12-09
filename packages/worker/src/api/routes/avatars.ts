import { Hono } from "hono";
import type { AppEnv } from "../app";
import { isDomain } from "../../avatars/domain";
import { logoKey, personKey } from "../../avatars/store";

// These bytes come from strangers and an SVG can carry script, so opening one directly must be inert.
// public/_headers only covers static assets, not Worker responses.
const SAFE = {
  "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
  "X-Content-Type-Options": "nosniff",
};
const CACHED = "private, max-age=86400";

export const avatarRoutes = new Hono<AppEnv>();

/**
 * A sender's stored picture: their domain's logo if it has one, else their Gravatar. `:hash` is the address's SHA-256
 * (avatars/domain.ts). It never fetches: see avatars/store.ts.
 */
avatarRoutes.get("/:hash", async (c) => {
  const hash = c.req.param("hash").toLowerCase();
  const domain = c.req.query("domain")?.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash) || (domain !== undefined && !isDomain(domain))) return c.json({ error: "bad_request" }, 400);
  for (const key of domain ? [logoKey(domain), personKey(hash)] : [personKey(hash)]) {
    const stored = await c.env.MAIL.get(key);
    const type = stored?.httpMetadata?.contentType;
    if (stored && type) return new Response(stored.body, { headers: { ...SAFE, "Content-Type": type, "Cache-Control": CACHED } });
    // No object yet: the lookup for a message that has just arrived may still be running, so don't cache that.
    if (!stored) return new Response(null, { status: 404, headers: { ...SAFE, "Cache-Control": "no-store" } });
    await stored.body.cancel();
  }
  return new Response(null, { status: 404, headers: { ...SAFE, "Cache-Control": CACHED } });
});
