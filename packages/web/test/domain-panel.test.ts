import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainReport } from "../src/api/types";

const ep = vi.hoisted(() => ({ domainChecks: vi.fn(), fixDomain: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);
const pk = vi.hoisted(() => ({ assertPasskey: vi.fn() }));
vi.mock("../src/auth/passkey", () => pk);

import DomainPanel from "../src/components/DomainPanel.vue";

const report = (o: Partial<DomainReport> = {}): DomainReport => ({
  domain: "example.test",
  sendingEnabled: true,
  canFix: false,
  checkedAt: Date.UTC(2026, 11, 11, 12),
  checks: [
    { id: "mx", label: "MX", about: "Where mail goes.", status: "pass", summary: "Mail goes to Cloudflare.", found: ["MX 10 route1.mx.cloudflare.net"], fix: null, autoFix: false },
    {
      id: "dmarc",
      label: "DMARC",
      about: "Policy.",
      status: "fail",
      summary: "No DMARC record.",
      found: [],
      fix: { steps: ["Open DNS.", "Add:"], records: [{ type: "TXT", name: "_dmarc.example.test", value: "v=DMARC1; p=none", auto: true }] },
      autoFix: false,
    },
    {
      id: "mta_sts",
      label: "MTA-STS",
      about: "Encryption.",
      status: "info",
      summary: "Optional.",
      found: [],
      fix: { steps: ["Make a Worker:", { code: "export default {}" }], records: [] },
      autoFix: false,
    },
  ],
  ...o,
});

beforeEach(() => vi.clearAllMocks());

describe("DomainPanel", () => {
  it("shows each check's status and opens the fix for failures", async () => {
    ep.domainChecks.mockResolvedValue(report());
    const w = mount(DomainPanel);
    await flushPromises();
    expect(w.text()).toContain("example.test");
    expect(w.get(".headline").text()).toBe("1 problem to fix.");
    expect(w.get('[data-check="mx"] .badge').text()).toContain("Pass");
    expect(w.find('[data-check="mx"] .fix').exists()).toBe(false);
    const dmarc = w.get('[data-check="dmarc"]');
    expect(dmarc.get(".badge").text()).toContain("Fail");
    expect(dmarc.get("details.fix").attributes("open")).toBeDefined();
    expect(dmarc.text()).toContain("_dmarc.example.test");
    expect(dmarc.text()).toContain("v=DMARC1; p=none");
    const sts = w.get('[data-check="mta_sts"]');
    expect(sts.get(".badge").text()).toContain("Optional");
    expect(sts.get("details.fix").attributes("open")).toBeUndefined();
    expect(sts.get("pre").text()).toBe("export default {}");
  });

  it("copies a record value", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    ep.domainChecks.mockResolvedValue(report());
    const w = mount(DomainPanel);
    await flushPromises();
    await w.get('[data-check="dmarc"] button[aria-label="Copy content"]').trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith("v=DMARC1; p=none");
    expect(w.get('[data-check="dmarc"] button[aria-label="Copy content"]').text()).toBe("Copied");
  });

  it("says when everything is fine, and checks again on request", async () => {
    ep.domainChecks.mockResolvedValue(report({ checks: [report().checks[0]!] }));
    const w = mount(DomainPanel);
    await flushPromises();
    expect(w.get(".headline").text()).toBe("Everything that matters is set up.");
    await w.get("section > button").trigger("click");
    await flushPromises();
    expect(ep.domainChecks).toHaveBeenCalledTimes(2);
  });

  it("shows an error when the check fails", async () => {
    ep.domainChecks.mockRejectedValue(new Error("x"));
    const w = mount(DomainPanel);
    await flushPromises();
    expect(w.get('[role="alert"]').text()).toBe("Could not check the domain.");
  });

  it("without a DNS token, explains how to turn on one-click fixes and shows no Fix buttons", async () => {
    ep.domainChecks.mockResolvedValue(report());
    const w = mount(DomainPanel);
    await flushPromises();
    expect(w.get(".setup").text()).toContain("npx slopmail@latest example.test");
    expect(w.findAll(".fix-one")).toHaveLength(0);
  });

  it("fixes a check after a passkey check, then stops offering it", async () => {
    const r = report({ canFix: true });
    r.checks[1]!.autoFix = true;
    ep.domainChecks.mockResolvedValue(r);
    pk.assertPasskey.mockResolvedValue({ ok: true, proof: { challengeId: "c", response: {} } });
    ep.fixDomain.mockResolvedValue({ applied: [{ id: "dmarc", changes: ["Added TXT _dmarc.example.test v=DMARC1; p=none"] }], errors: [] });
    const w = mount(DomainPanel);
    await flushPromises();
    expect(w.find(".setup").exists()).toBe(false);
    expect(w.find(".fix-all").exists()).toBe(false); // only one fixable problem
    await w.get('[data-check="dmarc"] .fix-one button').trigger("click");
    await flushPromises();
    expect(ep.fixDomain).toHaveBeenCalledWith(["dmarc"], { challengeId: "c", response: {} });
    expect(w.get(".fix-result").text()).toContain("DMARC: done.");
    expect(w.find('[data-check="dmarc"] .fix-one').exists()).toBe(false);
    expect(w.get('[data-check="dmarc"]').text()).toContain("Waiting for DNS");
  });

  it("offers Fix all for several problems and changes nothing if the passkey is cancelled", async () => {
    const r = report({ canFix: true });
    r.checks[0] = { ...r.checks[1]!, id: "spf", label: "SPF", status: "warn", autoFix: true };
    r.checks[1]!.autoFix = true;
    ep.domainChecks.mockResolvedValue(r);
    pk.assertPasskey.mockResolvedValue({ ok: false, reason: "cancelled" });
    const w = mount(DomainPanel);
    await flushPromises();
    expect(w.get(".fix-all button").text()).toBe("Fix all 2");
    await w.get(".fix-all button").trigger("click");
    await flushPromises();
    expect(ep.fixDomain).not.toHaveBeenCalled();
    expect(w.get(".fix-result").text()).toContain("needs a passkey");
  });
});
