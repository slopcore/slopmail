import { describe, expect, it, vi } from "vitest";
import { createClient } from "../src/cf/client.js";
import { checkToken, tokenTemplateUrl } from "../src/cf/preflight.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("preflight checkToken", () => {
  it("reports R2 not enabled on the account (error 10042) as a service problem, not a missing permission", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/r2/buckets")) {
        return jsonResponse(
          { success: false, errors: [{ code: 10042, message: "Please enable R2 through the Cloudflare Dashboard." }], result: null },
          403,
        );
      }
      return jsonResponse({ success: true, result: [] });
    });
    const cf = await createClient("tok", { accountId: "acc-1", fetchImpl: fetchMock });
    const checks = await checkToken(cf, "zone-1");
    const r2 = checks.find((c) => c.name.includes("R2"))!;
    expect(r2.ok).toBe(false);
    expect(r2.notEnabled).toBe(true);
    expect(r2.why).toContain("R2 isn't enabled");
    expect(r2.why).toContain("https://dash.cloudflare.com/?to=/:account/r2/overview");
  });

  it("reports exactly /email/routing/rules and /workers/domains as ok:false on 403 with human names", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (
        url.pathname.endsWith("/email/routing/rules") ||
        url.pathname.endsWith("/workers/domains")
      ) {
        return jsonResponse(
          { success: false, errors: [{ code: 9109, message: "Forbidden" }], result: null },
          403,
        );
      }
      return jsonResponse({ success: true, result: [] });
    });

    const cf = await createClient("tok", { accountId: "acc-1", fetchImpl: fetchMock });
    const checks = await checkToken(cf, "zone-1");

    const failed = checks.filter((c) => !c.ok);
    expect(failed).toHaveLength(2);
    expect(failed.map((c) => c.name)).toEqual([
      "Account · Workers Routes · Edit",
      "Zone · Email Routing Rules · Edit",
    ]);
    expect(failed.every((c) => !c.optional)).toBe(true);
    expect(checks.every((c) => c.why.length > 0)).toBe(true);
  });

  it("reports 403 on /user and /subscriptions as optional and not required failures", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/client/v4/user" || url.pathname.endsWith("/subscriptions")) {
        return jsonResponse(
          { success: false, errors: [{ code: 9109, message: "Forbidden" }], result: null },
          403,
        );
      }
      return jsonResponse({ success: true, result: {} });
    });

    const cf = await createClient("tok", { accountId: "acc-1", fetchImpl: fetchMock });
    const checks = await checkToken(cf, "zone-1");

    const requiredFailed = checks.filter((c) => !c.optional && !c.ok);
    expect(requiredFailed).toEqual([]);

    const userCheck = checks.find((c) => c.name.includes("User Details"));
    expect(userCheck).toBeDefined();
    expect(userCheck?.ok).toBe(false);
    expect(userCheck?.optional).toBe(true);

    const billingCheck = checks.find((c) => c.name.includes("Billing"));
    expect(billingCheck).toBeDefined();
    expect(billingCheck?.ok).toBe(false);
    expect(billingCheck?.optional).toBe(true);
  });

  it("skips the 3 zone-scoped probes when zoneId is omitted", async () => {
    const calledPaths: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      calledPaths.push(url.pathname + url.search);
      return jsonResponse({ success: true, result: [] });
    });

    const cf = await createClient("tok", { accountId: "acc-1", fetchImpl: fetchMock });
    const checks = await checkToken(cf);

    expect(calledPaths.some((p) => p.includes("/dns_records"))).toBe(false);
    expect(calledPaths.some((p) => p.includes("/email/routing"))).toBe(false);
    expect(calledPaths.some((p) => p.includes("/zones?per_page=1"))).toBe(true);
    // 5 required account/zone-list probes + 3 optional probes = 8
    expect(checks).toHaveLength(8);
    expect(checks.every((c) => c.ok)).toBe(true);
  });
});

describe("tokenTemplateUrl", () => {
  it("decodes to valid JSON containing workers_scripts edit and expected query params", () => {
    const rawUrl = tokenTemplateUrl();
    const url = new URL(rawUrl);

    expect(url.origin + url.pathname).toBe("https://dash.cloudflare.com/profile/api-tokens");
    expect(url.searchParams.get("accountId")).toBe("*");
    expect(url.searchParams.get("zoneId")).toBe("all");
    expect(url.searchParams.get("name")).toBe("slopmail");

    const keysParam = url.searchParams.get("permissionGroupKeys");
    expect(keysParam).toBeTruthy();

    const parsed = JSON.parse(keysParam!) as { key: string; type: string }[];
    expect(parsed).toContainEqual({ key: "workers_scripts", type: "edit" });
    expect(parsed).toContainEqual({ key: "d1", type: "edit" });
    expect(parsed).toContainEqual({ key: "workers_r2", type: "edit" });
    expect(parsed).toContainEqual({ key: "workers_routes", type: "edit" });
    expect(parsed).toContainEqual({ key: "zone", type: "read" });
    expect(parsed).toContainEqual({ key: "dns", type: "edit" });
    expect(parsed).toContainEqual({ key: "zone_settings", type: "edit" });
    expect(parsed).toContainEqual({ key: "billing", type: "read" });
    expect(parsed).toContainEqual({ key: "email_routing_rule", type: "edit" });
    expect(parsed).toContainEqual({ key: "user_details", type: "read" });
    expect(parsed).toContainEqual({ key: "account_api_tokens", type: "edit" });
  });
});
