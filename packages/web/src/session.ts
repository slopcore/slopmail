import { ref } from "vue";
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

/** The /api/me result, fetched once per app load. A failed fetch is not cached. */
export function getMe(): Promise<Me> {
  if (!cached) {
    const p = me().then((m) => {
      if (typeof m.threading === "boolean") threading.value = m.threading;
      return m;
    });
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
  clearRawCache(); // cached mail must not survive logout / 401 / re-login
  stopSync();
  void clearBadge();
}
