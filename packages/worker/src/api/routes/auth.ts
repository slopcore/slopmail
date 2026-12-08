import { Hono } from "hono";
import type { AppEnv } from "../app";
import { consumeEnrollToken, isEnrollTokenValid } from "../../auth/enroll";
import { clearCookieHeader, clearLegacyCookieHeader, createSession, deleteSession, sessionCookieHeader } from "../../auth/session";
import { checkAssertion, enrollOptions, loginOptions, takeChallenge, verifyEnrollment } from "../../auth/webauthn";

export const authRoutes = new Hono<AppEnv>();

async function body(c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown> | null> {
  try {
    const b = await c.req.json();
    return b && typeof b === "object" ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

authRoutes.post("/enroll/options", async (c) => {
  const b = await body(c);
  const token = str(b?.token);
  if (!token || !(await isEnrollTokenValid(c.env.DB, token, Date.now()))) return c.json({ error: "forbidden" }, 403);
  return c.json(await enrollOptions(c.env));
});

authRoutes.post("/enroll/verify", async (c) => {
  const b = await body(c);
  const token = str(b?.token);
  const challengeId = str(b?.challengeId);
  if (!b || !token || !challengeId || typeof b.response !== "object" || !b.response) return c.json({ error: "bad_request" }, 400);
  const challenge = await takeChallenge(c.env.DB, challengeId);
  if (!challenge) return c.json({ error: "bad_challenge" }, 400);
  const pk = await verifyEnrollment(c.env, challenge, b.response as never);
  if (!pk) return c.json({ error: "unauthorized" }, 401);
  // Only a verified registration may burn the token.
  if (!(await consumeEnrollToken(c.env.DB, token, Date.now()))) return c.json({ error: "forbidden" }, 403);
  const name = str(b.name)?.slice(0, 100) ?? "Passkey";
  await c.env.DB.prepare(
    "INSERT INTO passkeys (id, public_key, counter, transports, name, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(pk.id, pk.publicKey, pk.counter, pk.transports ? JSON.stringify(pk.transports) : null, name, Date.now(), Date.now())
    .run();
  const { cookie } = await createSession(c.env.DB, pk.id, c.req.header("User-Agent") ?? null);
  c.header("Set-Cookie", sessionCookieHeader(cookie));
  return c.json({ ok: true });
});

authRoutes.post("/login/options", async (c) => c.json(await loginOptions(c.env)));

authRoutes.post("/login/verify", async (c) => {
  const r = await checkAssertion(c.env, await body(c));
  if (!r.ok) return c.json({ error: r.error }, r.status);
  const { cookie } = await createSession(c.env.DB, r.passkeyId, c.req.header("User-Agent") ?? null);
  c.header("Set-Cookie", sessionCookieHeader(cookie));
  c.header("Set-Cookie", clearLegacyCookieHeader(), { append: true });
  return c.json({ ok: true });
});

// Not public: the global session middleware has already authenticated this request.
authRoutes.post("/logout", async (c) => {
  const id = c.get("sessionId");
  if (id) await deleteSession(c.env.DB, id);
  c.header("Set-Cookie", clearCookieHeader(), { append: true });
  c.header("Set-Cookie", clearLegacyCookieHeader(), { append: true });
  c.header("Clear-Site-Data", '"cache"');
  return c.json({ ok: true });
});
