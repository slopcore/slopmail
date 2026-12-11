import { describe, expect, it, vi } from "vitest";
import { CfError, createClient, type CfClient, type CfRequestOptions } from "../src/cf/client.js";
import { createDns, deleteDns, findZone, listDns } from "../src/cf/zones.js";
import {
  deleteRule,
  disableRouting,
  enableRouting,
  getCatchAll,
  listRules,
  routingStatus,
  setCatchAllDrop,
  setCatchAllWorker,
} from "../src/cf/email.js";
import {
  attachDomain,
  deleteWorker,
  detachDomain,
  getInstall,
  listDomainsFor,
  listInstalls,
} from "../src/cf/workers.js";
import {
  d1Query,
  deleteD1,
  deleteR2,
  emptyR2,
  ensureD1,
  ensureR2,
  r2Get,
  r2List,
} from "../src/cf/storage.js";
import { detectWorkersPaid } from "../src/cf/plan.js";

interface RecordedCall {
  kind: "request" | "paginate";
  method: string;
  path: string;
  opts?: CfRequestOptions;
  query?: Record<string, string | number>;
}

type RequestHandler = (method: string, path: string, opts?: CfRequestOptions) => unknown | Promise<unknown>;
type PaginateHandler = (path: string, query?: Record<string, string | number>) => unknown[] | Promise<unknown[]>;

function createFakeCf(handlers: {
  accountId?: string;
  request?: RequestHandler;
  paginate?: PaginateHandler;
}): { cf: CfClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const cf: CfClient = {
    accountId: handlers.accountId ?? "acc-123",
    async request<T>(method: string, path: string, opts?: CfRequestOptions): Promise<T> {
      calls.push({ kind: "request", method, path, opts });
      if (!handlers.request) {
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
      return (await handlers.request(method, path, opts)) as T;
    },
    async paginate<T>(path: string, query?: Record<string, string | number>): Promise<T[]> {
      calls.push({ kind: "paginate", method: "GET", path, query });
      if (!handlers.paginate) {
        throw new Error(`Unexpected paginate: GET ${path}`);
      }
      return (await handlers.paginate(path, query)) as T[];
    },
  };
  return { cf, calls };
}

describe("zones helpers", () => {
  it("findZone queries /zones with domain and account.id and returns match or null", async () => {
    const { cf, calls } = createFakeCf({
      request: (method, path, opts) => {
        if (method === "GET" && path === "/zones") {
          if (opts?.query?.name === "example.com") {
            return [{ id: "zone-1", name: "example.com", status: "active" }];
          }
          return [];
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });

    const found = await findZone(cf, "example.com");
    expect(found).toEqual({ id: "zone-1", name: "example.com" });
    expect(calls[0]).toMatchObject({
      method: "GET",
      path: "/zones",
      opts: { query: { name: "example.com", "account.id": "acc-123" } },
    });

    const missing = await findZone(cf, "missing.test");
    expect(missing).toBeNull();
  });

  it("listDns, createDns, and deleteDns call the expected DNS endpoints", async () => {
    const { cf, calls } = createFakeCf({
      paginate: () => [
        { id: "rec-1", type: "TXT", name: "example.com", content: "v=spf1 ~all", ttl: 1, comment: "slopmail" },
      ],
      request: (method, path, opts) => {
        if (method === "POST" && path === "/zones/zone-1/dns_records") {
          return { id: "rec-2", ...(opts?.body as object), ttl: 1 };
        }
        if (method === "DELETE" && path === "/zones/zone-1/dns_records/rec-2") {
          return { id: "rec-2" };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });

    const records = await listDns(cf, "zone-1", { type: "TXT", name: "example.com" });
    expect(records).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      kind: "paginate",
      path: "/zones/zone-1/dns_records",
      query: { type: "TXT", name: "example.com" },
    });

    const created = await createDns(cf, "zone-1", {
      type: "TXT",
      name: "_dmarc.example.com",
      content: "v=DMARC1; p=none",
      proxied: false,
      comment: "slopmail",
    });
    expect(created.id).toBe("rec-2");

    await deleteDns(cf, "zone-1", "rec-2");
    expect(calls[2]).toMatchObject({
      method: "DELETE",
      path: "/zones/zone-1/dns_records/rec-2",
    });
  });
});

describe("email routing helpers", () => {
  it("setCatchAllWorker sends the exact expected request body", async () => {
    const { cf, calls } = createFakeCf({
      request: () => ({ id: "catch-all", enabled: true }),
    });

    await setCatchAllWorker(cf, "zone-1", "slopmail-example-com");

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      kind: "request",
      method: "PUT",
      path: "/zones/zone-1/email/routing/rules/catch_all",
      opts: {
        body: {
          actions: [{ type: "worker", value: ["slopmail-example-com"] }],
          matchers: [{ type: "all" }],
          enabled: true,
          name: "slopmail",
        },
      },
    });
  });

  it("setCatchAllDrop disables catch-all with drop action and all matcher", async () => {
    const { cf, calls } = createFakeCf({
      request: () => ({ id: "catch-all", enabled: false }),
    });

    await setCatchAllDrop(cf, "zone-1");

    expect(calls[0]).toEqual({
      kind: "request",
      method: "PUT",
      path: "/zones/zone-1/email/routing/rules/catch_all",
      opts: {
        body: {
          actions: [{ type: "drop" }],
          matchers: [{ type: "all" }],
          enabled: false,
        },
      },
    });
  });

  it("listRules excludes catch-all rules and supports status/enable/disable/getCatchAll/deleteRule", async () => {
    const { cf, calls } = createFakeCf({
      paginate: () => [
        {
          id: "r1",
          enabled: true,
          matchers: [{ type: "literal", field: "to", value: "hi@example.com" }],
          actions: [{ type: "forward", value: ["dest@example.net"] }],
        },
        {
          id: "catch-all",
          enabled: true,
          matchers: [{ type: "all" }],
          actions: [{ type: "worker", value: ["slopmail-example-com"] }],
        },
      ],
      request: (method, path) => {
        if (method === "GET" && path === "/zones/zone-1/email/routing") {
          return { enabled: true, status: "ready" };
        }
        if (method === "GET" && path === "/zones/zone-1/email/routing/rules/catch_all") {
          return {
            id: "catch-all",
            enabled: true,
            matchers: [{ type: "all" }],
            actions: [{ type: "drop" }],
          };
        }
        return {};
      },
    });

    const rules = await listRules(cf, "zone-1");
    expect(rules.map((r) => r.id)).toEqual(["r1"]);

    expect(await routingStatus(cf, "zone-1")).toEqual({ enabled: true, status: "ready" });
    await enableRouting(cf, "zone-1", "example.com");
    await disableRouting(cf, "zone-1");
    const catchAll = await getCatchAll(cf, "zone-1");
    expect(catchAll.id).toBe("catch-all");
    await deleteRule(cf, "zone-1", "r1");

    expect(calls.some((c) => c.method === "POST" && c.path === "/zones/zone-1/email/routing/dns" && (c.opts?.body as { name: string })?.name === "example.com")).toBe(true);
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/zones/zone-1/email/routing/dns")).toBe(true);
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/zones/zone-1/email/routing/rules/r1")).toBe(true);
  });
});

describe("workers helpers", () => {
  it("listInstalls parses fixture settings, skips slopmail-scheduler, non-slopmail, and incomplete installs", async () => {
    const { cf, calls } = createFakeCf({
      request: (method, path) => {
        if (method === "GET" && path === "/accounts/acc-123/workers/scripts") {
          return [
            { id: "slopmail-example-com" },
            { id: "slopmail-partial-test" },
            { id: "slopmail-scheduler" },
            { id: "unrelated-worker" },
          ];
        }
        if (method === "GET" && path === "/accounts/acc-123/workers/scripts/slopmail-example-com/settings") {
          return {
            bindings: [
              { type: "plain_text", name: "DOMAIN", text: "example.com" },
              { type: "plain_text", name: "HOSTNAME", text: "mail.example.com" },
              { type: "plain_text", name: "SLOPMAIL_VERSION", text: "1.2.3" },
              { type: "d1", name: "DB", database_id: "d1-uuid-1" },
              { type: "r2_bucket", name: "MAIL", bucket_name: "slopmail-example-com" },
              { type: "secret_text", name: "RESEND_API_KEY" },
              { type: "ai", name: "AI" },
            ],
          };
        }
        if (method === "GET" && path === "/accounts/acc-123/workers/scripts/slopmail-partial-test/settings") {
          return {
            bindings: [
              { type: "plain_text", name: "DOMAIN", text: "partial.test" },
              { type: "d1", name: "DB", database_id: "d1-uuid-2" },
            ],
          };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });

    const installs = await listInstalls(cf);
    expect(installs).toEqual([
      {
        domain: "example.com",
        worker: "slopmail-example-com",
        version: "1.2.3",
        hostname: "mail.example.com",
        d1Id: "d1-uuid-1",
        r2Bucket: "slopmail-example-com",
        hasResendKey: true,
        hasAi: true,
        webUpdates: false,
        dnsFixes: false,
        vars: {
          DOMAIN: "example.com",
          HOSTNAME: "mail.example.com",
          SLOPMAIL_VERSION: "1.2.3",
        },
      },
    ]);

    // Never fetches settings for scheduler or unrelated workers
    expect(calls.some((c) => c.path.includes("slopmail-scheduler"))).toBe(false);
    expect(calls.some((c) => c.path.includes("unrelated-worker"))).toBe(false);
  });

  it("getInstall returns partial install with empty version and null only on 404", async () => {
    const { cf } = createFakeCf({
      request: (method, path) => {
        if (method === "GET" && path === "/accounts/acc-123/workers/scripts/slopmail-partial-test/settings") {
          return {
            bindings: [
              { type: "plain_text", name: "HOSTNAME", text: "mail.partial.test" },
              { type: "d1", name: "DB", id: "legacy-d1-id" },
              { type: "r2_bucket", name: "MAIL", bucket_name: "slopmail-partial-test" },
            ],
          };
        }
        if (method === "GET" && path === "/accounts/acc-123/workers/scripts/slopmail-missing-test/settings") {
          throw new CfError("Not found", 404, [10007], path);
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });

    const partial = await getInstall(cf, "partial.test");
    expect(partial).toEqual({
      domain: "partial.test",
      worker: "slopmail-partial-test",
      version: "",
      hostname: "mail.partial.test",
      d1Id: "legacy-d1-id",
      r2Bucket: "slopmail-partial-test",
      hasResendKey: false,
      hasAi: false,
      webUpdates: false,
      dnsFixes: false,
      vars: {
        HOSTNAME: "mail.partial.test",
      },
    });

    const missing = await getInstall(cf, "missing.test");
    expect(missing).toBeNull();
  });

  it("attachDomain is idempotent for same worker and throws CfError for a different worker", async () => {
    const { cf, calls } = createFakeCf({
      request: (method, path, opts) => {
        if (method === "GET" && path === "/accounts/acc-123/workers/domains") {
          const host = opts?.query?.hostname;
          if (host === "same.example.com") {
            return [{ id: "dom-1", hostname: "same.example.com", service: "slopmail-example-com" }];
          }
          if (host === "other.example.com") {
            return [{ id: "dom-2", hostname: "other.example.com", service: "another-worker" }];
          }
          return [];
        }
        if (method === "PUT" && path === "/accounts/acc-123/workers/domains") {
          return { id: "dom-3", ...(opts?.body as object) };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });

    // Already attached to same worker -> does not throw, does not PUT
    await expect(attachDomain(cf, "slopmail-example-com", "same.example.com", "zone-1")).resolves.toBeUndefined();
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);

    // Already attached to a different worker -> throws CfError
    await expect(attachDomain(cf, "slopmail-example-com", "other.example.com", "zone-1")).rejects.toBeInstanceOf(
      CfError,
    );

    // New domain -> PUT with hostname, service, zone_id
    await attachDomain(cf, "slopmail-example-com", "new.example.com", "zone-1");
    const putCall = calls.find((c) => c.method === "PUT");
    expect(putCall).toEqual({
      kind: "request",
      method: "PUT",
      path: "/accounts/acc-123/workers/domains",
      opts: {
        body: {
          hostname: "new.example.com",
          service: "slopmail-example-com",
          zone_id: "zone-1",
        },
      },
    });
  });

  it("listDomainsFor, detachDomain, and deleteWorker call expected endpoints", async () => {
    const { cf, calls } = createFakeCf({
      request: (method, path) => {
        if (method === "GET" && path === "/accounts/acc-123/workers/domains") {
          return [
            { id: "d1", hostname: "mail.example.com", service: "slopmail-example-com" },
          ];
        }
        return {};
      },
    });

    const domains = await listDomainsFor(cf, "slopmail-example-com");
    expect(domains).toEqual([{ id: "d1", hostname: "mail.example.com" }]);

    await detachDomain(cf, "d1");
    await deleteWorker(cf, "slopmail-example-com");

    expect(calls).toContainEqual({
      kind: "request",
      method: "DELETE",
      path: "/accounts/acc-123/workers/domains/d1",
      opts: undefined,
    });
    expect(calls).toContainEqual({
      kind: "request",
      method: "DELETE",
      path: "/accounts/acc-123/workers/scripts/slopmail-example-com",
      opts: { query: { force: "true" } },
    });
  });
});

describe("storage helpers", () => {
  it("ensureD1 is idempotent and does not POST when database already exists", async () => {
    const { cf, calls } = createFakeCf({
      paginate: (_path, query) => {
        if (query?.name === "slopmail-example-com") {
          return [{ uuid: "db-existing-uuid", name: "slopmail-example-com" }];
        }
        return [];
      },
      request: (method, path, opts) => {
        if (method === "POST" && path === "/accounts/acc-123/d1/database") {
          return { uuid: "db-new-uuid", name: (opts?.body as { name: string }).name };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });

    const existing = await ensureD1(cf, "slopmail-example-com");
    expect(existing).toEqual({ id: "db-existing-uuid", created: false });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);

    const created = await ensureD1(cf, "slopmail-new-com");
    expect(created).toEqual({ id: "db-new-uuid", created: true });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("ensureR2 is idempotent and creates bucket on 404", async () => {
    const { cf, calls } = createFakeCf({
      request: (method, path) => {
        if (method === "GET" && path === "/accounts/acc-123/r2/buckets/existing-bucket") {
          return { name: "existing-bucket" };
        }
        if (method === "GET" && path === "/accounts/acc-123/r2/buckets/new-bucket") {
          throw new CfError("Not found", 404, [10006], path);
        }
        if (method === "POST" && path === "/accounts/acc-123/r2/buckets") {
          return { name: "new-bucket" };
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });

    expect(await ensureR2(cf, "existing-bucket")).toEqual({ created: false });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);

    expect(await ensureR2(cf, "new-bucket")).toEqual({ created: true });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("emptyR2 batches 2,500 objects into 3 DELETE calls", async () => {
    const objects = Array.from({ length: 2500 }, (_, i) => ({
      key: `msg/${String(i).padStart(4, "0")}.eml`,
      size: 128,
    }));

    const { cf, calls } = createFakeCf({
      paginate: () => objects,
      request: (method, path) => {
        if (method === "DELETE" && path === "/accounts/acc-123/r2/buckets/my-bucket/objects") {
          return {};
        }
        throw new Error(`Unexpected ${method} ${path}`);
      },
    });

    const deletedCount = await emptyR2(cf, "my-bucket");
    expect(deletedCount).toBe(2500);

    const deleteCalls = calls.filter((c) => c.method === "DELETE");
    expect(deleteCalls).toHaveLength(3);
    expect((deleteCalls[0].opts?.body as string[]).length).toBe(1000);
    expect((deleteCalls[1].opts?.body as string[]).length).toBe(1000);
    expect((deleteCalls[2].opts?.body as string[]).length).toBe(500);
  });

  it("d1Query, r2List, r2Get, deleteR2, and deleteD1 work as expected", async () => {
    const { cf, calls } = createFakeCf({
      paginate: () => [
        { key: "a/1.eml", size: 10 },
        { key: "a/2.eml", size: 20 },
      ],
      request: (method, path, opts) => {
        if (method === "POST" && path === "/accounts/acc-123/d1/database/db-1/query") {
          return [{ results: [{ id: 1, subject: "hi" }], success: true }];
        }
        if (method === "GET" && path === "/accounts/acc-123/r2/buckets/b1/objects/a/1%20copy.eml" && opts?.raw) {
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }
        return {};
      },
    });

    const rows = await d1Query<{ id: number; subject: string }>(cf, "db-1", "SELECT * FROM messages WHERE id = ?", [1]);
    expect(rows).toEqual([{ id: 1, subject: "hi" }]);

    const listed: { key: string; size: number }[] = [];
    for await (const obj of r2List(cf, "b1", "a/")) {
      listed.push(obj);
    }
    expect(listed).toEqual([
      { key: "a/1.eml", size: 10 },
      { key: "a/2.eml", size: 20 },
    ]);

    const bytes = await r2Get(cf, "b1", "a/1 copy.eml");
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));

    await deleteR2(cf, "b1");
    await deleteD1(cf, "db-1");
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/accounts/acc-123/r2/buckets/b1")).toBe(true);
    expect(calls.some((c) => c.method === "DELETE" && c.path === "/accounts/acc-123/d1/database/db-1")).toBe(true);
  });

  it("r2List uses cursor-only requests without page param and stops on is_truncated: false", async () => {
    const seenUrls: URL[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      seenUrls.push(url);
      const cursor = url.searchParams.get("cursor");

      if (!cursor) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ key: "raw/1.eml", size: 100 }],
            result_info: { cursor: "next-cur", is_truncated: true },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          success: true,
          result: [{ key: "raw/2.eml", size: 200 }],
          result_info: { cursor: "unused-cur", is_truncated: false },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const cf = await createClient("tok", { accountId: "acc-123", fetchImpl: fetchMock });
    const listed: { key: string; size: number }[] = [];
    for await (const obj of r2List(cf, "my-bucket", "raw/")) {
      listed.push(obj);
    }

    expect(listed).toEqual([
      { key: "raw/1.eml", size: 100 },
      { key: "raw/2.eml", size: 200 },
    ]);
    expect(seenUrls).toHaveLength(2);
    expect(seenUrls[0].searchParams.has("page")).toBe(false);
    expect(seenUrls[0].searchParams.get("per_page")).toBe("1000");
    expect(seenUrls[0].searchParams.get("prefix")).toBe("raw/");
    expect(seenUrls[0].searchParams.has("cursor")).toBe(false);

    expect(seenUrls[1].searchParams.has("page")).toBe(false);
    expect(seenUrls[1].searchParams.get("cursor")).toBe("next-cur");
  });
});

describe("plan helpers", () => {
  it("detectWorkersPaid returns 'unknown' on 403", async () => {
    const { cf } = createFakeCf({
      request: (_method, path) => {
        throw new CfError("Forbidden", 403, [10000], path);
      },
    });

    expect(await detectWorkersPaid(cf)).toBe("unknown");
  });

  it("detectWorkersPaid returns true when a Workers Paid plan is present, false otherwise", async () => {
    const paid = createFakeCf({
      request: () => [
        {
          id: "sub-1",
          state: "Paid",
          rate_plan: { id: "workers_paid", public_name: "Workers Paid" },
        },
      ],
    });
    expect(await detectWorkersPaid(paid.cf)).toBe(true);

    const free = createFakeCf({
      request: () => [
        {
          id: "sub-2",
          state: "Paid",
          rate_plan: { id: "r2_paid", public_name: "R2 Paid" },
        },
      ],
    });
    expect(await detectWorkersPaid(free.cf)).toBe(false);
  });
});
