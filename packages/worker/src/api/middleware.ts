import { getCookie } from "hono/cookie";
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./app";
import {
  LEGACY_SESSION_COOKIE,
  SESSION_COOKIE,
  clearLegacyCookieHeader,
  readSession,
  sessionCookieHeader,
} from "../auth/session";

export const requireCsrf: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = c.req.method;
  if (m !== "GET" && m !== "HEAD" && c.req.header("X-Slopmail") !== "1") {
    return c.json({ error: "csrf" }, 403);
  }
  await next();
};

/** The complete public allow-list. Anything else under /api/* needs a session. */
export function isPublic(method: string, path: string): boolean {
  if (method === "GET" && path === "/api/health") return true;
  if (method === "POST" && /^\/api\/auth\/(enroll\/options|enroll\/verify|login\/options|login\/verify)$/.test(path)) return true;
  if (method === "GET" && /^\/api\/uploads\/[^/]+\/[^/]+\/[^/]+$/.test(path)) return true;
  return false;
}

export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (isPublic(c.req.method, c.req.path)) return next();
  const current = getCookie(c, SESSION_COOKIE);
  const legacy = current ? undefined : getCookie(c, LEGACY_SESSION_COOKIE);
  const cookie = current ?? legacy;
  const s = cookie ? await readSession(c.env.DB, cookie, Date.now()) : null;
  if (!s || !cookie) return c.json({ error: "unauthorized" }, 401);
  c.set("sessionId", s.idHash);
  await next();
  if (c.res.status === 101) return;
  // A session under the old cookie name moves to the new one.
  if (s.refreshed || legacy) c.header("Set-Cookie", sessionCookieHeader(cookie), { append: true });
  if (legacy) c.header("Set-Cookie", clearLegacyCookieHeader(), { append: true });
};
