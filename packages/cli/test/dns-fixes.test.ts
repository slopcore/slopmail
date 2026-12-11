import { describe, expect, it } from "vitest";
import { CfError, type CfClient } from "../src/cf/client.js";
import type { Install } from "../src/cf/workers.js";
import { dnsTokenName, enableDnsFixes, revokeDnsTokens, turnOnDnsFixes } from "../src/flows/dnsFixes.js";
import type { Deps } from "../src/flows/install.js";
import type { Ui } from "../src/ui.js";

const install = (over: Partial<Install> = {}): Install => ({
  domain: "example.com",
  worker: "slopmail-example-com",
  version: "1.0.0",
  hostname: "mail.example.com",
  d1Id: "d1",
  r2Bucket: "r2",
  hasResendKey: false,
  hasAi: true,
  vars: {},
  ...over,
});

function setup(opts: { canMint?: boolean; confirm?: boolean[]; tokens?: { id: string; name: string }[]; secretFails?: boolean } = {}) {
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const notes: string[] = [];
  const confirms: string[] = [];
  const answers = [...(opts.confirm ?? [true])];
  const ui = {
    note: (m: string, t?: string) => void notes.push(`${t ?? ""}: ${m}`),
    confirm: async (m: string) => {
      confirms.push(m);
      return answers.shift() ?? true;
    },
    spinner: () => ({ start() {}, stop() {} }),
    cancelled: () => false,
  } as unknown as Ui;
  const cf: CfClient = {
    accountId: "acc-1",
    request: async <T,>(method: string, path: string, o?: { body?: unknown; query?: Record<string, string | number> }) => {
      requests.push({ method, path, body: o?.body });
      if (path.endsWith("/tokens/permission_groups")) {
        if (!opts.canMint) throw new CfError("Unauthorized", 403, [9109], path);
        return [{ id: "pg-dns", name: "DNS Write" }].filter((g) => g.name === o?.query?.name) as T;
      }
      if (path === "/zones") return [{ id: "zone-1", name: "example.com" }] as T;
      if (method === "POST" && path.endsWith("/tokens")) return { id: "tok-new", value: "dns-token" } as T;
      if (method === "PUT" && path.endsWith("/secrets") && opts.secretFails) throw new CfError("boom dns-token", 500, [], path);
      return {} as T;
    },
    paginate: async <T,>(path: string) => {
      requests.push({ method: "GET", path });
      return (opts.tokens ?? []) as T[];
    },
  } as unknown as CfClient;
  const deps = { ui, cf, token: "cli-token" } as unknown as Deps;
  return { deps, requests, notes, confirms };
}

describe("one-click DNS fixes", () => {
  it("asks, then stores a token limited to DNS Write on this zone, zone id first", async () => {
    const s = setup({ canMint: true, tokens: [{ id: "old", name: dnsTokenName("example.com") }, { id: "other", name: "slopmail-updates example.com" }] });
    const i = install();
    expect(await enableDnsFixes(s.deps, i)).toBe("enabled");
    expect(s.confirms).toEqual(["Let the web app fix DNS records for example.com?"]);
    const post = s.requests.find((r) => r.method === "POST")!;
    expect(post.body).toEqual({
      name: "slopmail-dns example.com",
      policies: [{ effect: "allow", resources: { "com.cloudflare.api.account.zone.zone-1": "*" }, permission_groups: [{ id: "pg-dns" }] }],
    });
    // Only the old DNS token is replaced, never the update token.
    expect(s.requests.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual(["/accounts/acc-1/tokens/old"]);
    const secrets = s.requests.filter((r) => r.method === "PUT").map((r) => (r.body as { name: string }).name);
    expect(secrets).toEqual(["CF_ZONE_ID", "CF_DNS_TOKEN"]);
    expect(i.dnsFixes).toBe(true);
  });

  it("does nothing, and asks nothing, when the CLI's token can't create tokens", async () => {
    const s = setup({ canMint: false });
    expect(await enableDnsFixes(s.deps, install())).toBe("unavailable");
    expect(s.confirms).toEqual([]);
  });

  it("creates nothing when declined", async () => {
    const s = setup({ canMint: true, confirm: [false] });
    expect(await enableDnsFixes(s.deps, install())).toBe("declined");
    expect(s.requests.some((r) => r.method === "POST")).toBe(false);
  });

  it("deletes the new token if saving it fails, and doesn't print the token", async () => {
    const s = setup({ canMint: true, secretFails: true });
    await turnOnDnsFixes(s.deps, install());
    expect(s.requests.at(-1)).toMatchObject({ method: "DELETE", path: "/accounts/acc-1/tokens/tok-new" });
    expect(s.notes.join("\n")).toContain("Couldn't turn on one-click DNS fixes");
    expect(s.notes.join("\n")).not.toContain("dns-token");
  });

  it("asks once per domain per run and skips installs that already have it", async () => {
    const s = setup({ canMint: true, confirm: [false, false] });
    await turnOnDnsFixes(s.deps, install());
    await turnOnDnsFixes(s.deps, install());
    await turnOnDnsFixes(s.deps, install({ domain: "other.com", dnsFixes: true }));
    expect(s.confirms).toHaveLength(1);
  });

  it("revokes only its own tokens", async () => {
    const s = setup({ tokens: [{ id: "a", name: "slopmail-dns example.com" }, { id: "b", name: "slopmail-dns other.com" }] });
    expect(await revokeDnsTokens(s.deps.cf, "example.com")).toBe(true);
    expect(s.requests.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual(["/accounts/acc-1/tokens/a"]);
  });
});
