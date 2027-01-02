import { Hono } from "hono";
import type { AppEnv } from "../app";
import { redirectHost } from "../../agents/client";
import { answerUrl, mcpUrl, readAuthRequest } from "../../agents/oauth";
import { createCode, parseScopes, removeAgent } from "../../agents/store";
import { checkAssertion } from "../../auth/webauthn";

/** The owner's side of the agent connector: approve an agent, see which are connected, disconnect one. */
export const agentRoutes = new Hono<AppEnv>();

const originOf = (c: { req: { url: string } }) => new URL(c.req.url).origin;

agentRoutes.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, host, scopes, created_at, last_used_at FROM agents ORDER BY created_at DESC, id DESC",
  ).all<{ id: string; name: string; host: string; scopes: string; created_at: number; last_used_at: number | null }>();
  return c.json({
    url: mcpUrl(originOf(c)),
    agents: results.map((a) => ({
      id: a.id,
      name: a.name,
      host: a.host,
      scopes: parseScopes(a.scopes),
      createdAt: a.created_at,
      lastUsedAt: a.last_used_at,
    })),
  });
});

/** What the approval screen shows, for the query string the agent sent the owner with. */
agentRoutes.get("/request", async (c) => {
  const origin = originOf(c);
  const r = await readAuthRequest(c.env, origin, new URL(c.req.url).searchParams);
  if (typeof r === "string") return c.json({ error: "bad_agent_request", message: r }, 400);
  return c.json({
    name: r.client.name,
    verifiedHost: r.client.verifiedHost,
    host: redirectHost(r.redirectUri),
    scopes: r.scopes,
    sendingEnabled: Boolean(c.env.RESEND_API_KEY),
    declineUrl: answerUrl(r, origin, { error: "access_denied" }),
  });
});

agentRoutes.post("/approve", async (c) => {
  let b: Record<string, unknown> | null = null;
  try {
    const j: unknown = await c.req.json();
    if (j && typeof j === "object" && !Array.isArray(j)) b = j as Record<string, unknown>;
  } catch {
    b = null;
  }
  if (!b || typeof b.query !== "string" || !Array.isArray(b.scopes)) return c.json({ error: "bad_request" }, 400);
  const origin = originOf(c);
  const r = await readAuthRequest(c.env, origin, new URLSearchParams(b.query));
  if (typeof r === "string") return c.json({ error: "bad_agent_request", message: r }, 400);
  const picked = new Set(b.scopes);
  const scopes = r.scopes.filter((s) => picked.has(s));
  if (scopes.length === 0) return c.json({ error: "bad_request" }, 400);
  // An agent's access outlives this session, so a stolen session alone must not be able to grant it.
  const a = await checkAssertion(c.env, b);
  // 403, not 401: the web app treats any 401 as "signed out", and this session is still fine.
  if (!a.ok) return c.json({ error: a.error === "bad_challenge" ? a.error : "reauth_required" }, a.error === "bad_challenge" ? 400 : 403);
  const code = await createCode(
    c.env.DB,
    { name: r.client.name, clientId: r.client.id, redirectUri: r.redirectUri, challenge: r.challenge, scopes },
    Date.now(),
  );
  return c.json({ redirect: answerUrl(r, origin, { code }) });
});

agentRoutes.delete("/:id", async (c) =>
  (await removeAgent(c.env.DB, c.req.param("id"))) ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404),
);
