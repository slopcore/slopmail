import { describe, expect, it, vi } from "vitest";
import { CfError, createClient, listAccounts } from "../src/cf/client.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("CfClient", () => {
  it("unwraps result from Cloudflare API envelope and sends Bearer token", async () => {
    const token = "cf-secret-token-12345";
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin + url.pathname).toBe("https://api.cloudflare.com/client/v4/zones");
      expect(url.searchParams.get("per_page")).toBe("1");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(`Bearer ${token}`);
      return jsonResponse({ success: true, result: [{ id: "z1", name: "example.com" }] });
    });

    const cf = await createClient(token, { accountId: "acc-1", fetchImpl: fetchMock });
    const result = await cf.request<{ id: string; name: string }[]>("GET", "/zones", {
      query: { per_page: 1 },
    });

    expect(cf.accountId).toBe("acc-1");
    expect(result).toEqual([{ id: "z1", name: "example.com" }]);
  });

  it("throws CfError with status and codes on success:false and never leaks token or Authorization header", async () => {
    const token = "super-secret-cf-token-xyz";
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse(
        {
          success: false,
          errors: [
            { code: 10000, message: `Authentication error for ${token}` },
            { code: 9109, message: "Unauthorized to access requested resource" },
          ],
          result: null,
        },
        403,
      ),
    );

    const cf = await createClient(token, { accountId: "acc-1", fetchImpl: fetchMock });

    let caught: unknown;
    try {
      await cf.request("GET", "/accounts/acc-1/workers/scripts");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CfError);
    const cfErr = caught as CfError;
    expect(cfErr.status).toBe(403);
    expect(cfErr.codes).toEqual([10000, 9109]);
    expect(cfErr.path).toBe("/accounts/acc-1/workers/scripts");
    expect(cfErr.message).not.toContain(token);
    expect(cfErr.message).not.toContain("Bearer");
    expect(cfErr.message).not.toContain("Authorization");
    expect(String(cfErr)).not.toContain(token);
    expect(String(cfErr)).not.toContain("Bearer");
  });

  it("throws CfError on non-2xx non-JSON response", async () => {
    const token = "secret-token-nonjson";
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response(`Bad Gateway: ${token}`, { status: 502, statusText: "Bad Gateway" }),
    );

    const cf = await createClient(token, { accountId: "acc-1", fetchImpl: fetchMock });

    let caught: unknown;
    try {
      await cf.request("GET", "/zones");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(CfError);
    const cfErr = caught as CfError;
    expect(cfErr.status).toBe(502);
    expect(cfErr.codes).toEqual([]);
    expect(cfErr.message).not.toContain(token);
    expect(String(cfErr)).not.toContain(token);
  });

  it("returns raw Response when opts.raw is true", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () => new Response("export default {}", { status: 200, headers: { "Content-Type": "application/javascript" } }),
    );

    const cf = await createClient("tok", { accountId: "acc-1", fetchImpl: fetchMock });
    const res = await cf.request<Response>("GET", "/accounts/acc-1/workers/scripts/test", { raw: true });

    expect(res).toBeInstanceOf(Response);
    expect(await res.text()).toBe("export default {}");
  });

  it("paginates using total_pages across 3 pages", async () => {
    const seenPages: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get("page") ?? "1");
      expect(url.searchParams.get("per_page")).toBe("50");
      seenPages.push(String(page));

      return jsonResponse({
        success: true,
        result: [{ id: `item-${page}a` }, { id: `item-${page}b` }],
        result_info: { page, per_page: 50, total_pages: 3 },
      });
    });

    const cf = await createClient("tok", { accountId: "acc-1", fetchImpl: fetchMock });
    const items = await cf.paginate<{ id: string }>("/zones");

    expect(seenPages).toEqual(["1", "2", "3"]);
    expect(items).toEqual([
      { id: "item-1a" },
      { id: "item-1b" },
      { id: "item-2a" },
      { id: "item-2b" },
      { id: "item-3a" },
      { id: "item-3b" },
    ]);
  });

  it("paginates using cursor when result_info.cursor is present", async () => {
    const seenCursors: (string | null)[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const cursor = url.searchParams.get("cursor");
      seenCursors.push(cursor);

      if (!cursor) {
        return jsonResponse({
          success: true,
          result: [{ id: "c1" }],
          result_info: { cursor: "cur-2" },
        });
      }
      if (cursor === "cur-2") {
        return jsonResponse({
          success: true,
          result: [{ id: "c2" }],
          result_info: { cursor: "cur-3" },
        });
      }
      return jsonResponse({
        success: true,
        result: [{ id: "c3" }],
        result_info: {},
      });
    });

    const cf = await createClient("tok", { accountId: "acc-1", fetchImpl: fetchMock });
    const items = await cf.paginate<{ id: string }>("/accounts/acc-1/r2/buckets");

    expect(seenCursors).toEqual([null, "cur-2", "cur-3"]);
    expect(items).toEqual([{ id: "c1" }, { id: "c2" }, { id: "c3" }]);
  });

  it("stops cursor pagination immediately when result_info.is_truncated is false", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({
        success: true,
        result: [{ id: "only-1" }],
        result_info: { cursor: "stale-cursor", is_truncated: false },
      }),
    );

    const cf = await createClient("tok", { accountId: "acc-1", fetchImpl: fetchMock });
    const items = await cf.paginate<{ id: string }>("/accounts/acc-1/r2/buckets/b1/objects", undefined, {
      cursorOnly: true,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const reqUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(reqUrl.searchParams.has("page")).toBe(false);
    expect(items).toEqual([{ id: "only-1" }]);
  });

  it("falls back to total_count when total_pages is absent", async () => {
    const seenPages: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get("page") ?? "1");
      seenPages.push(String(page));

      return jsonResponse({
        success: true,
        result: page === 1 ? [{ id: "a" }, { id: "b" }] : [{ id: "c" }],
        result_info: { page, per_page: 2, total_count: 3 },
      });
    });

    const cf = await createClient("tok", { accountId: "acc-1", fetchImpl: fetchMock });
    const items = await cf.paginate<{ id: string }>("/accounts/acc-1/d1/database", { per_page: 2 });

    expect(seenPages).toEqual(["1", "2"]);
    expect(items).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }]);
  });

  describe("createClient and listAccounts", () => {
    it("listAccounts returns account id and name pairs", async () => {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        jsonResponse({
          success: true,
          result: [
            { id: "a1", name: "Personal" },
            { id: "a2", name: "Work" },
          ],
          result_info: { page: 1, per_page: 50, total_pages: 1 },
        }),
      );

      const accounts = await listAccounts("tok", fetchMock);
      expect(accounts).toEqual([
        { id: "a1", name: "Personal" },
        { id: "a2", name: "Work" },
      ]);
    });

    it("createClient auto-selects the sole account when accountId is omitted", async () => {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        jsonResponse({
          success: true,
          result: [{ id: "only-acc", name: "Solo" }],
          result_info: { page: 1, per_page: 50, total_pages: 1 },
        }),
      );

      const cf = await createClient("tok", { fetchImpl: fetchMock });
      expect(cf.accountId).toBe("only-acc");
    });

    it("createClient throws a clear error when 0 accounts are returned", async () => {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        jsonResponse({
          success: true,
          result: [],
          result_info: { page: 1, per_page: 50, total_pages: 1 },
        }),
      );

      await expect(createClient("tok", { fetchImpl: fetchMock })).rejects.toThrow(/no cloudflare accounts/i);
    });

    it("createClient throws a clear error when >1 accounts are returned and accountId is omitted", async () => {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        jsonResponse({
          success: true,
          result: [
            { id: "a1", name: "One" },
            { id: "a2", name: "Two" },
          ],
          result_info: { page: 1, per_page: 50, total_pages: 1 },
        }),
      );

      await expect(createClient("tok", { fetchImpl: fetchMock })).rejects.toThrow(/multiple cloudflare accounts/i);
    });
  });
});
