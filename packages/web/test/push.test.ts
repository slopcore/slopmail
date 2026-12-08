import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ep = vi.hoisted(() => ({ pushSubscribe: vi.fn(), pushUnsubscribe: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);
vi.mock("../src/api/client", async (orig) => ({ ...(await orig<object>()) }));

import { ApiError } from "../src/api/client";
import { disablePush, enablePush, pushState } from "../src/push/subscribe";

const IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1";

function stub(opts: { platform?: string; touch?: number; noReg?: boolean; ua?: string; standalone?: boolean; permission?: string; sub?: any; request?: string }) {
  let sub = opts.sub ?? null;
  if (sub?.unsubscribe) {
    const orig = sub.unsubscribe;
    sub.unsubscribe = vi.fn(async () => ((sub = null), orig()));
  }
  const pm = {
    getSubscription: vi.fn(async () => sub),
    subscribe: vi.fn(async () => ({ toJSON: () => ({ endpoint: "https://push.example/1", keys: { p256dh: "p", auth: "a" } }), endpoint: "https://push.example/1", unsubscribe: vi.fn(async () => true) })),
  };
  vi.stubGlobal("navigator", {
    userAgent: opts.ua ?? "Mozilla/5.0 Chrome",
    standalone: opts.standalone,
    platform: opts.platform ?? "",
    maxTouchPoints: opts.touch ?? 0,
    serviceWorker: { getRegistration: vi.fn(async () => (opts.noReg ? undefined : { pushManager: pm })), ready: new Promise(() => {}) },
  });
  vi.stubGlobal("PushManager", function () {});
  const N: any = { permission: opts.permission ?? "default", requestPermission: vi.fn(async () => opts.request ?? "granted") };
  vi.stubGlobal("Notification", N);
  return { pm, N };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe("pushState", () => {
  it("needs-install on iOS Safari not standalone", async () => {
    stub({ ua: IOS, standalone: false });
    vi.stubGlobal("PushManager", undefined);
    expect(await pushState()).toBe("needs-install");
  });
  it("off / on / denied", async () => {
    stub({});
    expect(await pushState()).toBe("off");
    stub({ sub: { endpoint: "e" } });
    expect(await pushState()).toBe("on");
    stub({ permission: "denied" });
    expect(await pushState()).toBe("denied");
  });
  it("unsupported without PushManager", async () => {
    stub({});
    vi.stubGlobal("PushManager", undefined);
    expect(await pushState()).toBe("unsupported");
  });
});

describe("enablePush", () => {
  it("subscribes with the decoded key and posts toJSON()", async () => {
    const { pm } = stub({});
    ep.pushSubscribe.mockResolvedValue({ ok: true });
    expect(await enablePush("AQID_w")).toBe("on");
    const arg = (pm.subscribe.mock.calls[0] as any[])[0];
    expect(arg.userVisibleOnly).toBe(true);
    expect(Array.from(new Uint8Array(arg.applicationServerKey))).toEqual([1, 2, 3, 255]);
    expect(ep.pushSubscribe).toHaveBeenCalledWith({ endpoint: "https://push.example/1", keys: { p256dh: "p", auth: "a" } });
  });
  it("denied when permission refused", async () => {
    const { pm } = stub({ request: "denied" });
    expect(await enablePush("AQID")).toBe("denied");
    expect(pm.subscribe).not.toHaveBeenCalled();
  });
  it("unsupported on 400 from server", async () => {
    stub({});
    ep.pushSubscribe.mockRejectedValue(new ApiError(400, "bad_request"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await enablePush("AQID")).toBe("unsupported");
  });
});

describe("disablePush", () => {
  it("unsubscribes server then browser", async () => {
    const unsubscribe = vi.fn(async () => true);
    stub({ sub: { endpoint: "e1", unsubscribe } });
    ep.pushUnsubscribe.mockResolvedValue({ ok: true });
    expect(await disablePush()).toBe("off");
    expect(ep.pushUnsubscribe).toHaveBeenCalledWith("e1");
    expect(unsubscribe).toHaveBeenCalled();
  });
});

describe("robustness", () => {
  it("pushState resolves unsupported with no registration (ready would hang)", async () => {
    stub({ noReg: true });
    expect(await pushState()).toBe("unsupported");
  });
  it("pushState gives up when getRegistration hangs", async () => {
    vi.useFakeTimers();
    try {
      stub({});
      (navigator.serviceWorker as any).getRegistration = () => new Promise(() => {});
      const p = pushState();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await p).toBe("unsupported");
    } finally {
      vi.useRealTimers();
    }
  });
  it("detects iPadOS as iOS", async () => {
    stub({ ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", touch: 5, standalone: false });
    expect(await pushState()).toBe("needs-install");
  });
  it("requests permission synchronously from the click", async () => {
    const { N } = stub({});
    ep.pushSubscribe.mockResolvedValue({ ok: true });
    const p = enablePush("AQID");
    expect(N.requestPermission).toHaveBeenCalledTimes(1);
    await p;
  });
  it("recovers from InvalidStateError by unsubscribing and resubscribing", async () => {
    const old = { endpoint: "old", unsubscribe: vi.fn(async () => true) };
    const { pm } = stub({ sub: old });
    pm.subscribe.mockRejectedValueOnce(Object.assign(new Error("x"), { name: "InvalidStateError" }));
    ep.pushSubscribe.mockResolvedValue({ ok: true });
    expect(await enablePush("AQID")).toBe("on");
    expect(old.unsubscribe).toHaveBeenCalled();
    expect(pm.subscribe).toHaveBeenCalledTimes(2);
  });
});
