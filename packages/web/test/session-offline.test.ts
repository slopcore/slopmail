import { beforeEach, describe, expect, it, vi } from "vitest";

const ep = vi.hoisted(() => ({ me: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);
vi.mock("../src/mail/rawCache", () => ({ clearRawCache: vi.fn() }));
vi.mock("../src/mail/sync", () => ({ stopSync: vi.fn() }));
vi.mock("../src/push/badge", () => ({ clearBadge: vi.fn() }));

const me = { domain: "example.test", hostname: "h", version: "1", sendingEnabled: true, vapidPublicKey: "", threading: false };
/** A fresh app load: new module state, same localStorage. */
const load = async () => {
  vi.resetModules();
  return { ...(await import("../src/session")), ...(await import("../src/api/client")) };
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

describe("getMe offline", () => {
  it("uses the last good /api/me on a network error, and asks the server again next time", async () => {
    const s1 = await load();
    ep.me.mockResolvedValueOnce(me);
    await s1.getMe();
    const s2 = await load();
    ep.me.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new s2.ApiError(0, "network"));
    expect(await s2.getMe()).toEqual(me);
    expect(s2.threading.value).toBe(false);
    expect(await s2.getMe()).toEqual(me);
    expect(ep.me).toHaveBeenCalledTimes(3);
  });

  it("doesn't stand in for a server answer, or after the session is cleared", async () => {
    const s1 = await load();
    ep.me.mockResolvedValueOnce(me);
    await s1.getMe();
    const s2 = await load();
    ep.me.mockRejectedValueOnce(new s2.ApiError(401, "unauthorized"));
    await expect(s2.getMe()).rejects.toMatchObject({ status: 401 });
    s2.clearSession();
    ep.me.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(s2.getMe()).rejects.toThrow("Failed to fetch");
  });
});
