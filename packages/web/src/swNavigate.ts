/**
 * Notification taps. The service worker both messages an open window and saves the destination in a cache, because
 * iOS can drop the message (app still waking) or open the app at its start page instead of the email.
 * Keep NAV_CACHE and NAV_KEY in step with public/sw.js.
 */
export const NAV_CACHE = "slopmail-nav";
export const NAV_KEY = "/__pending-navigation";

/** An older saved tap is dropped, so opening the app later doesn't jump to it. */
const MAX_AGE_MS = 60_000;
/** iOS may show the app before the service worker has saved the tap, so look a few times. */
const CHECKS_MS = [0, 300, 1000, 2500];

type Pusher = { push(to: string): unknown };

/** The last tap handled: the same one can arrive both as a message and from the cache. */
let lastAt = 0;

function go(router: Pusher, url: unknown, at: unknown): void {
  if (typeof url !== "string") return;
  if (!url.startsWith("/") || url.startsWith("//") || url.startsWith("/\\")) return;
  try {
    if (new URL(url, location.origin).origin !== location.origin) return;
  } catch {
    return;
  }
  if (typeof at === "number") {
    if (at <= lastAt) return;
    lastAt = at;
  }
  void router.push(url);
}

/** Handles `{type:"navigate", url, at}` messages from the service worker. */
export function handleSwMessage(router: Pusher, data: unknown): void {
  if (!data || typeof data !== "object") return;
  const { type, url, at } = data as { type?: unknown; url?: unknown; at?: unknown };
  if (type !== "navigate") return;
  go(router, url, at);
  // Clears the saved copy, so a reload doesn't jump back to it.
  void openPendingTap(router);
}

/** Opens the saved tap, if there is a recent one, and forgets it. */
export async function openPendingTap(router: Pusher): Promise<void> {
  try {
    const cache = await caches.open(NAV_CACHE);
    const res = await cache.match(NAV_KEY);
    if (!res) return;
    await cache.delete(NAV_KEY);
    const { url, at } = (await res.json()) as { url?: unknown; at?: unknown };
    if (typeof at !== "number" || Date.now() - at > MAX_AGE_MS) return;
    go(router, url, at);
  } catch {
    // no cache storage: messages and openWindow still work
  }
}

/** Looks for a saved tap now and whenever the app comes back into view. */
export function watchPendingTaps(router: Pusher): void {
  if (typeof caches === "undefined") return;
  let timers: ReturnType<typeof setTimeout>[] = [];
  const check = () => {
    if (document.visibilityState === "hidden") return;
    timers.forEach(clearTimeout);
    timers = CHECKS_MS.map((ms) => setTimeout(() => void openPendingTap(router), ms));
  };
  document.addEventListener("visibilitychange", check);
  window.addEventListener("pageshow", check);
  window.addEventListener("focus", check);
  check();
}
