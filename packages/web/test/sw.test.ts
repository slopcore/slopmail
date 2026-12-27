import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NAV_CACHE, NAV_KEY } from "../src/swNavigate";

const src = readFileSync(resolve(__dirname, "../public/sw.js"), "utf8");

function setup(latest: () => Promise<Response>, o: { match?: any; clients?: any[]; fetchImpl?: (url: string) => any } = {}) {
  const listeners: Record<string, (e: any) => any> = {};
  const fx = (...a: any[]) => a;
  void fx;
  const shown: Array<{ title: string; options: any }> = [];
  const cachePut = vi.fn();
  const cacheMatch = vi.fn(async () => undefined);
  const cache = { put: cachePut, match: cacheMatch, addAll: vi.fn(), add: vi.fn() };
  const fetchMock = vi.fn(async (input: any, _init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("/api/notifications/latest")) return latest();
    if (o.fetchImpl) { const r = o.fetchImpl(url); if (r !== undefined) return r; }
    return new Response("ok", { status: 200 });
  });
  const self: any = {
    addEventListener: (t: string, fn: (e: any) => void) => (listeners[t] = fn),
    registration: { showNotification: vi.fn(async (title: string, options: any) => void shown.push({ title, options })) },
    clients: { matchAll: vi.fn(async () => o.clients ?? []), openWindow: vi.fn(), claim: vi.fn() },
    skipWaiting: vi.fn(),
    location: { origin: "https://m.example" },
  };
  const caches: any = {
    open: vi.fn(async () => cache),
    match: vi.fn(async () => o.match),
    keys: vi.fn(async () => []),
    delete: vi.fn(),
  };
  new Function("self", "caches", "fetch", "Response", src)(self, caches, fetchMock, Response);
  return { listeners, shown, cachePut, caches, fetchMock, self };
}

async function push(env: ReturnType<typeof setup>) {
  let p: Promise<unknown> = Promise.resolve();
  env.listeners.push!({ waitUntil: (x: Promise<unknown>) => (p = x) });
  await p;
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

describe("sw badge", () => {
  it("sets the icon badge from the unread count and clears it at zero", async () => {
    const env = setup(async () => json({ items: [], unread: 5 }));
    env.self.navigator = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
    await push(env);
    expect(env.self.navigator.setAppBadge).toHaveBeenCalledWith(5);
    const env0 = setup(async () => json({ items: [], unread: 0 }));
    env0.self.navigator = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
    await push(env0);
    expect(env0.self.navigator.clearAppBadge).toHaveBeenCalledOnce();
  });

  it("leaves the badge alone when the count is unknown, and still notifies when badging fails", async () => {
    const env = setup(async () => json({ items: [] }));
    env.self.navigator = { setAppBadge: vi.fn(async () => {}) };
    await push(env);
    expect(env.self.navigator.setAppBadge).not.toHaveBeenCalled();
    const env2 = setup(async () => json({ items: [], unread: 2 }));
    env2.self.navigator = { setAppBadge: vi.fn(async () => Promise.reject(new Error("denied"))) };
    await push(env2);
    expect(env2.shown.map((s) => s.title)).toEqual(["New mail"]);
  });

  it("notifications carry the Android status-bar badge icon", async () => {
    const items = [{ id: "m1", threadId: "t1", fromName: "N", fromAddr: "a@x", subject: "S", receivedAt: 1 }];
    const env = setup(async () => json({ items, unread: 1 }));
    await push(env);
    expect(env.shown[0]!.options.badge).toBe("/icons/badge-96.png");
  });
});

describe("sw push", () => {
  it("shows one notification per item with thread urls", async () => {
    const items = [1, 2].map((n) => ({ id: `m${n}`, threadId: `t${n}`, fromName: `N${n}`, fromAddr: `a${n}@x`, subject: `S${n}`, receivedAt: 1 }));
    const env = setup(async () => json({ items }));
    await push(env);
    expect(env.shown).toHaveLength(2);
    expect(env.shown[0]!.title).toBe("N1");
    expect(env.shown[0]!.options.body).toBe("S1");
    expect(env.shown[0]!.options.tag).toBe("t1");
    expect(env.shown[1]!.options.data.url).toBe("/thread/t2");
    expect((env.fetchMock.mock.calls[0] as any[])[1]).toMatchObject({ credentials: "include" });
  });
  it("caps at 3 and falls back to address", async () => {
    const items = [1, 2, 3, 4].map((n) => ({ id: `m${n}`, threadId: `t${n}`, fromName: "", fromAddr: `a${n}@x`, subject: "s", receivedAt: 1 }));
    const env = setup(async () => json({ items }));
    await push(env);
    expect(env.shown).toHaveLength(3);
    expect(env.shown[0]!.title).toBe("a1@x");
  });
  it("shows New mail when empty", async () => {
    const env = setup(async () => json({ items: [] }));
    await push(env);
    expect(env.shown).toHaveLength(1);
    expect(env.shown[0]!.title).toBe("New mail");
    expect(env.shown[0]!.options.data.url).toBe("/");
  });
  it("shows New mail on throw and on 401", async () => {
    for (const latest of [async () => { throw new Error("net"); }, async () => json({ error: "unauthorized" }, 401)]) {
      const env = setup(latest);
      await push(env);
      expect(env.shown.map((s) => s.title)).toEqual(["New mail"]);
    }
  });
  it("uses /message/<id> and tag: it.id when threading is false, and /thread/<threadId> when threading is true or omitted", async () => {
    const items = [{ id: "m1", threadId: "t1", fromName: "Alice", fromAddr: "a@x", subject: "Hi", receivedAt: 1 }];

    const envOff = setup(async () => json({ items, unread: 1, threading: false }));
    await push(envOff);
    expect(envOff.shown[0]!.options.data.url).toBe("/message/m1");
    expect(envOff.shown[0]!.options.tag).toBe("m1");

    const envOn = setup(async () => json({ items, unread: 1, threading: true }));
    await push(envOn);
    expect(envOn.shown[0]!.options.data.url).toBe("/thread/t1");
    expect(envOn.shown[0]!.options.tag).toBe("t1");

    const envOmitted = setup(async () => json({ items, unread: 1 }));
    await push(envOmitted);
    expect(envOmitted.shown[0]!.options.data.url).toBe("/thread/t1");
    expect(envOmitted.shown[0]!.options.tag).toBe("t1");
  });
});

describe("sw fetch", () => {
  it("passes /api/* through without touching the cache", async () => {
    const env = setup(async () => json({}));
    env.fetchMock.mockClear();
    let responded: Promise<Response> | undefined;
    const req = { url: "https://m.example/api/threads", method: "GET", mode: "cors" };
    env.listeners.fetch!({ request: req, respondWith: (p: Promise<Response>) => (responded = p) });
    if (responded) await responded;
    expect(env.cachePut).not.toHaveBeenCalled();
    expect(env.caches.match).not.toHaveBeenCalled();
  });
  it("does not cache set-cookie or non-200 assets", async () => {
    const env = setup(async () => json({}));
    for (const res of [new Response("x", { status: 404 }), ({ status: 200, headers: { has: (k: string) => k.toLowerCase() === "set-cookie" }, clone() { return this; } } as any)]) {
      env.fetchMock.mockResolvedValueOnce(res);
      let responded: Promise<Response> | undefined;
      env.listeners.fetch!({ request: { url: "https://m.example/assets/a.js", method: "GET", mode: "cors" }, respondWith: (p: Promise<Response>) => (responded = p) });
      await responded;
    }
    expect(env.cachePut).not.toHaveBeenCalled();
  });
  it("deletes old caches on activate", async () => {
    const env = setup(async () => json({}));
    env.caches.keys.mockResolvedValue(["slopmail-old", "slopmail-shell-v1", NAV_CACHE]);
    let p: Promise<unknown> = Promise.resolve();
    env.listeners.activate!({ waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
    expect(env.caches.delete).toHaveBeenCalledWith("slopmail-old");
    expect(env.caches.delete).not.toHaveBeenCalledWith(NAV_CACHE);
  });
});

describe("sw notificationclick", () => {
  it("opens a window when no client exists", async () => {
    const env = setup(async () => json({}));
    let p: Promise<unknown> = Promise.resolve();
    env.listeners.notificationclick!({ notification: { close: vi.fn(), data: { url: "/thread/t1" } }, waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
    expect(env.self.clients.openWindow).toHaveBeenCalledWith("/thread/t1");
  });
});

const res = (status: number, extra: Record<string, unknown> = {}) =>
  ({ status, ok: status >= 200 && status < 300, redirected: false, headers: { has: () => false, get: () => "application/javascript" }, clone() { return this; }, json: async () => ({ urls: ["/assets/a.js", "/assets/b.js"] }), ...extra }) as any;

describe("sw install", () => {
  it("is best-effort: a 404 asset does not block install and others are cached", async () => {
    const env = setup(async () => json({}), {
      fetchImpl: (url) => {
        if (url.endsWith("/sw-assets.json")) return res(200);
        if (url.endsWith("/assets/a.js")) return res(404);
        return res(200);
      },
    });
    let p: Promise<unknown> = Promise.resolve();
    env.listeners.install!({ waitUntil: (x: Promise<unknown>) => (p = x) });
    await expect(p).resolves.toBeUndefined();
    const keys = env.cachePut.mock.calls.map((c) => (typeof c[0] === "string" ? c[0] : c[0].url));
    expect(keys).toContain("/assets/b.js");
    expect(keys).toContain("/");
    expect(keys).toContain("/logo.svg");
    expect(keys).toContain("/boot.js");
    expect(keys).not.toContain("/assets/a.js");
    expect(keys).not.toContain("/index.html");
  });
  it("skips redirected responses", async () => {
    const env = setup(async () => json({}), {
      fetchImpl: (url) => (url.endsWith("/sw-assets.json") ? res(200) : url === "/" ? res(200, { redirected: true }) : res(200)),
    });
    let p: Promise<unknown> = Promise.resolve();
    env.listeners.install!({ waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
    const keys = env.cachePut.mock.calls.map((c) => c[0]);
    expect(keys).not.toContain("/");
  });
});

describe("sw navigation and assets", () => {
  it("serves the cached shell when the network throws", async () => {
    const shell = res(200, { tag: "shell" });
    const env = setup(async () => json({}), { match: shell, fetchImpl: (url) => (url.includes("/thread/") ? Promise.reject(new Error("offline")) : undefined) });
    let responded: Promise<Response> | undefined;
    env.listeners.fetch!({ request: { url: "https://m.example/thread/t1", method: "GET", mode: "navigate" }, respondWith: (p: Promise<Response>) => (responded = p) });
    expect(await responded).toBe(shell);
    expect(env.caches.match).toHaveBeenCalledWith("/");
  });
  it("does not cache a text/html 200 under /assets/", async () => {
    const env = setup(async () => json({}));
    env.fetchMock.mockResolvedValueOnce(res(200, { headers: { has: () => false, get: () => "text/html; charset=utf-8" } }));
    let responded: Promise<Response> | undefined;
    env.listeners.fetch!({ request: { url: "https://m.example/assets/gone.js", method: "GET", mode: "cors" }, respondWith: (p: Promise<Response>) => (responded = p) });
    await responded;
    expect(env.cachePut).not.toHaveBeenCalled();
  });
});

describe("sw hardening", () => {
  it("encodes a hostile threadId so the url stays same-origin", async () => {
    const items = [{ id: "m", threadId: "//evil.com", fromName: "x", fromAddr: "a@x", subject: "s", receivedAt: 1 }];
    const env = setup(async () => json({ items }));
    await push(env);
    expect(env.shown[0]!.options.data.url).toBe("/thread/%2F%2Fevil.com");
  });
  it("shows New mail when every item notification fails", async () => {
    const items = [{ id: "m", threadId: "t", fromName: "x", fromAddr: "a@x", subject: "s", receivedAt: 1 }];
    const env = setup(async () => json({ items }));
    env.self.registration.showNotification.mockImplementationOnce(async () => { throw new Error("boom"); });
    await push(env);
    expect(env.shown.map((s) => s.title)).toEqual(["New mail"]);
  });
  const click = async (env: ReturnType<typeof setup>, url: unknown) => {
    let p: Promise<unknown> = Promise.resolve();
    env.listeners.notificationclick!({ notification: { close: vi.fn(), data: { url } }, waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
  };
  it("focuses an existing client and posts a navigate message instead of reloading it", async () => {
    const c = { focus: vi.fn(async () => {}), navigate: vi.fn(async () => {}), postMessage: vi.fn() };
    const env = setup(async () => json({}), { clients: [c] });
    await click(env, "/thread/t1");
    expect(c.focus).toHaveBeenCalled();
    expect(c.postMessage).toHaveBeenCalledWith({ type: "navigate", url: "/thread/t1", at: expect.any(Number) });
    expect(c.navigate).not.toHaveBeenCalled();
    expect(env.self.clients.openWindow).not.toHaveBeenCalled();
  });
  it("saves the tapped url before focusing or opening the app", async () => {
    const order: string[] = [];
    const c = { focus: vi.fn(async () => void order.push("focus")), postMessage: vi.fn() };
    for (const clients of [[c], []]) {
      order.length = 0;
      const env = setup(async () => json({}), { clients });
      env.cachePut.mockImplementation(async () => void order.push("save"));
      env.self.clients.openWindow.mockImplementation(async () => void order.push("open"));
      await click(env, "/thread/t1");
      expect(order).toEqual(["save", clients.length ? "focus" : "open"]);
      expect(env.caches.open).toHaveBeenCalledWith(NAV_CACHE);
      const [key, saved] = env.cachePut.mock.calls[0]!;
      expect(key).toBe(NAV_KEY);
      expect(await saved.json()).toEqual({ url: "/thread/t1", at: expect.any(Number) });
    }
  });
  it("still opens the app when the tapped url can't be saved", async () => {
    const env = setup(async () => json({}));
    env.caches.open.mockRejectedValue(new Error("no storage"));
    await click(env, "/thread/t1");
    expect(env.self.clients.openWindow).toHaveBeenCalledWith("/thread/t1");
  });
  it("falls back to openWindow when postMessage throws", async () => {
    const c = { focus: vi.fn(async () => {}), postMessage: vi.fn(() => { throw new Error("no"); }) };
    const env = setup(async () => json({}), { clients: [c] });
    await click(env, "/thread/t1");
    expect(env.self.clients.openWindow).toHaveBeenCalledWith("/thread/t1");
  });
  it("rejects non-local urls", async () => {
    for (const bad of ["//evil.com", "https://evil.com", "/\\evil.com", 5]) {
      const env = setup(async () => json({}));
      await click(env, bad);
      expect(env.self.clients.openWindow).toHaveBeenCalledWith("/");
    }
  });
});
