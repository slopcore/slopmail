import { ref } from "vue";
import { ApiError } from "./api/client";
import { me } from "./api/endpoints";
import type { Me } from "./api/types";
import { clearRawCache } from "./mail/rawCache";
import { stopSync } from "./mail/sync";
import { clearBadge } from "./push/badge";

let cached: Promise<Me> | null = null;

/** Account-wide conversation threading preference (defaults to true until /api/me or /api/counts loads). */
export const threading = ref(true);

export function setThreading(v: boolean): void {
  threading.value = v;
}

/** Last good /api/me, so the app (and Compose) still works offline. Cleared with the session. */
const ME_KEY = "slopmail.me";

function saveMe(m: Me): void {
  try {
    localStorage.setItem(ME_KEY, JSON.stringify(m));
  } catch {
    // storage full or disabled
  }
}

function savedMe(): Me | null {
  try {
    const m = JSON.parse(localStorage.getItem(ME_KEY) ?? "null") as Me | null;
    return m && typeof m.domain === "string" ? m : null;
  } catch {
    return null;
  }
}

const offline = (e: unknown) => !(e instanceof ApiError) || e.status === 0;

/**
 * The /api/me result, fetched once per app load. A failed fetch is not cached. Offline (a network error, not an
 * answer from the server), the last good result stands in, and the next call asks the server again.
 */
export function getMe(): Promise<Me> {
  if (!cached) {
    const p = me().then(
      (m) => {
        if (typeof m.threading === "boolean") threading.value = m.threading;
        saveMe(m);
        return m;
      },
      (e: unknown) => {
        const saved = offline(e) ? savedMe() : null;
        if (!saved) throw e;
        if (cached === p) cached = null;
        threading.value = saved.threading;
        return saved;
      },
    );
    cached = p;
    p.catch(() => {
      if (cached === p) cached = null;
    });
  }
  return cached;
}

/** Drop the cached session: call on login/enroll success, logout, and any 401. */
export function clearSession(): void {
  cached = null;
  try {
    localStorage.removeItem(ME_KEY);
  } catch {
    // storage disabled
  }
  clearRawCache(); // cached mail must not survive logout / 401 / re-login
  stopSync();
  void clearBadge();
}
