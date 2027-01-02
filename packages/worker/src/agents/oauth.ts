import { Hono } from "hono";
import type { AppEnv } from "../api/app";
import type { Env } from "../env";
import { getExecutionCtx, notifyHub } from "../live/hub";
import { b64url } from "../util/crypto";
import { type Client, readClient, redirectAllowed, redirectHost, registerClient, validRedirectUri } from "./client";
import { ACCESS_TTL_MS, SCOPES, type Scope, type TokenPair, createAgent, parseScopes, refreshTokens, takeCode } from "./store";

/** The sign-in side of the agent connector: OAuth 2.1 with PKCE, as MCP clients expect it. Approval is in the web app. */
export const oauthRoutes = new Hono<AppEnv>();

export const mcpUrl = (origin: string) => `${origin}/mcp`;
export const resourceMetadataUrl = (origin: string) => `${origin}/.well-known/oauth-protected-resource/mcp`;

const originOf = (c: { req: { url: string } }) => new URL(c.req.url).origin;

const protectedResource = (origin: string) => ({
  resource: mcpUrl(origin),
  authorization_servers: [origin],
  scopes_supported: SCOPES,
  bearer_methods_supported: ["header"],
  resource_name: "slopmail",
});

oauthRoutes.get("/.well-known/oauth-protected-resource", (c) => c.json(protectedResource(originOf(c))));
oauthRoutes.get("/.well-known/oauth-protected-resource/mcp", (c) => c.json(protectedResource(originOf(c))));
oauthRoutes.get("/.well-known/oauth-authorization-server", (c) => {
  const origin = originOf(c);
  return c.json({
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    scopes_supported: SCOPES,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  });
});

const MAX_BODY = 16 * 1024;
const tooLarge = (c: { req: { header: (n: string) => string | undefined } }) => Number(c.req.header("Content-Length") ?? 0) > MAX_BODY;

oauthRoutes.post("/oauth/register", async (c) => {
  let b: unknown = null;
  try {
    if (!tooLarge(c)) b = await c.req.json();
  } catch {
    // not JSON
  }
  const client = b && typeof b === "object" && !Array.isArray(b) ? await registerClient(c.env, b as Record<string, unknown>) : null;
  if (!client) return c.json({ error: "invalid_redirect_uri", error_description: "redirect_uris must be https, loopback or app URLs" }, 400);
  return c.json(
    {
      client_id: client.id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
    { "Cache-Control": "no-store" },
  );
});

async function pkceMatches(verifier: string, challenge: string): Promise<boolean> {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))) === challenge;
}

/** Clients name the resource with or without a trailing slash; some name just the site. */
function isOurResource(resource: string, origin: string): boolean {
  const r = resource.replace(/\/$/, "");
  return r === mcpUrl(origin) || r === origin;
}

oauthRoutes.post("/oauth/token", async (c) => {
  c.header("Cache-Control", "no-store");
  const fail = (error: string, description: string) => c.json({ error, error_description: description }, 400);
  if (tooLarge(c)) return fail("invalid_request", "request too large");
  const f = new URLSearchParams(await c.req.text());
  const resource = f.get("resource");
  if (resource && !isOurResource(resource, originOf(c))) return fail("invalid_target", "unknown resource");
  const now = Date.now();
  let pair: TokenPair | null = null;
  if (f.get("grant_type") === "authorization_code") {
    const g = await takeCode(c.env.DB, f.get("code") ?? "", now);
    const ok =
      g !== null &&
      f.get("client_id") === g.clientId &&
      f.get("redirect_uri") === g.redirectUri &&
      (await pkceMatches(f.get("code_verifier") ?? "", g.challenge));
    if (!ok) return fail("invalid_grant", "the code is invalid, expired or already used");
    pair = await createAgent(c.env.DB, g, redirectHost(g.redirectUri), now);
    notifyHub(c.env, getExecutionCtx(c));
  } else if (f.get("grant_type") === "refresh_token") {
    pair = await refreshTokens(c.env.DB, f.get("refresh_token") ?? "", f.get("client_id"), now);
    if (!pair) return fail("invalid_grant", "the refresh token is invalid, expired or revoked");
  } else {
    return fail("unsupported_grant_type", "use authorization_code or refresh_token");
  }
  return c.json({
    access_token: pair.access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: pair.refresh,
    scope: pair.scopes,
  });
});

export interface AuthRequest {
  client: Client;
  redirectUri: string;
  challenge: string;
  /** What the client asked for; the owner can grant less. */
  scopes: Scope[];
  state: string | null;
}

/** Checks the query an agent sent the owner to /authorize with. A string is what is wrong with it, for the owner. */
export async function readAuthRequest(env: Env, origin: string, q: URLSearchParams): Promise<AuthRequest | string> {
  const client = await readClient(env, q.get("client_id") ?? "");
  if (!client) return "This agent couldn't be identified. Try connecting again from the agent.";
  const redirectUri = q.get("redirect_uri") ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : "");
  if (!validRedirectUri(redirectUri) || !redirectAllowed(client.redirectUris, redirectUri)) {
    return "This agent asked to send you back to an address it isn't registered for.";
  }
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return "This agent's request isn't one slopmail supports.";
  }
  const resource = q.get("resource");
  if (resource && !isOurResource(resource, origin)) return "This request is for a different server.";
  const asked = parseScopes(q.get("scope") ?? "");
  return { client, redirectUri, challenge, scopes: asked.length > 0 ? asked : [...SCOPES], state: q.get("state") };
}

/** Where to send the owner once they answered. `iss` says which server answered (RFC 9207). */
export function answerUrl(r: AuthRequest, origin: string, answer: Record<string, string>): string {
  const u = new URL(r.redirectUri);
  for (const [k, v] of Object.entries(answer)) u.searchParams.set(k, v);
  if (r.state !== null) u.searchParams.set("state", r.state);
  u.searchParams.set("iss", origin);
  return u.href;
}
