import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { sha256Hex, randomToken } from "../src/util/crypto";

export function fakeEmail(raw: string | Uint8Array, to = "me@example.test"): ForwardableEmailMessage {
  const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
  const headers = new Headers();
  const text = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 16384)));
  const block = text.split(/\r?\n\r?\n/)[0]!.replace(/\r?\n[ \t]+/g, " ");
  for (const line of block.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) {
      try {
        headers.append(line.slice(0, i).trim(), line.slice(i + 1).trim());
      } catch {
        // skip unrepresentable header
      }
    }
  }
  return {
    from: "sender@example.com",
    to,
    raw: new Response(bytes as unknown as BodyInit).body!,
    rawSize: bytes.byteLength,
    headers,
    setReject: vi.fn(),
    forward: vi.fn(async () => ({ messageId: "fwd" })),
    reply: vi.fn(async () => ({ messageId: "rpl" })),
  } as unknown as ForwardableEmailMessage;
}

/** Inserts a passkey + session directly and returns a Cookie header value. */
export async function loginAs(): Promise<string> {
  const pid = "pk-" + randomToken(6);
  await env.DB.prepare(
    "INSERT INTO passkeys (id, public_key, counter, transports, name, created_at) VALUES (?, ?, 0, '[]', 'test', ?)",
  )
    .bind(pid, new Uint8Array([1, 2, 3]), Date.now())
    .run();
  const value = randomToken(32);
  const now = Date.now();
  await env.DB.prepare("INSERT INTO sessions (id_hash, passkey_id, user_agent, created_at, expires_at) VALUES (?, ?, 'test', ?, ?)")
    .bind(await sha256Hex(value), pid, now, now + 30 * 24 * 3600 * 1000)
    .run();
  return `__Host-sm_session=${value}`;
}

export async function api(path: string, init: RequestInit & { cookie?: string; env?: typeof env } = {}): Promise<Response> {
  const { cookie, env: envOverride, ...rest } = init;
  const headers = new Headers(rest.headers);
  const method = (rest.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD" && !headers.has("X-Slopmail")) headers.set("X-Slopmail", "1");
  if (cookie) headers.set("Cookie", cookie);
  if (rest.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  // In-process app (not exports.default) so vi.mock of @simplewebauthn/server applies.
  // Dynamic import: the worker entry pre-loads src/* with the real library, so tests that
  // mock it call vi.resetModules() first and get a fresh graph here.
  const { buildApp } = await import("../src/api/app");
  return buildApp().fetch(new Request(`https://localhost${path}`, { ...rest, headers }), envOverride ?? env);
}

/** Wraps a D1Database, counting prepare().all/first/run/raw and batch calls. */
export function counting(db: D1Database): { db: D1Database; calls: () => number } {
  let n = 0;
  const wrapStmt = (st: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(st, {
      get(t, k) {
        if (k === "bind") return (...a: unknown[]) => wrapStmt((t.bind as any)(...a));
        if (k === "all" || k === "first" || k === "run" || k === "raw") return (...a: unknown[]) => (n++, (t as any)[k](...a));
        const v = (t as any)[k];
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  const wrapped = new Proxy(db, {
    get(t, k) {
      if (k === "prepare") return (sql: string) => wrapStmt(t.prepare(sql));
      if (k === "batch") return (stmts: D1PreparedStatement[]) => (n++, t.batch(stmts));
      const v = (t as any)[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { db: wrapped, calls: () => n };
}
