import { Hono } from "hono";
import type { AppEnv } from "../app";
import { createEnrollToken, ENROLL_TOKEN_TTL_MS } from "../../auth/enroll";
import { deleteSession } from "../../auth/session";
import { checkAssertion } from "../../auth/webauthn";
import { bumpMailboxRevStmt } from "../rev";
import { getExecutionCtx, notifyHub } from "../../live/hub";

export const settingsRoutes = new Hono<AppEnv>();

async function jsonObject(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await c.req.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

settingsRoutes.put("/preferences", async (c) => {
  let b: Record<string, unknown> | null = null;
  try {
    const parsed = await c.req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) b = parsed as Record<string, unknown>;
  } catch {
    b = null;
  }
  if (!b || typeof b.threading !== "boolean") return c.json({ error: "bad_request" }, 400);
  await c.env.DB.batch([
    c.env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('threading', ?)").bind(b.threading ? "1" : "0"),
    bumpMailboxRevStmt(c.env.DB),
  ]);
  notifyHub(c.env, getExecutionCtx(c));
  return c.json({ threading: b.threading });
});

settingsRoutes.get("/passkeys", async (c) => {
  const r = await c.env.DB.prepare(
    "SELECT id, name, transports, created_at, last_used_at FROM passkeys ORDER BY created_at",
  ).all<{ id: string; name: string | null; transports: string | null; created_at: number; last_used_at: number | null }>();
  return c.json({
    passkeys: r.results.map((p) => ({ ...p, transports: p.transports ? JSON.parse(p.transports) : [] })),
  });
});

// A one-time setup link for another device, like the CLI's. It lets anyone holding it add a passkey,
// so a stolen session alone must not be able to make one: confirm with a passkey first.
settingsRoutes.post("/passkeys/enroll-link", async (c) => {
  const r = await checkAssertion(c.env, await jsonObject(c));
  // 403, not 401: the web app treats any 401 as "signed out", and this session is still fine.
  if (!r.ok) return c.json({ error: r.error === "bad_challenge" ? r.error : "reauth_required" }, r.error === "bad_challenge" ? 400 : 403);
  const now = Date.now();
  const token = await createEnrollToken(c.env.DB, now);
  return c.json({ token, expiresAt: now + ENROLL_TOKEN_TTL_MS });
});

settingsRoutes.delete("/passkeys/:id", async (c) => {
  const id = c.req.param("id");
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM passkeys").first<{ n: number }>();
  const exists = await c.env.DB.prepare("SELECT 1 AS ok FROM passkeys WHERE id = ?").bind(id).first();
  if (!exists) return c.json({ error: "not_found" }, 404);
  if ((count?.n ?? 0) <= 1) return c.json({ error: "last_passkey" }, 409);
  // A stolen session alone must not be able to lock the owner out: confirm with a passkey first.
  const r = await checkAssertion(c.env, await jsonObject(c));
  // 403, not 401: the web app treats any 401 as "signed out", and this session is still fine.
  if (!r.ok) return c.json({ error: r.error === "bad_challenge" ? r.error : "reauth_required" }, r.error === "bad_challenge" ? 400 : 403);
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM sessions WHERE passkey_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM passkeys WHERE id = ?").bind(id),
  ]);
  return c.json({ ok: true });
});

settingsRoutes.get("/sessions", async (c) => {
  const r = await c.env.DB.prepare(
    // The passkey's name says which device signed in. Null when the passkey has no name or the row has no passkey.
    `SELECT s.id_hash, s.passkey_id, p.name AS passkey_name, s.user_agent, s.created_at, s.expires_at
     FROM sessions s LEFT JOIN passkeys p ON p.id = s.passkey_id
     WHERE s.expires_at > ? ORDER BY s.created_at DESC`,
  )
    .bind(Date.now())
    .all<{ id_hash: string }>();
  const current = c.get("sessionId");
  return c.json({ sessions: r.results.map((s) => ({ ...s, current: s.id_hash === current })) });
});

settingsRoutes.delete("/sessions/:idHash", async (c) => {
  const ok = await deleteSession(c.env.DB, c.req.param("idHash"));
  return ok ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
});
