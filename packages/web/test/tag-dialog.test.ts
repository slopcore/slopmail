import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ep = vi.hoisted(() => ({
  createTag: vi.fn(),
  senderTagList: vi.fn(),
  addSenderTag: vi.fn(),
  removeSenderTag: vi.fn(),
}));
vi.mock("../src/api/endpoints", () => ep);

import TagDialog from "../src/components/TagDialog.vue";
import { senderTags } from "../src/mail/senderTags";

const tags = [
  { id: "g1", name: "Friends", color: null },
  { id: "g2", name: "Bills", color: null },
];
const stubs = { "router-link": { template: "<a><slot /></a>" } };
const mountDialog = async (sender: string | null, selected: string[] = []) => {
  const w = mount(TagDialog, { props: { tags, selected: new Set(selected), failed: false, sender }, global: { stubs } });
  await flushPromises();
  return w;
};
const tick = async (w: Awaited<ReturnType<typeof mountDialog>>, id: string, on: boolean) => {
  await w.get(`input[value="${id}"]`).setValue(on);
  await flushPromises();
};

beforeEach(() => {
  for (const f of Object.values(ep)) f.mockReset();
  senderTags.value = [];
  ep.senderTagList.mockResolvedValue({ rules: [] });
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
});

describe("TagDialog sender offer", () => {
  it("after ticking a tag, offers to always tag mail from the sender, and says what it did", async () => {
    ep.addSenderTag.mockResolvedValue({ affected: 0 });
    const w = await mountDialog("bob@example.com");
    expect(w.find("[data-offer]").exists()).toBe(false);
    await tick(w, "g1", true);
    expect(w.emitted("add")).toEqual([["g1"]]);
    expect(w.get("[data-offer]").text()).toContain("Always tag mail from bob@example.com as Friends?");
    await w.get('button[data-action="sender-tag"]').trigger("click");
    await flushPromises();
    expect(ep.addSenderTag).toHaveBeenCalledWith("bob@example.com", "g1");
    expect(w.get("[data-offer]").text()).toBe("New mail from bob@example.com will be tagged Friends.");
  });

  it("offers to stop when a tag with a rule is unticked", async () => {
    ep.senderTagList.mockResolvedValue({ rules: [{ address: "bob@example.com", tagId: "g2", createdAt: 1 }] });
    ep.removeSenderTag.mockResolvedValue({ ok: true });
    const w = await mountDialog("bob@example.com", ["g2"]);
    await tick(w, "g2", false);
    expect(w.get("[data-offer]").text()).toContain("Stop tagging mail from bob@example.com as Bills?");
    await w.get('button[data-action="sender-tag"]').trigger("click");
    await flushPromises();
    expect(ep.removeSenderTag).toHaveBeenCalledWith("bob@example.com", "g2");
    expect(w.get("[data-offer]").text()).toContain("won't be tagged Bills any more");
  });

  it("doesn't offer what is already set, or without a sender", async () => {
    ep.senderTagList.mockResolvedValue({ rules: [{ address: "bob@example.com", tagId: "g1", createdAt: 1 }] });
    const w = await mountDialog("bob@example.com");
    await tick(w, "g1", true);
    expect(w.find("[data-offer]").exists()).toBe(false);
    const none = await mountDialog(null);
    await tick(none, "g2", true);
    expect(none.find("[data-offer]").exists()).toBe(false);
    expect(ep.senderTagList).toHaveBeenCalledTimes(1);
  });

  it("keeps the offer open with an error when saving fails", async () => {
    ep.addSenderTag.mockRejectedValue(new Error("down"));
    const w = await mountDialog("bob@example.com");
    await tick(w, "g1", true);
    await w.get('button[data-action="sender-tag"]').trigger("click");
    await flushPromises();
    expect(w.get("[data-offer]").text()).toContain("That didn't work");
    expect(w.find('button[data-action="sender-tag"]').exists()).toBe(true);
  });
});
