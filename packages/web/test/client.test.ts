import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, onUnauthorized } from "../src/api/client";
import { pushUnsubscribe, rawMessage } from "../src/api/endpoints";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const rejection = (p: Promise<unknown>): Promise<ApiError> =>
  p.then(
    () => {
      throw new Error("expected rejection");
    },
    (e: unknown) => e as ApiError,
  );

let fetchMock: ReturnType<typeof vi.fn>;
let unauthorized: ReturnType<typeof vi.fn<() => void>>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  unauthorized = vi.fn<() => void>();
  onUnauthorized(unauthorized);
});
afterEach(() => vi.unstubAllGlobals());

describe("api client", () => {
  it("sends X-Slopmail and a JSON body on POST", async () => {
    fetchMock.mockResolvedValue(json({ ok: true }));
    await expect(api("/api/tags", { method: "POST", json: { name: "x" } })).resolves.toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/tags");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    const h = new Headers(init.headers);
    expect(h.get("X-Slopmail")).toBe("1");
    expect(h.get("Content-Type")).toBe("application/json");
    expect(init.body).toBe(JSON.stringify({ name: "x" }));
  });

  it("does not send X-Slopmail on GET", async () => {
    fetchMock.mockResolvedValue(json({ tags: [] }));
    await api("/api/tags");
    const h = new Headers(fetchMock.mock.calls[0]![1].headers);
    expect(h.has("X-Slopmail")).toBe(false);
  });

  it("keeps the server's explanation of an error", async () => {
    fetchMock.mockResolvedValue(json({ error: "registry", message: "npm is still publishing this release." }, 502));
    const e = await rejection(api("/api/update/apply", { method: "POST", json: {} }));
    expect(e.code).toBe("registry");
    expect(e.detail).toBe("npm is still publishing this release.");
  });

  it("throws ApiError with status and code from the JSON error body", async () => {
    fetchMock.mockResolvedValue(json({ error: "not_found" }, 404));
    const e = await rejection(api("/api/threads/x"));
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(404);
    expect(e.code).toBe("not_found");
  });

  it("uses http_<status> for a non-JSON error body", async () => {
    fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));
    const e = await rejection(api("/api/threads"));
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(500);
    expect(e.code).toBe("http_500");
  });

  it("calls the unauthorized handler once on 401", async () => {
    fetchMock.mockResolvedValue(json({ error: "unauthorized" }, 401));
    const e = await rejection(api("/api/threads"));
    expect(e.status).toBe(401);
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it("does not call the handler on 401 from /api/auth/", async () => {
    fetchMock.mockResolvedValue(json({ error: "unauthorized" }, 401));
    const e = await rejection(api("/api/auth/login/verify", { method: "POST", json: {} }));
    expect(e.status).toBe(401);
    expect(unauthorized).not.toHaveBeenCalled();
  });

  it("pushUnsubscribe is bounded by a timeout signal", async () => {
    fetchMock.mockResolvedValue(json({ ok: true }));
    await pushUnsubscribe("e1");
    expect(fetchMock.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
  });

  it("rawMessage fetches with cache: no-store", async () => {
    fetchMock.mockResolvedValue(new Response("x"));
    await rawMessage("m1");
    expect(fetchMock.mock.calls[0]![1].cache).toBe("no-store");
  });
});
