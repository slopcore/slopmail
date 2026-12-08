import { ApiError } from "../api/client";
import { pushSubscribe, pushUnsubscribe } from "../api/endpoints";

export type PushState = "unsupported" | "needs-install" | "denied" | "off" | "on";

const WAIT_MS = 4000;

function isIos(): boolean {
  const ua = navigator.userAgent ?? "";
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  // iPadOS reports a desktop Mac UA but has a touch screen.
  return navigator.platform === "MacIntel" && (navigator.maxTouchPoints ?? 0) > 1;
}

function supported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof PushManager !== "undefined" &&
    typeof Notification !== "undefined"
  );
}

export function base64urlToUint8Array(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The registered SW's push manager, or null if there is no registration (never waits on `ready`). */
async function registration(): Promise<ServiceWorkerRegistration | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), WAIT_MS)));
  try {
    const reg = await Promise.race([navigator.serviceWorker.getRegistration("/"), timeout]);
    return reg ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function pushState(): Promise<PushState> {
  if (typeof navigator === "undefined") return "unsupported";
  if (isIos() && (navigator as { standalone?: boolean }).standalone !== true) return "needs-install";
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const reg = await registration();
  if (!reg) return "unsupported";
  try {
    return (await reg.pushManager.getSubscription()) ? "on" : "off";
  } catch {
    return "unsupported";
  }
}

export async function enablePush(vapidPublicKey: string): Promise<PushState> {
  if (typeof navigator === "undefined") return "unsupported";
  if (isIos() && (navigator as { standalone?: boolean }).standalone !== true) return "needs-install";
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  // First await, straight from the click: iOS requires user activation.
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";
  const reg = await registration();
  if (!reg) return "unsupported";
  const options = { userVisibleOnly: true, applicationServerKey: base64urlToUint8Array(vapidPublicKey) };
  let sub: PushSubscription;
  try {
    sub = await reg.pushManager.subscribe(options);
  } catch (e) {
    if (!(e instanceof Error && e.name === "InvalidStateError")) throw e;
    // An existing subscription used a different key: replace it.
    await (await reg.pushManager.getSubscription())?.unsubscribe();
    sub = await reg.pushManager.subscribe(options);
  }
  try {
    await pushSubscribe(sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } });
  } catch (e) {
    await sub.unsubscribe().catch(() => {});
    if (e instanceof ApiError && e.status === 400) {
      console.warn("push subscribe rejected by server:", e.code);
      return "unsupported";
    }
    throw e;
  }
  return "on";
}

export async function disablePush(): Promise<PushState> {
  if (typeof navigator === "undefined" || !supported()) return pushState();
  const reg = await registration();
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (sub) {
    // Server first: the route needs the session. Browser unsubscribe happens even if it fails.
    try {
      await pushUnsubscribe(sub.endpoint);
    } finally {
      await sub.unsubscribe();
    }
  }
  return pushState();
}
