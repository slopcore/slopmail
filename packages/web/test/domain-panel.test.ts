import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainReport } from "../src/api/types";

const ep = vi.hoisted(() => ({ domainChecks: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);

import DomainPanel from "../src/components/DomainPanel.vue";

const report = (o: Partial<DomainReport> = {}): DomainReport => ({
  domain: "example.test",
  sendingEnabled: true,
  checkedAt: Date.UTC(2026, 11, 11, 12),
  checks: [
    { id: "mx", label: "MX", about: "Where mail goes.", status: "pass", summary: "Mail goes to Cloudflare.", found: ["MX 10 route1.mx.cloudflare.net"], fix: null },
    {
      id: "dmarc",
      label: "DMARC",
      about: "Policy.",
      status: "fail",
      summary: "No DMARC record.",
      found: [],
      fix: { steps: ["Open DNS.", "Add:"], records: [{ type: "TXT", name: "_dmarc.example.test", value: "v=DMARC1; p=none" }] },
    },
    {
      id: "mta_sts",
      label: "MTA-STS",
      about: "Encryption.",
      status: "info",
      summary: "Optional.",
      found: [],
      fix: { steps: ["Make a Worker:", { code: "export default {}" }], records: [] },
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
});
