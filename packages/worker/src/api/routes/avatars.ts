import { Hono } from "hono";
import type { AppEnv } from "../app";
import { isDomain } from "../../avatars/domain";
import { logoKey } from "../../avatars/store";

// These bytes come from strangers and an SVG can carry script, so opening one directly must be inert.
// public/_headers only covers static assets, not Worker responses.
const SAFE = {
  "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
  "X-Content-Type-Options": "nosniff",
};

export const avatarRoutes = new Hono<AppEnv>();

/** One sender domain's stored logo. It never fetches: see avatars/store.ts. */
avatarRoutes.get("/:domain", async (c) => {
  const domain = c.req.param("domain").toLowerCase();
  if (!isDomain(domain)) return c.json({ error: "bad_domain" }, 400);
  const stored = await c.env.MAIL.get(logoKey(domain));
  const type = stored?.httpMetadata?.contentType;
  if (!stored || !type) {
    // No object yet: the lookup for a message that has just arrived may still be running, so don't cache that.
    const cache = stored ? "private, max-age=86400" : "no-store";
    return new Response(null, { status: 404, headers: { ...SAFE, "Cache-Control": cache } });
  }
  return new Response(stored.body, { headers: { ...SAFE, "Content-Type": type, "Cache-Control": "private, max-age=86400" } });
});
