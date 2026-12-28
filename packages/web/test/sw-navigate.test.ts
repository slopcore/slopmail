import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSwMessage, openPendingTap, watchPendingTaps } from "../src/swNavigate";

describe("handleSwMessage", () => {
  it("pushes a same-origin path", () => {
    const router = { push: vi.fn() };
    handleSwMessage(router, { type: "navigate", url: "/thread/x" });
    expect(router.push).toHaveBeenCalledWith("/thread/x");
  });
  it("rejects other origins, protocol-relative urls and wrong shapes", () => {
    const router = { push: vi.fn() };
    for (const data of [
      { type: "navigate", url: "//evil" },
      { type: "navigate", url: "/\\evil" },
      { type: "navigate", url: "https://evil.example/x" },
      { type: "navigate", url: "thread/x" },
      { type: "navigate", url: 5 },
      { type: "other", url: "/thread/x" },
      null,
      "navigate",
    ]) handleSwMessage(router, data);
    expect(router.push).not.toHaveBeenCalled();
  });
});

describe("saved notification taps", () => {
  let saved: string | undefined;
  let now = Date.now();
  const tap = (url: string, at = Date.now()) => (saved = JSON.stringify({ url, at }));
  const flush = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    // Each test starts later than the last, as taps already handled are ignored.
    now += 3_600_000;
    vi.useFakeTimers({ now });
    saved = undefined;
    vi.stubGlobal("caches", {
      open: async () => ({
        match: async () => (saved === undefined ? undefined : new Response(saved)),
        delete: async () => {
          saved = undefined;
          return true;
        },
      }),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens a saved tap once", async () => {
    const router = { push: vi.fn() };
    tap("/thread/t1");
    await openPendingTap(router);
    await openPendingTap(router);
    expect(router.push.mock.calls).toEqual([["/thread/t1"]]);
  });
  it("drops an old tap and one pointing elsewhere", async () => {
    const router = { push: vi.fn() };
    tap("/thread/t1", Date.now() - 61_000);
    await openPendingTap(router);
    expect(saved).toBeUndefined();
    tap("//evil.example");
    await openPendingTap(router);
    expect(router.push).not.toHaveBeenCalled();
  });
  it("doesn't open the same tap again when it also came as a message", async () => {
    const router = { push: vi.fn() };
    const at = Date.now();
    tap("/thread/t1", at);
    handleSwMessage(router, { type: "navigate", url: "/thread/t1", at });
    await flush();
    expect(saved).toBeUndefined();
    expect(router.push).toHaveBeenCalledOnce();
  });
  it("checks at start, shortly after, and when the app comes back into view", async () => {
    const router = { push: vi.fn() };
    tap("/thread/start");
    watchPendingTaps(router);
    await flush();
    expect(router.push).toHaveBeenLastCalledWith("/thread/start");
    await vi.advanceTimersByTimeAsync(100);
    tap("/thread/late"); // saved just after the app showed
    await vi.advanceTimersByTimeAsync(300);
    expect(router.push).toHaveBeenLastCalledWith("/thread/late");
    await vi.advanceTimersByTimeAsync(10_000);
    tap("/thread/resumed");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(router.push).toHaveBeenCalledTimes(2);
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(router.push).toHaveBeenLastCalledWith("/thread/resumed");
  });
});
