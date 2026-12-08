// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

const ep = vi.hoisted(() => ({
  spamSenders: vi.fn(),
  trustedRecipients: vi.fn(),
  forgetSpamSender: vi.fn(async () => ({ ok: true })),
  removeTrusted: vi.fn(async () => ({ ok: true })),
  allowAddress: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../src/api/endpoints", () => ep);

import SpamKnowledge from "../src/components/SpamKnowledge.vue";

describe("SpamKnowledge", () => {
  it("shows what is known about senders and lets it be corrected", async () => {
    ep.spamSenders.mockResolvedValue({ senders: [{ address: "a@x.test", received: 4, markedSpam: 2, markedNotSpam: 0 }], next: null });
    ep.trustedRecipients.mockResolvedValueOnce({ addresses: ["b@x.test"], next: "b@x.test" }).mockResolvedValue({ addresses: ["c@x.test"], next: null });
    const w = mount(SpamKnowledge);
    await flushPromises();
    expect(w.text()).toContain("Spam 2 · Not spam 0 · Received 4");

    await w.findAll("button").find((b) => b.text() === "Load more people")!.trigger("click");
    await flushPromises();
    expect(ep.trustedRecipients).toHaveBeenLastCalledWith("b@x.test");
    expect(w.get('[data-list="trusted"]').text()).toContain("c@x.test");

    await w.get('button[aria-label="Always allow a@x.test"]').trigger("click");
    await flushPromises();
    expect(ep.allowAddress).toHaveBeenCalledWith("a@x.test");
    expect(w.emitted("allowed")).toHaveLength(1);

    await w.get('button[aria-label="Forget marks for a@x.test"]').trigger("click");
    await w.get('button[aria-label="Stop trusting b@x.test"]').trigger("click");
    await flushPromises();
    expect(ep.forgetSpamSender).toHaveBeenCalledWith("a@x.test");
    expect(ep.removeTrusted).toHaveBeenCalledWith("b@x.test");
    expect(w.text()).not.toContain("a@x.test");
    expect(w.text()).not.toContain("b@x.test");
  });
});
