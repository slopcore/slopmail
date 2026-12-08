import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";

const UPDATE_PAYLOAD = JSON.stringify({ type: "update" });

/**
 * Hibernating WebSocket hub for a single install. Clients connect via GET /api/live;
 * mailbox mutations POST /notify to broadcast an invalidation signal to all connected tabs.
 */
export class MailboxHub extends DurableObject<Env> {
  fetch(request: Request): Response {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/notify") {
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(UPDATE_PAYLOAD);
        } catch {
          try {
            ws.close(1011, "send failed");
          } catch {
            // already closed
          }
        }
      }
      return new Response("ok");
    }

    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server!);
      return new Response(null, { status: 101, webSocket: client! });
    }

    return new Response("Not Found", { status: 404 });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (message === "ping") {
      try {
        ws.send("pong");
      } catch {
        // socket closed between receive and send
      }
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): void {
    try {
      ws.close(code, reason);
    } catch {
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
  }

  webSocketError(ws: WebSocket, _error: unknown): void {
    try {
      ws.close(1011, "error");
    } catch {
      // already closed
    }
  }
}

export type WaitUntilCtx = Pick<ExecutionContext, "waitUntil">;

/** Safely extracts ExecutionContext from a Hono Context (returns undefined when invoked without one in tests). */
export function getExecutionCtx(c: { readonly executionCtx: WaitUntilCtx }): WaitUntilCtx | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

/** Notifies all connected WebSocket clients that mailbox state changed. Best-effort; never throws. */
export function notifyHub(env: Env, ctx?: WaitUntilCtx): Promise<void> {
  if (!env.MAILBOX_HUB) return Promise.resolve();
  const stub = env.MAILBOX_HUB.get(env.MAILBOX_HUB.idFromName("mailbox"));
  const work = stub
    .fetch("https://hub/notify", { method: "POST" })
    .then((r) => r.body?.cancel().catch(() => {}))
    .catch(() => {})
    .then(() => {});
  if (ctx) ctx.waitUntil(work);
  return work;
}
