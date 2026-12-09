import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageReport } from "../src/api/types";

const ep = vi.hoisted(() => ({ usage: vi.fn(), refreshUsage: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);

import UsagePanel from "../src/components/UsagePanel.vue";

const report = (o: Partial<UsageReport> = {}): UsageReport => ({
  items: [
    { id: "ai_neurons", label: "Workers AI", used: 9500, limit: 10000, unit: "count", period: "day", scope: "account", note: "neurons" },
    { id: "spam_checks", label: "Spam checks", used: 12, limit: 1111, unit: "count", period: "day", scope: "install", estimate: true, note: "about 9 neurons each" },
    { id: "r2_storage", label: "R2 storage", used: 2_500_000_000, limit: 10_000_000_000, unit: "bytes", period: "now", scope: "account" },
  ],
  account: "ok",
  accountError: null,
  fetchedAt: Date.UTC(2026, 11, 9, 14),
  dayResetsAt: Date.UTC(2026, 11, 10),
  cliCommand: "npx slopmail@latest example.test",
  ...o,
});

beforeEach(() => vi.clearAllMocks());

describe("UsagePanel", () => {
  it("shows a meter per allowance, flagging ones nearly used up", async () => {
    ep.usage.mockResolvedValue(report());
    const w = mount(UsagePanel);
    await flushPromises();
    const ai = w.get('[data-usage="ai_neurons"]');
    expect(ai.text()).toContain("95%");
    expect(ai.text()).toContain("9,500 of 10,000 today");
    expect(ai.text()).toContain("whole Cloudflare account");
    expect(ai.find(".pct").classes()).toContain("high");
    expect(ai.get('[role="meter"]').attributes("aria-valuetext")).toBe("9,500 of 10,000");
    const r2 = w.get('[data-usage="r2_storage"]');
    expect(r2.text()).toContain("2.5 GB of 10 GB stored");
    expect(r2.find(".pct").classes()).not.toContain("high");
    expect(w.find('[data-usage="spam_checks"]').exists()).toBe(false);
    expect(w.text()).toContain("Spam checks today on this domain: 12");
    expect(w.find("pre").exists()).toBe(false);
  });

  it("explains how to see the whole account when the token can't read analytics", async () => {
    ep.usage.mockResolvedValue(
      report({
        account: "no_permission",
        items: [{ id: "ai_neurons", label: "Workers AI", used: 108, limit: 10000, unit: "count", period: "day", scope: "install", estimate: true }],
      }),
    );
    const w = mount(UsagePanel);
    await flushPromises();
    expect(w.get('[data-usage="ai_neurons"]').text()).toContain("About 108 of 10,000 today · this domain only");
    expect(w.get("pre").text()).toBe("npx slopmail@latest example.test");
  });

  it("Refresh asks the server to read the numbers again", async () => {
    ep.usage.mockResolvedValue(report());
    ep.refreshUsage.mockResolvedValue(report({ items: [] }));
    const w = mount(UsagePanel);
    await flushPromises();
    await w.get("button").trigger("click");
    await flushPromises();
    expect(ep.refreshUsage).toHaveBeenCalledOnce();
    expect(w.findAll("[data-usage]")).toHaveLength(0);
  });

  it("says so when it can't load", async () => {
    ep.usage.mockRejectedValue(new Error("x"));
    const w = mount(UsagePanel);
    await flushPromises();
    expect(w.get('[role="alert"]').text()).toBe("Could not load usage.");
  });
});
