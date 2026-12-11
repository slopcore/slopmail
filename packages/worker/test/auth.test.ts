import { env, exports } from "cloudflare:workers";
import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { consumeEnrollToken, createEnrollToken } from "../src/auth/enroll";
import { createSession, readSession, sessionCookieHeader } from "../src/auth/session";
import { hmacSign, hmacVerify, randomToken, sha256Hex } from "../src/util/crypto";
import { api, loginAs } from "./helpers";

vi.mock("@simplewebauthn/server", async (orig) => ({
  ...(await orig<typeof import("@simplewebauthn/server")>()),
  verifyRegistrationResponse: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
}));

vi.resetModules();

const post = (path: string, body: unknown, cookie?: string) =>
  api(path, { method: "POST", body: JSON.stringify(body), cookie });

beforeEach(async () => {
  for (const t of ["sessions", "passkeys", "enroll_tokens", "challenges", "meta"]) {
    await env.DB.exec(`DELETE FROM ${t}`);
  }
  vi.mocked(verifyRegistrationResponse).mockReset();
  vi.mocked(verifyAuthenticationResponse).mockReset();
});

const okReg = {
  verified: true,
  registrationInfo: { credential: { id: "cred-1", publicKey: new Uint8Array([9, 8, 7]), counter: 0, transports: ["internal"] } },
} as never;

async function enrollOnce(): Promise<Response> {
  const token = await createEnrollToken(env.DB, Date.now());
  const opts = (await (await post("/api/auth/enroll/options", { token })).json()) as { challengeId: string };
  vi.mocked(verifyRegistrationResponse).mockResolvedValue(okReg);
  return post("/api/auth/enroll/verify", { token, challengeId: opts.challengeId, response: { id: "cred-1" }, name: "Laptop" });
}

describe("crypto", () => {
  it("hmac round-trips and rejects tampering", async () => {
    const sig = await hmacSign("s", "data");
    expect(await hmacVerify("s", "data", sig)).toBe(true);
    expect(await hmacVerify("s", "data2", sig)).toBe(false);
    expect(await hmacVerify("s", "data", "!!!")).toBe(false);
    expect(randomToken().length).toBeGreaterThanOrEqual(43);
  });
});

describe("sessions and CSRF", () => {
  it("GET /api/me without cookie is 401", async () => {
    const r = await api("/api/me");
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: "unauthorized" });
  });

  it("GET /api/me with a session is 200", async () => {
    const r = await api("/api/me", { cookie: await loginAs() });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ domain: "example.test", sendingEnabled: false });
  });

  it("non-GET without X-Slopmail is 403 csrf, even unauthenticated", async () => {
    const cookie = await loginAs();
    const r = await exports.default.fetch("https://localhost/api/auth/logout", { method: "POST", headers: { Cookie: cookie } });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "csrf" });
    const r2 = await exports.default.fetch("https://localhost/api/auth/login/options", { method: "POST" });
    expect(r2.status).toBe(403);
  });

  it("only the allow-list is public", async () => {
    expect((await api("/api/health")).status).toBe(200);
    for (const [m, p] of [
      ["GET", "/api/nope"],
      ["GET", "/api/auth/login/options"],
      ["POST", "/api/auth/logout"],
      ["POST", "/api/auth/other"],
      ["GET", "/api/settings/passkeys"],
      ["GET", "/api/uploads/a/b"],
      ["POST", "/api/uploads/a/b/c"],
      ["GET", "/api/uploads/a/b/c/d"],
    ] as const) {
      expect((await api(p, { method: m })).status, `${m} ${p}`).toBe(401);
    }
    // upload shape passes the session middleware; the route itself rejects the bad signature
    expect((await api("/api/uploads/a/b/c")).status).toBe(403);
  });

  it("createSession cookie attrs; hash stored, not raw value", async () => {
    const { cookie } = await createSession(env.DB, "pk", "ua");
    const row = await env.DB.prepare("SELECT id_hash FROM sessions").first<{ id_hash: string }>();
    expect(row!.id_hash).not.toBe(cookie);
    expect(row!.id_hash).toBe(await sha256Hex(cookie));
    const h = sessionCookieHeader(cookie);
    for (const a of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=2592000"]) expect(h).toContain(a);
    expect((await post("/api/auth/login/verify", {})).status).toBe(400);
  });

  it("readSession slides expiry and rejects expired", async () => {
    const now = Date.now();
    const day = 24 * 3600 * 1000;
    const v = randomToken();
    await env.DB.prepare("INSERT INTO sessions (id_hash, created_at, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256Hex(v), now, now + 10 * day)
      .run();
    expect((await readSession(env.DB, v, now))?.refreshed).toBe(true);
    const row = await env.DB.prepare("SELECT expires_at FROM sessions WHERE id_hash=?").bind(await sha256Hex(v)).first<{ expires_at: number }>();
    expect(row!.expires_at).toBe(now + 30 * day);
    expect((await readSession(env.DB, v, now))?.refreshed).toBe(false);
    expect(await readSession(env.DB, v, now + 31 * day)).toBeNull();
    expect(await readSession(env.DB, "garbage", now)).toBeNull();
  });

  it("readSession never slides past the hard limit", async () => {
    const day = 24 * 3600 * 1000;
    const created = Date.now() - 80 * day;
    const now = Date.now();
    const v = randomToken();
    await env.DB.prepare("INSERT INTO sessions (id_hash, created_at, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256Hex(v), created, now + day)
      .run();
    expect((await readSession(env.DB, v, now))?.refreshed).toBe(true);
    const row = await env.DB.prepare("SELECT expires_at FROM sessions WHERE id_hash=?").bind(await sha256Hex(v)).first<{ expires_at: number }>();
    expect(row!.expires_at).toBe(created + 90 * day);
    expect(await readSession(env.DB, v, created + 90 * day)).toBeNull();
  });

  it("a session under the old cookie name still works and moves to the new name", async () => {
    const cookie = await loginAs();
    const value = cookie.split("=")[1]!;
    const r = await api("/api/me", { cookie: `sm_session=${value}` });
    expect(r.status).toBe(200);
    const set = r.headers.getSetCookie();
    expect(set.some((h) => h.startsWith(`__Host-sm_session=${value};`))).toBe(true);
    expect(set.some((h) => h.startsWith("sm_session=;") && h.includes("Max-Age=0"))).toBe(true);
  });

  it("refreshed session re-issues Set-Cookie", async () => {
    const cookie = await loginAs();
    const hash = await sha256Hex(cookie.split("=")[1]!);
    await env.DB.prepare("UPDATE sessions SET expires_at=? WHERE id_hash=?").bind(Date.now() + 1000 * 3600, hash).run();
    const r = await api("/api/me", { cookie });
    expect(r.headers.get("Set-Cookie")).toContain("Max-Age=2592000");
  });
});

describe("enroll tokens", () => {
  it("is single use, expires, rejects garbage", async () => {
    const now = Date.now();
    const t = await createEnrollToken(env.DB, now);
    expect(await consumeEnrollToken(env.DB, t, now)).toBe(true);
    expect(await consumeEnrollToken(env.DB, t, now)).toBe(false);
    const old = await createEnrollToken(env.DB, now - 61 * 60 * 1000);
    expect(await consumeEnrollToken(env.DB, old, now)).toBe(false);
    expect(await consumeEnrollToken(env.DB, "nope", now)).toBe(false);
  });

  it("enroll/options: bad token 403, good token 200 with rp.id", async () => {
    expect((await post("/api/auth/enroll/options", { token: "bad" })).status).toBe(403);
    const token = await createEnrollToken(env.DB, Date.now());
    const r = await post("/api/auth/enroll/options", { token });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { rp: { id: string }; challengeId: string; authenticatorSelection: { residentKey: string } };
    expect(j.rp.id).toBe("localhost");
    expect(j.challengeId).toBeTruthy();
    expect(j.authenticatorSelection.residentKey).toBe("required");
  });
});

describe("webauthn (verify mocked)", () => {
  it("enroll verify stores passkey and returns a working cookie", async () => {
    const r = await enrollOnce();
    expect(r.status).toBe(200);
    const sc = r.headers.get("Set-Cookie")!;
    expect(sc).toMatch(/^__Host-sm_session=.+HttpOnly/);
    const me = await api("/api/me", { cookie: sc.split(";")[0]! });
    expect(me.status).toBe(200);
    const pk = await env.DB.prepare("SELECT name, transports FROM passkeys WHERE id='cred-1'").first<{ name: string; transports: string }>();
    expect(pk).toEqual({ name: "Laptop", transports: '["internal"]' });
  });

  it("reused challengeId is 400", async () => {
    const token = await createEnrollToken(env.DB, Date.now());
    const o = (await (await post("/api/auth/enroll/options", { token })).json()) as { challengeId: string };
    vi.mocked(verifyRegistrationResponse).mockResolvedValue(okReg);
    const body = { token, challengeId: o.challengeId, response: { id: "cred-1" } };
    expect((await post("/api/auth/enroll/verify", body)).status).toBe(200);
    expect((await post("/api/auth/enroll/verify", body)).status).toBe(400);
  });

  it("failed verification is 401, no session, token not burned", async () => {
    const token = await createEnrollToken(env.DB, Date.now());
    const o = (await (await post("/api/auth/enroll/options", { token })).json()) as { challengeId: string };
    vi.mocked(verifyRegistrationResponse).mockResolvedValue({ verified: false } as never);
    const r = await post("/api/auth/enroll/verify", { token, challengeId: o.challengeId, response: { id: "x" } });
    expect(r.status).toBe(401);
    expect(r.headers.get("Set-Cookie")).toBeNull();
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM sessions").first<{ n: number }>())!.n).toBe(0);
    expect(await consumeEnrollToken(env.DB, token, Date.now())).toBe(true);
  });

  it("login flow updates counter and sets cookie; failure is 401", async () => {
    await enrollOnce();
    await env.DB.exec("DELETE FROM sessions");
    const o = (await (await post("/api/auth/login/options", {})).json()) as { challengeId: string; allowCredentials?: unknown };
    expect(o.allowCredentials ?? []).toEqual([]);
    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 5 } } as never);
    const r = await post("/api/auth/login/verify", { challengeId: o.challengeId, response: { id: "cred-1" } });
    expect(r.status).toBe(200);
    expect((await env.DB.prepare("SELECT counter FROM passkeys WHERE id='cred-1'").first<{ counter: number }>())!.counter).toBe(5);
    const me = await api("/api/me", { cookie: r.headers.get("Set-Cookie")!.split(";")[0]! });
    expect(me.status).toBe(200);

    const o2 = (await (await post("/api/auth/login/options", {})).json()) as { challengeId: string };
    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({ verified: false } as never);
    const bad = await post("/api/auth/login/verify", { challengeId: o2.challengeId, response: { id: "cred-1" } });
    expect(bad.status).toBe(401);
    const unknown = await post("/api/auth/login/verify", { challengeId: "zzz", response: { id: "cred-1" } });
    expect(unknown.status).toBe(400);
  });

  it("login options store nothing; a login challenge can't be forged, reused or kept past expiry", async () => {
    await enrollOnce();
    const o = (await (await post("/api/auth/login/options", {})).json()) as { challengeId: string };
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM challenges").first<{ n: number }>())!.n).toBe(0);
    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 1 } } as never);
    const [challenge, exp] = o.challengeId.split(".");
    const forged = `${challenge}.${Number(exp) + 1000}.${o.challengeId.split(".")[2]}`;
    expect((await post("/api/auth/login/verify", { challengeId: forged, response: { id: "cred-1" } })).status).toBe(400);
    expect((await post("/api/auth/login/verify", { challengeId: o.challengeId, response: { id: "cred-1" } })).status).toBe(200);
    expect((await post("/api/auth/login/verify", { challengeId: o.challengeId, response: { id: "cred-1" } })).status).toBe(400);
    const { readLoginChallenge } = await import("../src/auth/webauthn");
    expect(await readLoginChallenge(env, o.challengeId, Number(exp) + 1)).toBeNull();
  });

  it("expired challenge is rejected", async () => {
    await env.DB.prepare("INSERT INTO challenges (id, challenge, expires_at) VALUES ('old','c',?)").bind(Date.now() - 1).run();
    const r = await post("/api/auth/login/verify", { challengeId: "old", response: { id: "x" } });
    expect(r.status).toBe(400);
  });
});

describe("settings", () => {
  it("refuses to delete the last passkey", async () => {
    const cookie = await loginAs();
    const pk = await env.DB.prepare("SELECT id FROM passkeys").first<{ id: string }>();
    const r = await api(`/api/settings/passkeys/${pk!.id}`, { method: "DELETE", cookie });
    expect(r.status).toBe(409);
  });

  it("deletes a non-last passkey only after a fresh passkey check", async () => {
    const cookie = await loginAs();
    await loginAs();
    const own = await env.DB.prepare("SELECT passkey_id FROM sessions WHERE id_hash = ?").bind(await sha256Hex(cookie.split("=")[1]!)).first<{ passkey_id: string }>();
    const pk = await env.DB.prepare("SELECT id FROM passkeys WHERE id != ?").bind(own!.passkey_id).first<{ id: string }>();
    const del = (body?: unknown) =>
      api(`/api/settings/passkeys/${pk!.id}`, { method: "DELETE", cookie, body: body === undefined ? undefined : JSON.stringify(body) });
    expect((await del()).status).toBe(403);
    const proof = async () => ({
      challengeId: ((await (await post("/api/auth/login/options", {})).json()) as { challengeId: string }).challengeId,
      response: { id: own!.passkey_id },
    });
    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({ verified: false } as never);
    expect((await del(await proof())).status).toBe(403);
    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 0 } } as never);
    expect((await del(await proof())).status).toBe(200);
    const list = (await (await api("/api/settings/passkeys", { cookie })).json()) as { passkeys: unknown[] };
    expect(list.passkeys.length).toBe(1);
  });

  it("makes a one-time setup link only after a fresh passkey check", async () => {
    const cookie = await loginAs();
    const own = await env.DB.prepare("SELECT id FROM passkeys").first<{ id: string }>();
    const link = (body?: unknown) =>
      api("/api/settings/passkeys/enroll-link", { method: "POST", cookie, body: body === undefined ? undefined : JSON.stringify(body) });
    const proof = async () => ({
      challengeId: ((await (await post("/api/auth/login/options", {})).json()) as { challengeId: string }).challengeId,
      response: { id: own!.id },
    });
    expect((await link()).status).toBe(403);
    expect((await api("/api/settings/passkeys/enroll-link", { method: "POST", body: "{}" })).status).toBe(401);
    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({ verified: false } as never);
    expect((await link(await proof())).status).toBe(403);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM enroll_tokens").first("n")).toBe(0);

    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 0 } } as never);
    const before = Date.now();
    const r = await link(await proof());
    expect(r.status).toBe(200);
    const { token, expiresAt } = (await r.json()) as { token: string; expiresAt: number };
    expect(expiresAt).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
    // The token works with the normal enrol flow, once.
    const opts = await post("/api/auth/enroll/options", { token });
    expect(opts.status).toBe(200);
    expect(await consumeEnrollToken(env.DB, token, Date.now())).toBe(true);
    expect((await post("/api/auth/enroll/options", { token })).status).toBe(403);
  });

  it("lists each session with the name of the passkey it signed in with", async () => {
    const cookie = await loginAs();
    const hash = await sha256Hex(cookie.split("=")[1]!);
    // A session whose passkey is unknown still lists, with no name.
    await env.DB.prepare("INSERT INTO sessions (id_hash, created_at, expires_at) VALUES ('orphan', ?, ?)").bind(Date.now(), Date.now() + 3600_000).run();
    const list = (await (await api("/api/settings/sessions", { cookie })).json()) as { sessions: { id_hash: string; passkey_name: string | null }[] };
    expect(list.sessions.find((s) => s.id_hash === hash)?.passkey_name).toBe("test");
    expect(list.sessions.find((s) => s.id_hash === "orphan")?.passkey_name).toBeNull();
  });

  it("revoking the current session makes it 401", async () => {
    const cookie = await loginAs();
    const hash = await sha256Hex(cookie.split("=")[1]!);
    const list = (await (await api("/api/settings/sessions", { cookie })).json()) as { sessions: { id_hash: string; current: boolean }[] };
    expect(list.sessions.find((s) => s.id_hash === hash)?.current).toBe(true);
    expect((await api(`/api/settings/sessions/${hash}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await api("/api/me", { cookie })).status).toBe(401);
  });

  it("logout invalidates the session", async () => {
    const cookie = await loginAs();
    const r = await post("/api/auth/logout", {}, cookie);
    expect(r.status).toBe(200);
    expect(r.headers.get("clear-site-data")).toBe('"cache"');
    expect((await api("/api/me", { cookie })).status).toBe(401);
  });
});
