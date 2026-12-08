import { describe, expect, it } from "vitest";
import { ResendClient, ResendError } from "../src/resend.js";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

function makeFakeFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: RecordedRequest[] } {
  const calls: RecordedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : null;
    const recorded: RecordedRequest = { url, method, headers, body };
    calls.push(recorded);
    return handler(recorded);
  };
  return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ResendClient", () => {
  const apiKey = "re_test_super_secret_key_987654321";

  it("sends Authorization: Bearer <key> on requests", async () => {
    const { fetchImpl, calls } = makeFakeFetch(() =>
      jsonResponse({
        object: "list",
        has_more: false,
        data: [
          {
            id: "dom_1",
            name: "example.com",
            status: "verified",
            created_at: "2026-01-01T00:00:00.000Z",
            region: "us-east-1",
          },
        ],
      }),
    );

    const client = new ResendClient(apiKey, fetchImpl);
    const domains = await client.listDomains();

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toBe("https://api.resend.com/domains");
    expect(calls[0].headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
    expect(domains).toEqual([
      {
        id: "dom_1",
        name: "example.com",
        status: "verified",
        records: [],
      },
    ]);
  });

  it("paginates listDomains when has_more is true", async () => {
    let page = 0;
    const { fetchImpl, calls } = makeFakeFetch(() => {
      page += 1;
      if (page === 1) {
        return jsonResponse({
          object: "list",
          has_more: true,
          data: [{ id: "dom_1", name: "a.example", status: "verified" }],
        });
      }
      return jsonResponse({
        object: "list",
        has_more: false,
        data: [{ id: "dom_2", name: "b.example", status: "pending" }],
      });
    });

    const client = new ResendClient(apiKey, fetchImpl);
    const domains = await client.listDomains();

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://api.resend.com/domains");
    expect(calls[1].url).toBe("https://api.resend.com/domains?after=dom_1");
    expect(domains.map((d) => d.id)).toEqual(["dom_1", "dom_2"]);
  });

  it("createDomain posts { name } to /domains and returns domain with records", async () => {
    const { fetchImpl, calls } = makeFakeFetch(() =>
      jsonResponse(
        {
          object: "domain",
          id: "dom_new",
          name: "mail.example.com",
          status: "not_started",
          records: [
            {
              record: "SPF",
              name: "send",
              type: "MX",
              value: "feedback-smtp.us-east-1.amazonses.com",
              priority: 10,
              ttl: "Auto",
            },
            {
              record: "DKIM",
              name: "resend._domainkey",
              type: "TXT",
              value: "p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQ==",
              ttl: "Auto",
            },
          ],
        },
        201,
      ),
    );

    const client = new ResendClient(apiKey, fetchImpl);
    const domain = await client.createDomain("mail.example.com");

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("https://api.resend.com/domains");
    expect(calls[0].headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(calls[0].body!)).toEqual({ name: "mail.example.com" });
    expect(domain.id).toBe("dom_new");
    expect(domain.name).toBe("mail.example.com");
    expect(domain.status).toBe("not_started");
    expect(domain.records).toHaveLength(2);
    expect(domain.records[0].priority).toBe(10);
  });

  it("getDomain fetches /domains/{id}", async () => {
    const { fetchImpl, calls } = makeFakeFetch(() =>
      jsonResponse({
        object: "domain",
        id: "dom_123",
        name: "example.com",
        status: "verified",
        records: [
          { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=abc", ttl: "Auto" },
        ],
      }),
    );

    const client = new ResendClient(apiKey, fetchImpl);
    const domain = await client.getDomain("dom_123");

    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toBe("https://api.resend.com/domains/dom_123");
    expect(domain.status).toBe("verified");
    expect(domain.records).toHaveLength(1);
  });

  it("verifyDomain posts to /domains/{id}/verify", async () => {
    const { fetchImpl, calls } = makeFakeFetch(() =>
      jsonResponse({ object: "domain", id: "dom_123" }),
    );

    const client = new ResendClient(apiKey, fetchImpl);
    await client.verifyDomain("dom_123");

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("https://api.resend.com/domains/dom_123/verify");
    expect(calls[0].headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
  });

  it("createSendingKey posts permission: 'sending_access' and domain_id, returning token", async () => {
    const { fetchImpl, calls } = makeFakeFetch(() =>
      jsonResponse(
        {
          id: "key_1",
          object: "api_key",
          token: "re_scoped_sending_token_xyz",
        },
        201,
      ),
    );

    const client = new ResendClient(apiKey, fetchImpl);
    const token = await client.createSendingKey("slopmail-send", "dom_123");

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("https://api.resend.com/api-keys");
    expect(calls[0].headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
    expect(calls[0].headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(calls[0].body!)).toEqual({
      name: "slopmail-send",
      permission: "sending_access",
      domain_id: "dom_123",
    });
    expect(token).toBe("re_scoped_sending_token_xyz");
  });

  it("deleteDomain sends DELETE /domains/{id}", async () => {
    const { fetchImpl, calls } = makeFakeFetch(() =>
      jsonResponse({ object: "domain", id: "dom_123", deleted: true }),
    );

    const client = new ResendClient(apiKey, fetchImpl);
    await client.deleteDomain("dom_123");

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("DELETE");
    expect(calls[0].url).toBe("https://api.resend.com/domains/dom_123");
    expect(calls[0].headers.get("Authorization")).toBe(`Bearer ${apiKey}`);
  });

  it("throws ResendError on 422 and never leaks the API key or Authorization header", async () => {
    const { fetchImpl } = makeFakeFetch(() =>
      jsonResponse(
        {
          statusCode: 422,
          name: "validation_error",
          message: `Invalid domain for Authorization: Bearer ${apiKey} (key=${apiKey})`,
        },
        422,
      ),
    );

    const client = new ResendClient(apiKey, fetchImpl);

    let caught: unknown;
    try {
      await client.createDomain("bad domain");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ResendError);
    const err = caught as ResendError;
    expect(err.name).toBe("ResendError");
    expect(err.status).toBe(422);
    expect(err.name_).toBe("validation_error");
    expect(err.message).not.toContain(apiKey);
    expect(err.message).not.toContain("Bearer ");
    expect(String(err)).not.toContain(apiKey);
    expect(String(err)).not.toContain("Bearer ");
  });

  it("handles non-JSON error responses and still scrubs the API key", async () => {
    const { fetchImpl } = makeFakeFetch(
      () => new Response(`Upstream error for ${apiKey}`, { status: 502, statusText: "Bad Gateway" }),
    );

    const client = new ResendClient(apiKey, fetchImpl);

    let caught: unknown;
    try {
      await client.listDomains();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ResendError);
    const err = caught as ResendError;
    expect(err.status).toBe(502);
    expect(err.message).not.toContain(apiKey);
    expect(String(err)).not.toContain(apiKey);
  });
});
