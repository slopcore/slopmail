/**
 * App icon badge with the unread inbox count.
 * - Badging API (navigator.setAppBadge): installed apps in Chrome/Edge on Windows, macOS, ChromeOS and
 *   Linux; Safari web apps on macOS 14+; iOS/iPadOS 16.4+ Home Screen apps (only once notifications are allowed).
 * - Android has no Badging API: the launcher dot/count follows the app's notifications, so mail that has
 *   been read has its notifications closed here.
 * The service worker sets the badge too when a push arrives (public/sw.js).
 * Never uses api(): a 401 here must not redirect to /login.
 */

type BadgeNavigator = Navigator & {
  setAppBadge?: (contents?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

const nav = (): BadgeNavigator | null => (typeof navigator === "undefined" ? null : (navigator as BadgeNavigator));

/** The Badging API is available (the badge may still need notification permission, as on iOS and Safari). */
export function badgeSupported(): boolean {
  return typeof nav()?.setAppBadge === "function";
}

function canTouchNotifications(): boolean {
  return (
    typeof Notification !== "undefined" &&
    Notification.permission === "granted" &&
    typeof nav()?.serviceWorker?.getRegistration === "function"
  );
}

/** Sets (n > 0) or clears the icon badge. Best effort: failures (no permission, not installed) are ignored. */
export async function setBadge(n: number): Promise<void> {
  const b = nav();
  if (!b?.setAppBadge) return;
  try {
    if (n > 0) await b.setAppBadge(n);
    else if (b.clearAppBadge) await b.clearAppBadge();
    else await b.setAppBadge(0);
  } catch {
    // e.g. iOS without notification permission
  }
}

async function notifications(): Promise<Notification[]> {
  if (!canTouchNotifications()) return [];
  try {
    const reg = await nav()!.serviceWorker.getRegistration("/");
    return reg ? await reg.getNotifications() : [];
  } catch {
    return [];
  }
}

/** Closes the notifications for a thread once it has been opened (clears Android's launcher dot for it). */
export async function closeNotificationsFor(threadId: string): Promise<void> {
  for (const n of await notifications()) if (n.tag === threadId) n.close();
}

export async function closeAllNotifications(): Promise<void> {
  for (const n of await notifications()) n.close();
}

let inflight: Promise<void> | null = null;
let again = false;

async function load(): Promise<void> {
  let res: Response;
  try {
    res = await fetch("/api/badge", { credentials: "same-origin", cache: "no-store" });
  } catch {
    return; // offline: keep the badge
  }
  if (res.status === 401) {
    await clearBadge();
    return;
  }
  if (!res.ok) return;
  const body = (await res.json().catch(() => null)) as { unread?: unknown } | null;
  if (typeof body?.unread !== "number") return;
  await setBadge(body.unread);
  if (body.unread === 0) await closeAllNotifications();
}

/** Re-reads the unread count and updates the badge. Calls made while one runs coalesce into one more. */
export function refreshBadge(): Promise<void> {
  if (!badgeSupported() && !canTouchNotifications()) return Promise.resolve();
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = (async () => {
    try {
      do {
        again = false;
        await load();
      } while (again);
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Signed out: no count, no stale notifications. */
export async function clearBadge(): Promise<void> {
  await setBadge(0);
  await closeAllNotifications();
}
