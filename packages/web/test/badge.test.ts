import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Nav = { setAppBadge?: ReturnType<typeof vi.fn>; clearAppBadge?: ReturnType<typeof vi.fn>; serviceWorker?: unknown };

async function load(o: { badging?: boolean; permission?: NotificationPermission; notifications?: { tag: string; close: () => void }[] } = {}) {
  vi.resetModules();
  const nav = navigator as unknown as Nav;
  const setAppBadge = vi.fn(async () => {});
  const clearAppBadge = vi.fn(async () => {});
  if (o.badging !== false) Object.assign(nav, { setAppBadge, clearAppBadge });
  else {
    delete nav.setAppBadge;
    delete nav.clearAppBadge;
  }
  const getNotifications = vi.fn(async () => o.notifications ?? []);
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: vi.fn(async () => ({ getNotifications })) },
  });
  vi.stubGlobal("Notification", { permission: o.permission ?? "default" });
  const mod = await import("../src/push/badge");
  return { mod, setAppBadge, clearAppBadge, getNotifications };
}

const fetchReturns = (...bodies: Array<{ status?: number; unread?: number }>) => {
  const f = vi.fn();
  for (const b of bodies) f.mockResolvedValueOnce(new Response(JSON.stringify({ unread: b.unread }), { status: b.status ?? 200 }));
  vi.stubGlobal("fetch", f);
  return f;
};

beforeEach(() => vi.unstubAllGlobals());
afterEach(() => {
  const nav = navigator as unknown as Nav;
  delete nav.setAppBadge;
  delete nav.clearAppBadge;
});

describe("app badge", () => {
  it("sets the unread count and clears it at zero", async () => {
    const { mod, setAppBadge, clearAppBadge } = await load();
    const f = fetchReturns({ unread: 4 }, { unread: 0 });
    await mod.refreshBadge();
    expect(f).toHaveBeenCalledWith("/api/badge", expect.objectContaining({ cache: "no-store" }));
    expect(setAppBadge).toHaveBeenCalledWith(4);
    await mod.refreshBadge();
    expect(clearAppBadge).toHaveBeenCalledOnce();
  });

  it("coalesces overlapping refreshes into one more request", async () => {
    const { mod, setAppBadge } = await load();
    const f = fetchReturns({ unread: 3 }, { unread: 2 });
    await Promise.all([mod.refreshBadge(), mod.refreshBadge(), mod.refreshBadge()]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(setAppBadge).toHaveBeenLastCalledWith(2);
  });

  it("clears on 401 and keeps the badge on errors", async () => {
    const { mod, setAppBadge, clearAppBadge } = await load();
    fetchReturns({ status: 500 });
    await mod.refreshBadge();
    expect(setAppBadge).not.toHaveBeenCalled();
    expect(clearAppBadge).not.toHaveBeenCalled();
    fetchReturns({ status: 401 });
    await mod.refreshBadge();
    expect(clearAppBadge).toHaveBeenCalledOnce();
  });

  it("ignores Badging API failures (iOS without notification permission)", async () => {
    const { mod, setAppBadge } = await load();
    setAppBadge.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    fetchReturns({ unread: 1 });
    await expect(mod.refreshBadge()).resolves.toBeUndefined();
  });

  it("does nothing where neither badges nor notifications are available", async () => {
    const { mod } = await load({ badging: false });
    const f = fetchReturns({ unread: 1 });
    await mod.refreshBadge();
    expect(f).not.toHaveBeenCalled();
    expect(mod.badgeSupported()).toBe(false);
  });

  it("Android (no Badging API): closes a thread's notifications when opened, and all at zero unread", async () => {
    const a = { tag: "t1", close: vi.fn() };
    const b = { tag: "t2", close: vi.fn() };
    const { mod } = await load({ badging: false, permission: "granted", notifications: [a, b] });
    await mod.closeNotificationsFor("t1");
    expect(a.close).toHaveBeenCalledOnce();
    expect(b.close).not.toHaveBeenCalled();
    fetchReturns({ unread: 0 });
    await mod.refreshBadge();
    expect(b.close).toHaveBeenCalledOnce();
  });

  it("leaves notifications alone without permission", async () => {
    const a = { tag: "t1", close: vi.fn() };
    const { mod, getNotifications } = await load({ permission: "default", notifications: [a] });
    await mod.closeNotificationsFor("t1");
    expect(getNotifications).not.toHaveBeenCalled();
  });
});
