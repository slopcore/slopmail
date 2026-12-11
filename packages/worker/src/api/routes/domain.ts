import { Hono } from "hono";
import type { AppEnv } from "../app";
import { checkAssertion } from "../../auth/webauthn";
import { domainReport, type DomainDeps } from "../../domain/checks";
import { applyFixes } from "../../domain/fix";

export const domainRoutes = new Hono<AppEnv>();

// Resolved per call so tests can stub the global fetch.
const deps = (): DomainDeps => ({ fetch: (input, init) => fetch(input, init), now: Date.now() });

// Looked up fresh each time (over DNS-over-HTTPS): the point is to see a DNS change take effect.
domainRoutes.get("/", async (c) => c.json(await domainReport(c.env, deps())));

// Writes the records the named checks suggest. Changing DNS can take over the domain's mail, so a stolen session
// alone must not be able to do it: confirm with a passkey first. The body names checks only, never records.
domainRoutes.post("/fix", async (c) => {
  let b: Record<string, unknown> | null = null;
  try {
    const parsed = await c.req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) b = parsed as Record<string, unknown>;
  } catch {
    b = null;
  }
  const checks = Array.isArray(b?.checks) ? b.checks.filter((x): x is string => typeof x === "string").slice(0, 20) : [];
  if (!checks.length) return c.json({ error: "bad_request" }, 400);
  if (!c.env.CF_DNS_TOKEN || !c.env.CF_ZONE_ID) return c.json({ error: "not_configured" }, 409);
  const r = await checkAssertion(c.env, b);
  // 403, not 401: the web app treats any 401 as "signed out", and this session is still fine.
  if (!r.ok) return c.json({ error: r.error === "bad_challenge" ? r.error : "reauth_required" }, r.error === "bad_challenge" ? 400 : 403);
  return c.json(await applyFixes(c.env, deps(), checks));
});
