import type { Env } from "../env";
import { isAllowedPushEndpoint } from "./endpoint";
import { vapidAuthHeader } from "./vapid";

const MAX_SUBSCRIPTIONS = 20; // stay inside the per-invocation subrequest limit

/** Payload-less push: no body, so no mail content ever reaches the push service. */
export async function notifyAll(env: Env): Promise<void> {
  const rows = (
    await env.DB.prepare("SELECT endpoint FROM push_subscriptions ORDER BY created_at DESC LIMIT ?")
      .bind(MAX_SUBSCRIPTIONS)
      .all<{ endpoint: string }>()
  ).results;
  const subs = rows.filter((r) => isAllowedPushEndpoint(r.endpoint)); // defence in depth
  const now = Date.now();
  const headers = new Map<string, Promise<string>>(); // one signature per push-service origin
  const authFor = (endpoint: string): Promise<string> => {
    const origin = new URL(endpoint).origin;
    let h = headers.get(origin);
    if (!h) headers.set(origin, (h = vapidAuthHeader(env, endpoint, now)));
    return h;
  };
  const results = await Promise.allSettled(
    subs.map(async ({ endpoint }) => {
      const res = await fetch(endpoint, {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: await authFor(endpoint),
          TTL: "86400",
          Urgency: "high",
          "Content-Length": "0",
        },
      });
      await res.body?.cancel();
      return res.status;
    }),
  );
  const gone = subs.filter((_, i) => {
    const r = results[i]!;
    return r.status === "fulfilled" && (r.value === 404 || r.value === 410);
  });
  if (gone.length) {
    await env.DB.batch(gone.map((s) => env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(s.endpoint)));
  }
}
