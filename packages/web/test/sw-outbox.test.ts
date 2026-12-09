import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

describe("sw outbox sync", () => {
  /** Just enough IndexedDB for sw.js: one object store keyed by clientId. */
  function fakeIdb(rows: any[]) {
    const m = new Map(rows.map((r) => [r.clientId, r]));
    const done = <T,>(v: T) => {
      const r: any = {};
      setTimeout(() => {
        r.result = v;
        r.onsuccess?.();
      });
      return r;
    };
    const os = {
      getAll: () => done(structuredClone([...m.values()])),
      put: (e: any) => done(void m.set(e.clientId, structuredClone(e))),
      delete: (id: string) => done(void m.delete(id)),
    };
    const db = { objectStoreNames: { contains: () => true }, transaction: () => ({ objectStore: () => os }) };
    return { m, idb: { open: () => done(db) } };
  }
  const src = readFileSync(resolve(__dirname, "../public/sw.js"), "utf8");
  function sw(rows: any[], fetchImpl: (url: string, init: any) => Promise<Response>) {
    const listeners: Record<string, (e: any) => any> = {};
    const { m, idb } = fakeIdb(rows);
    const posted: any[] = [];
    const self: any = {
      addEventListener: (t: string, fn: any) => (listeners[t] = fn),
      registration: { showNotification: vi.fn(async () => {}) },
      clients: { matchAll: vi.fn(async () => [{ postMessage: (x: any) => posted.push(x) }]) },
      location: { origin: "https://m.example" },
      indexedDB: idb,
    };
    const fetchMock = vi.fn(fetchImpl);
    new Function("self", "caches", "fetch", "Response", src)(self, {}, fetchMock, Response);
    const sync = async () => {
      let p: Promise<unknown> = Promise.resolve();
      listeners.sync!({ tag: "slopmail-outbox", waitUntil: (x: Promise<unknown>) => (p = x) });
      return p;
    };
    return { m, fetchMock, sync, posted, self, listeners };
  }
  const entry = (over: object = {}) => ({
    clientId: "01J00000000000000000000000", createdAt: 1, state: "queued", attempts: 0, nextAt: 0, files: [],
    draft: { fromLocal: "me", fromName: "", to: ["a@b.test"], cc: [], bcc: [], subject: "S", text: "t", uploads: [] },
    ...over,
  });

  it("uploads files, sends with the clientId and removes the entry", async () => {
    const env = sw([entry({ files: [{ name: "a b.txt", type: "text/plain", blob: new Blob(["x"]) }] })], async (url) =>
      url === "/api/uploads" ? new Response(JSON.stringify({ id: "u1", filename: "a b.txt", size: 1 })) : new Response("{}"),
    );
    await env.sync();
    const [up, send] = env.fetchMock.mock.calls;
    expect(up![1].headers["X-Filename"]).toBe("a%20b.txt");
    expect(JSON.parse(send![1].body)).toMatchObject({ clientId: "01J00000000000000000000000", uploadIds: ["u1"] });
    expect(env.m.size).toBe(0);
    expect(env.posted).toEqual([{ type: "outbox-changed" }]);
    expect(env.self.registration.showNotification).toHaveBeenCalledOnce();
  });

  it("rejects while offline so Background Sync retries, and marks refusals failed", async () => {
    const off = sw([entry()], async () => Promise.reject(new TypeError("offline")));
    await expect(off.sync()).rejects.toThrow();
    expect(off.m.get("01J00000000000000000000000")).toMatchObject({ state: "queued", attempts: 0 });
    const bad = sw([entry()], async () => new Response("{}", { status: 413 }));
    await bad.sync();
    expect(bad.m.get("01J00000000000000000000000")).toMatchObject({ state: "failed", error: "The message is too large to send." });
  });

  it("ignores other sync tags", () => {
    const env = sw([entry()], async () => new Response("{}"));
    const waitUntil = vi.fn();
    env.listeners.sync!({ tag: "other", waitUntil });
    expect(waitUntil).not.toHaveBeenCalled();
  });
});
