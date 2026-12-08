import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readMailboxMeta } from "../src/api/rev";
import { purge } from "../src/cron/purge";
import { handleEmail } from "../src/ingest/handler";
import * as notify from "../src/push/notify";
import { sha256Hex } from "../src/util/crypto";
import { api, fakeEmail, loginAs } from "./helpers";
import { deliver, mail, resetAll } from "./seed";

function nextMessage(ws: WebSocket, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener("message", onMsg);
      reject(new Error("timed out waiting for WebSocket message"));
    }, timeoutMs);
    const onMsg = (ev: MessageEvent) => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMsg);
      resolve(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
    };
    ws.addEventListener("message", onMsg);
  });
}

function closeWs(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 200);
    ws.addEventListener(
      "close",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.close(1000, "test done");
  });
}

beforeEach(async () => {
  await resetAll();
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('mailbox_rev', '1')"),
    env.DB.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('threading', '1')"),
  ]);
  vi.restoreAllMocks();
  vi.spyOn(notify, "notifyAll").mockResolvedValue(undefined);
});

describe("GET /api/live and MailboxHub", () => {
  it("returns 401 without a session cookie", async () => {
    const res = await api("/api/live", {
      headers: { Upgrade: "websocket", Origin: "https://localhost" },
    });
    expect(res.status).toBe(401);
  });

  it("returns 426 when Upgrade header is missing", async () => {
    const cookie = await loginAs();
    const res = await api("/api/live", {
      cookie,
      headers: { Origin: "https://localhost" },
    });
    expect(res.status).toBe(426);
  });

  it("returns 403 when Origin header is missing or mismatched", async () => {
    const cookie = await loginAs();
    const missing = await api("/api/live", {
      cookie,
      headers: { Upgrade: "websocket" },
    });
    expect(missing.status).toBe(403);

    const mismatched = await api("/api/live", {
      cookie,
      headers: { Upgrade: "websocket", Origin: "https://evil.example" },
    });
    expect(mismatched.status).toBe(403);
  });

  it("returns 503 live_unavailable when MAILBOX_HUB binding is absent", async () => {
    const cookie = await loginAs();
    const envWithoutHub = { ...env, MAILBOX_HUB: undefined } as typeof env;
    const res = await api("/api/live", {
      cookie,
      env: envWithoutHub,
      headers: { Upgrade: "websocket", Origin: "https://localhost" },
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "live_unavailable" });
  });

  it("upgrades to 101, responds pong to ping, and broadcasts update on PATCH /api/messages and inbound ingest", async () => {
    await deliver(mail("m1", "Hello"), "me@example.test");
    const msgRow = await env.DB.prepare("SELECT id FROM messages WHERE message_id = 'm1@example.com'").first<{ id: string }>();
    expect(msgRow).not.toBeNull();

    const cookie = await loginAs();
    const res = await api("/api/live", {
      cookie,
      headers: { Upgrade: "websocket", Origin: "https://localhost" },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    expect(ws).toBeDefined();
    ws.accept();

    try {
      // Heartbeat ping -> pong
      const pongPromise = nextMessage(ws);
      ws.send("ping");
      expect(await pongPromise).toBe("pong");

      // Mutation via PATCH /api/messages bumps mailbox_rev and broadcasts {"type":"update"}
      const revBeforePatch = (await readMailboxMeta(env.DB)).rev;
      const patchUpdatePromise = nextMessage(ws);
      const patchRes = await api("/api/messages", {
        method: "PATCH",
        cookie,
        body: JSON.stringify({ ids: [msgRow!.id], set: { read: true } }),
      });
      expect(patchRes.status).toBe(200);
      expect(await patchRes.json()).toEqual({ updated: 1 });
      expect(JSON.parse(await patchUpdatePromise)).toEqual({ type: "update" });
      expect((await readMailboxMeta(env.DB)).rev).toBe(revBeforePatch + 1);

      // Mutation via inbound email ingest bumps mailbox_rev and broadcasts {"type":"update"}
      const revBeforeIngest = (await readMailboxMeta(env.DB)).rev;
      const ingestUpdatePromise = nextMessage(ws);
      const ctx = createExecutionContext();
      await handleEmail(fakeEmail(mail("m2", "Inbound live"), "me@example.test"), env, ctx);
      await waitOnExecutionContext(ctx);
      expect(JSON.parse(await ingestUpdatePromise)).toEqual({ type: "update" });
      expect((await readMailboxMeta(env.DB)).rev).toBe(revBeforeIngest + 1);
    } finally {
      await closeWs(ws);
    }
  });

  it("upgrades to 101 even when requireSession triggers a sliding session refresh", async () => {
    const cookie = await loginAs();
    // Force expires_at within < 29 days so readSession() slides the session (s.refreshed = true).
    const soon = Date.now() + 10 * 24 * 3600 * 1000;
    await env.DB.prepare("UPDATE sessions SET expires_at = ?").bind(soon).run();

    const res = await api("/api/live", {
      cookie,
      headers: { Upgrade: "websocket", Origin: "https://localhost" },
    });
    expect(res.status).toBe(101);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    const idHash = await sha256Hex(cookie.replace(/^__Host-sm_session=/, ""));
    const row = await env.DB.prepare("SELECT expires_at FROM sessions WHERE id_hash = ?").bind(idHash).first<{ expires_at: number }>();
    expect(row!.expires_at).toBeGreaterThan(soon);
    const ws = res.webSocket!;
    expect(ws).toBeDefined();
    ws.accept();
    try {
      const pongPromise = nextMessage(ws);
      ws.send("ping");
      expect(await pongPromise).toBe("pong");
    } finally {
      await closeWs(ws);
    }
  });

  it("awaits notifyHub and broadcasts update when purge deletes expired messages", async () => {
    await deliver(mail("old1", "Old trashed"), "me@example.test");
    const oldTs = Date.now() - 31 * 24 * 3600 * 1000;
    await env.DB.prepare("UPDATE messages SET trashed_at = ? WHERE message_id = 'old1@example.com'").bind(oldTs).run();

    const cookie = await loginAs();
    const res = await api("/api/live", {
      cookie,
      headers: { Upgrade: "websocket", Origin: "https://localhost" },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    try {
      const revBefore = (await readMailboxMeta(env.DB)).rev;
      const updatePromise = nextMessage(ws);
      const purged = await purge(env, Date.now());
      expect(purged.messages).toBe(1);
      expect(JSON.parse(await updatePromise)).toEqual({ type: "update" });
      expect((await readMailboxMeta(env.DB)).rev).toBe(revBefore + 1);
    } finally {
      await closeWs(ws);
    }
  });
});
