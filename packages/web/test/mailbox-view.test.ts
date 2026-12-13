import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import type { ThreadSummary } from "../src/api/types";

const ep = vi.hoisted(() => ({
  threads: vi.fn(),
  thread: vi.fn(),
  patchMessages: vi.fn(),
  tags: vi.fn(),
  addresses: vi.fn(),
  setAddressRule: vi.fn(),
  reviewAddress: vi.fn(),
  createTag: vi.fn(),
  tagMessages: vi.fn(),
  notSpam: vi.fn(),
  undoNotSpam: vi.fn(),
  markSpam: vi.fn(),
  allowSenders: vi.fn(),
  senderTagList: vi.fn(),
  addSenderTag: vi.fn(),
}));
vi.mock("../src/api/endpoints", () => ep);

import { rowDrag } from "../src/mail/drag";
import { folderCounts } from "../src/mail/sync";
import { messagesTagged } from "../src/mail/events";
import { toast } from "../src/mail/toast";
import MailboxView from "../src/views/MailboxView.vue";
import RuleDialog from "../src/components/RuleDialog.vue";
import { ApiError } from "../src/api/client";

const ios: IO[] = [];
class IO {
  observed = new Set<Element>();
  constructor(public cb: (e: { isIntersecting: boolean }[]) => void) {
    ios.push(this);
  }
  observe(el: Element) {
    this.observed.add(el);
  }
  unobserve(el: Element) {
    this.observed.delete(el);
  }
  disconnect() {
    this.observed.clear();
  }
  fire(isIntersecting: boolean) {
    this.cb([{ isIntersecting }]);
  }
}
vi.stubGlobal("IntersectionObserver", IO);

const row = (over: Partial<ThreadSummary> = {}): ThreadSummary => ({
  threadId: "t1", latestId: "m1", latestAt: Date.now(), subject: "Your order", participants: ["Shop"], snippet: "shipped",
  count: 2, unread: 1, recipientLocal: "shop", newAddress: false, tagIds: [], hasAttachments: false, spamScore: null, ...over,
});

const blank = defineComponent({ render: () => h("div") });
async function mountView(view = "inbox", path?: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/view/:view", component: MailboxView, children: [{ path: "thread/:id", components: { reader: blank } }] },
      { path: "/thread/:id", component: blank },
    ],
  });
  await router.push(path ?? `/view/${view}`);
  await router.isReady();
  const w = mount(MailboxView, { global: { plugins: [router] } });
  await flushPromises();
  return { w, router };
}

beforeEach(() => {
  ios.length = 0;
  for (const f of Object.values(ep)) f.mockReset();
  ep.tags.mockResolvedValue({ tags: [{ id: "tg1", name: "Receipts", color: null }] });
  ep.addresses.mockResolvedValue({ addresses: [], nextCursor: null });
  ep.threads.mockResolvedValue({ threads: [row()], nextCursor: null });
  ep.senderTagList.mockResolvedValue({ rules: [] });
  folderCounts.value = { inbox: 0, all: 0, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} };
});

describe("MailboxView", () => {
  it("renders rows as sender and subject, without the snippet or recipient", async () => {
    const { w } = await mountView();
    const row = w.get(".row").text();
    expect(row).toContain("Shop");
    expect(row).toContain("Your order");
    expect(row).not.toContain("to: shop@");
    expect(ep.threads).toHaveBeenCalledWith("inbox", undefined);
  });

  it("shows an inline message for an unknown folder", async () => {
    ep.threads.mockRejectedValue(new ApiError(400, "bad_view"));
    const { w } = await mountView("bogus");
    expect(w.text()).toContain("Unknown folder");
  });

  it("archives whole threads: fetches the thread then patches all message ids", async () => {
    ep.thread.mockResolvedValue({ messages: [{ id: "m1" }, { id: "m0" }] });
    ep.patchMessages.mockResolvedValue({ updated: 2 });
    const { w } = await mountView();
    await w.get('input[type="checkbox"]').setValue(true);
    await w.get('button[data-action="archive"]').trigger("click");
    await flushPromises();
    expect(ep.thread).toHaveBeenCalledWith("t1", { trash: false });
    expect(ep.patchMessages).toHaveBeenCalledWith(["m1", "m0"], { archived: true });
  });

  it("offers undo that unarchives only the messages the action archived", async () => {
    ep.thread.mockResolvedValue({ messages: [{ id: "m1", archived: false }, { id: "m0", archived: true }] });
    ep.patchMessages.mockResolvedValue({ updated: 2 });
    const { w } = await mountView();
    await w.get('input[type="checkbox"]').setValue(true);
    await w.get('button[data-action="archive"]').trigger("click");
    await flushPromises();
    expect(toast.value?.message).toBe("Archived");
    await toast.value!.undo!();
    expect(ep.patchMessages).toHaveBeenLastCalledWith(["m1"], { archived: false });
  });

  it("a row dropped on a folder or tag acts on that row, with undo", async () => {
    ep.thread.mockResolvedValue({ messages: [{ id: "m1", tagIds: [] }, { id: "m0", tagIds: ["g1"] }] });
    ep.tagMessages.mockResolvedValue({ ok: true });
    const { w } = await mountView();
    await w.get(".row").trigger("dragstart");
    expect(rowDrag.value!.accepts("inbox")).toBe(false); // already there
    expect(rowDrag.value!.accepts("trash")).toBe(true);
    rowDrag.value!.drop("tag:g1");
    await flushPromises();
    expect(ep.tagMessages).toHaveBeenCalledWith(["m1", "m0"], ["g1"]);
    expect(messagesTagged.value).toMatchObject({ ids: ["m1", "m0"], add: ["g1"], remove: [] });
    await toast.value!.undo!();
    expect(ep.tagMessages).toHaveBeenLastCalledWith(["m1"], undefined, ["g1"]);
    expect(messagesTagged.value).toMatchObject({ ids: ["m1"], add: [], remove: ["g1"] });
  });

  it("tagging one sender's row offers to always tag their mail", async () => {
    ep.threads.mockResolvedValue({ threads: [row({ sender: { name: "Shop", address: "Orders@Shop.com" } })], nextCursor: null });
    ep.thread.mockResolvedValue({ messages: [{ id: "m1", tagIds: [] }] });
    ep.tagMessages.mockResolvedValue({ ok: true });
    ep.addSenderTag.mockResolvedValue({ affected: 0 });
    const { w } = await mountView();
    await w.get(".row").trigger("dragstart");
    rowDrag.value!.drop("tag:tg1");
    await flushPromises();
    expect(toast.value?.message).toBe("Tag added. Always tag mail from orders@shop.com?");
    expect(toast.value?.undo).toBeTypeOf("function");
    expect(await toast.value!.action!.run()).toBe("New mail from orders@shop.com will be tagged Receipts");
    expect(ep.addSenderTag).toHaveBeenCalledWith("orders@shop.com", "tg1");
  });

  it("doesn't offer it again for a sender that already has the rule", async () => {
    ep.threads.mockResolvedValue({ threads: [row({ sender: { name: "Shop", address: "orders@shop.com" } })], nextCursor: null });
    ep.senderTagList.mockResolvedValue({ rules: [{ address: "orders@shop.com", tagId: "tg1", createdAt: 1 }] });
    ep.thread.mockResolvedValue({ messages: [{ id: "m1", tagIds: [] }] });
    ep.tagMessages.mockResolvedValue({ ok: true });
    const { w } = await mountView();
    await w.get(".row").trigger("dragstart");
    rowDrag.value!.drop("tag:tg1");
    await flushPromises();
    expect(toast.value?.message).toBe("Tag added");
    expect(toast.value?.action).toBeUndefined();
  });

  it.each([
    ["archive", "Archived"],
    ["tag:g1", "Tag added"],
  ] as const)("dragging from Spam onto %s rescues the mail first, and undo puts it back in Spam", async (target, message) => {
    ep.threads.mockResolvedValue({ threads: [row({ spamScore: 0.9 })], nextCursor: null });
    ep.thread.mockResolvedValue({ messages: [{ id: "m1", direction: "in", tagIds: [] }] });
    for (const f of [ep.notSpam, ep.undoNotSpam, ep.patchMessages, ep.tagMessages]) f.mockClear().mockResolvedValue({ updated: 1 });
    const { w } = await mountView("spam");
    await w.get(".row").trigger("dragstart");
    expect(rowDrag.value!.accepts(target)).toBe(true);
    rowDrag.value!.drop(target);
    await flushPromises();
    expect(ep.notSpam).not.toHaveBeenCalled(); // waits for the dialog
    await w.get('dialog.release input[name="allow"]').setValue(false);
    await w.get("dialog.release form").trigger("submit");
    await flushPromises();
    expect(ep.notSpam).toHaveBeenCalledWith(["m1"]);
    if (target === "archive") expect(ep.patchMessages).toHaveBeenCalledWith(["m1"], { archived: true });
    else expect(ep.tagMessages).toHaveBeenCalledWith(["m1"], ["g1"]);
    expect(toast.value?.message).toBe(message);
    await toast.value!.undo!();
    if (target !== "archive") expect(ep.tagMessages).toHaveBeenLastCalledWith(["m1"], undefined, ["g1"]);
    expect(ep.undoNotSpam).toHaveBeenCalledWith(["m1"]);
  });

  it("dragging from Spam can allow the sender and rescue their other mail, all undone together", async () => {
    ep.threads.mockResolvedValue({ threads: [row({ spamScore: 0.9 })], nextCursor: null });
    ep.thread.mockResolvedValue({ messages: [{ id: "m1", direction: "in", tagIds: [] }] });
    for (const f of [ep.notSpam, ep.undoNotSpam]) f.mockClear().mockResolvedValue({ updated: 1 });
    ep.allowSenders.mockClear().mockResolvedValue({ updated: 2, allowed: ["a@x.test"], moved: ["m1", "m9"], added: ["a@x.test"] });
    const { w } = await mountView("spam");
    await w.get(".row").trigger("dragstart");
    rowDrag.value!.drop("inbox");
    await flushPromises();
    expect(w.get("dialog.release").text()).toContain("Shop");
    expect((w.get('dialog.release input[name="allow"]').element as HTMLInputElement).checked).toBe(true);
    await w.get("dialog.release form").trigger("submit");
    await flushPromises();
    expect(ep.allowSenders).toHaveBeenCalledWith(["m1"], true);
    expect(ep.notSpam).not.toHaveBeenCalled();
    await toast.value!.undo!();
    expect(ep.undoNotSpam).toHaveBeenCalledWith(["m1", "m9"], ["a@x.test"]);
  });

  it("cancelling the release dialog moves nothing", async () => {
    ep.threads.mockResolvedValue({ threads: [row()], nextCursor: null });
    for (const f of [ep.notSpam, ep.allowSenders, ep.thread]) f.mockClear();
    const { w } = await mountView("spam");
    await w.get(".row").trigger("dragstart");
    rowDrag.value!.drop("inbox");
    await flushPromises();
    await w.get('[data-action="release-cancel"]').trigger("click");
    expect(w.find("dialog.release").exists()).toBe(false);
    expect(ep.thread).not.toHaveBeenCalled();
  });

  it("dropping tagged mail on Inbox takes its tags off and un-archives it; undo puts both back", async () => {
    ep.thread.mockResolvedValue({
      messages: [
        { id: "m1", direction: "in", archived: true, read: true, tagIds: ["tg1", "tg2"] },
        { id: "m2", direction: "in", archived: false, read: true, tagIds: ["tg1"] },
        { id: "m3", direction: "in", archived: false, read: true, tagIds: [] },
      ],
    });
    ep.patchMessages.mockResolvedValue({ updated: 3 });
    ep.tagMessages.mockResolvedValue({ ok: true });
    const { w } = await mountView(encodeURIComponent("tag:tg1"));
    await w.get(".row").trigger("dragstart");
    expect(rowDrag.value!.accepts("inbox")).toBe(true);
    rowDrag.value!.drop("inbox");
    await flushPromises();
    expect(ep.patchMessages).toHaveBeenCalledWith(["m1", "m2", "m3"], { archived: false });
    expect(ep.tagMessages).toHaveBeenCalledWith(["m1", "m2"], undefined, ["tg1"]);
    expect(ep.tagMessages).toHaveBeenCalledWith(["m1"], undefined, ["tg2"]);
    expect(toast.value?.message).toBe("Moved to inbox");
    ep.tagMessages.mockClear();
    ep.patchMessages.mockClear();
    await toast.value!.undo!();
    expect(ep.tagMessages).toHaveBeenCalledWith(["m1", "m2"], ["tg1"]);
    expect(ep.tagMessages).toHaveBeenCalledWith(["m1"], ["tg2"]);
    expect(ep.patchMessages).toHaveBeenCalledWith(["m1"], { archived: true });
  });

  it("All Mail lists the 'all' view under its own title", async () => {
    const { w } = await mountView("all");
    expect(ep.threads).toHaveBeenCalledWith("all", undefined);
    expect(w.text()).toContain("All Mail");
  });

  it("uses trash=1 when acting in the trash view", async () => {
    ep.thread.mockResolvedValue({ messages: [{ id: "m1" }] });
    ep.patchMessages.mockResolvedValue({ updated: 1 });
    const { w } = await mountView("trash");
    await w.get('input[type="checkbox"]').setValue(true);
    await w.get('button[data-action="restore"]').trigger("click");
    await flushPromises();
    expect(ep.thread).toHaveBeenCalledWith("t1", { trash: true });
    expect(ep.patchMessages).toHaveBeenCalledWith(["m1"], { trashed: false });
  });
});

describe("MailboxView spam", () => {
  it("shows the 30-day note and spam actions without Archive", async () => {
    ep.threads.mockResolvedValue({ threads: [row({ spamScore: 0.97 })], nextCursor: null });
    const { w } = await mountView("spam");
    expect(w.text()).toContain("Spam is deleted after 30 days.");
    expect(w.find('button[data-action="not-spam"]').exists()).toBe(true);
    expect(w.find('button[data-action="allow"]').exists()).toBe(true);
    expect(w.find('button[data-action="trash"]').exists()).toBe(true);
    expect(w.find('button[data-action="archive"]').exists()).toBe(false);
    expect(w.find('button[data-action="mark-spam"]').exists()).toBe(false);
  });

  it("Not spam fetches each thread as spam, sends inbound ids and refreshes", async () => {
    ep.threads.mockResolvedValue({ threads: [row({ spamScore: 0.97 })], nextCursor: null });
    ep.thread.mockResolvedValue({ messages: [{ id: "m1", direction: "in" }, { id: "m0", direction: "out" }, { id: "m2", direction: "in" }] });
    ep.notSpam.mockResolvedValue({ updated: 2 });
    const { w } = await mountView("spam");
    await w.get('input[type="checkbox"]').setValue(true);
    ep.threads.mockResolvedValue({ threads: [], nextCursor: null });
    await w.get('button[data-action="not-spam"]').trigger("click");
    await flushPromises();
    expect(ep.thread).toHaveBeenCalledWith("t1", { spam: true });
    expect(ep.notSpam).toHaveBeenCalledWith(["m1", "m2"]);
    expect(w.findAll("li")).toHaveLength(0);
  });

  it("Always allow calls allowSenders for the inbound ids", async () => {
    ep.threads.mockResolvedValue({ threads: [row({ spamScore: 0.9 })], nextCursor: null });
    ep.thread.mockResolvedValue({ messages: [{ id: "m1", direction: "in" }] });
    ep.allowSenders.mockResolvedValue({ updated: 1, allowed: [], moved: [], added: [] });
    const { w } = await mountView("spam");
    await w.get('input[type="checkbox"]').setValue(true);
    await w.get('button[data-action="allow"]').trigger("click");
    await flushPromises();
    expect(ep.allowSenders).toHaveBeenCalledWith(["m1"], true);
  });

  it("inbox has Mark as spam, which calls markSpam", async () => {
    ep.thread.mockResolvedValue({ messages: [{ id: "m1", direction: "in" }] });
    ep.markSpam.mockResolvedValue({ updated: 1 });
    const { w } = await mountView();
    expect(w.find('button[data-action="not-spam"]').exists()).toBe(false);
    await w.get('input[type="checkbox"]').setValue(true);
    await w.get('button[data-action="mark-spam"]').trigger("click");
    await flushPromises();
    expect(ep.thread).toHaveBeenCalledWith("t1", { trash: false });
    expect(ep.markSpam).toHaveBeenCalledWith(["m1"]);
  });

  it("Mark as spam sends only the latest inbound message of each thread", async () => {
    ep.thread.mockResolvedValue({
      messages: [{ id: "m1", direction: "in" }, { id: "m2", direction: "in" }, { id: "m3", direction: "out" }],
    });
    ep.markSpam.mockResolvedValue({ updated: 1 });
    const { w } = await mountView();
    await w.get('input[type="checkbox"]').setValue(true);
    await w.get('button[data-action="mark-spam"]').trigger("click");
    await flushPromises();
    expect(ep.markSpam).toHaveBeenCalledTimes(1);
    expect(ep.markSpam).toHaveBeenCalledWith(["m2"]);
  });
});

const ids = (n: number, p: string) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i}` }));

describe("MailboxView paging and actions", () => {
  it("keeps loading while the sentinel stays intersecting", async () => {
    ep.threads
      .mockResolvedValueOnce({ threads: [row({ threadId: "a" })], nextCursor: "c1" })
      .mockResolvedValueOnce({ threads: [row({ threadId: "b" })], nextCursor: "c2" })
      .mockResolvedValueOnce({ threads: [row({ threadId: "c" })], nextCursor: null });
    const { w } = await mountView();
    expect(ep.threads).toHaveBeenCalledTimes(1);
    ios[0]!.fire(true); // one change event only
    await flushPromises();
    expect(ep.threads).toHaveBeenCalledTimes(3);
    expect(w.findAll(".row")).toHaveLength(3);
  });

  it("re-observes the new sentinel after an unknown folder", async () => {
    ep.threads.mockRejectedValueOnce(new ApiError(400, "bad_view"));
    const { w, router } = await mountView("bogus");
    expect(w.find(".sentinel").exists()).toBe(false);
    ep.threads.mockResolvedValue({ threads: [row()], nextCursor: null });
    await router.push("/view/inbox");
    await flushPromises();
    const el = w.get(".sentinel").element;
    expect(ios[0]!.observed.has(el)).toBe(true);
    expect(w.text()).toContain("Your order");
  });

  it("resets the list when the view param changes", async () => {
    const { w, router } = await mountView();
    ep.threads.mockResolvedValue({ threads: [row({ threadId: "s", subject: "Sent one" })], nextCursor: null });
    await router.push("/view/sent");
    await flushPromises();
    expect(ep.threads).toHaveBeenLastCalledWith("sent", undefined);
    expect(w.text()).toContain("Sent one");
    expect(w.text()).not.toContain("Your order");
  });

  it("shows Load older after the empty-page cap and it makes progress", async () => {
    let n = 0;
    ep.threads.mockImplementation(async () => {
      n++;
      return n < 7 ? { threads: [], nextCursor: `c${n}` } : { threads: [row({ subject: "Finally" })], nextCursor: null };
    });
    const { w } = await mountView();
    expect(ep.threads).toHaveBeenCalledTimes(5);
    const btn = w.findAll("button").find((b) => b.text() === "Load older")!;
    await btn.trigger("click");
    await flushPromises();
    expect(w.text()).toContain("Finally");
    expect(w.findAll("button").some((b) => b.text() === "Load older")).toBe(false);
  });

  it("patches every message of every selected thread", async () => {
    ep.threads.mockResolvedValue({ threads: [row({ threadId: "t1" }), row({ threadId: "t2", subject: "Two" })], nextCursor: null });
    ep.thread.mockImplementation(async (id: string) => ({ messages: ids(2, id) }));
    ep.patchMessages.mockResolvedValue({ updated: 2 });
    const { w } = await mountView();
    for (const b of w.findAll('input[type="checkbox"]')) await b.setValue(true);
    await w.get('button[data-action="trash"]').trigger("click");
    await flushPromises();
    expect(ep.patchMessages).toHaveBeenCalledWith(["t10", "t11"], { trashed: true });
    expect(ep.patchMessages).toHaveBeenCalledWith(["t20", "t21"], { trashed: true });
    expect(ep.patchMessages).toHaveBeenCalledTimes(2);
  });

  it("shift-click on a row selects the range from the last picked row instead of opening it", async () => {
    const five = ["a", "b", "c", "d", "e"].map((id) => row({ threadId: id, subject: id }));
    ep.threads.mockResolvedValue({ threads: five, nextCursor: null });
    const { w, router } = await mountView();
    const boxes = () => w.findAll<HTMLInputElement>('input[type="checkbox"]');
    await boxes()[1]!.setValue(true);
    const ev = new MouseEvent("click", { shiftKey: true, bubbles: true, cancelable: true });
    w.findAll("a.link")[3]!.element.dispatchEvent(ev);
    await flushPromises();
    expect(ev.defaultPrevented).toBe(true);
    expect(router.currentRoute.value.path).toBe("/view/inbox");
    expect(boxes().map((b) => b.element.checked)).toEqual([false, true, true, true, false]);
  });

  it("shift-click on a row after plain-clicking another row selects the whole range", async () => {
    const three = ["a", "b", "c"].map((id) => row({ threadId: id, subject: id }));
    ep.threads.mockResolvedValue({ threads: three, nextCursor: null });
    const { w, router } = await mountView();
    const boxes = () => w.findAll<HTMLInputElement>('input[type="checkbox"]');
    const links = () => w.findAll("a.link");
    links()[0]!.element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
    expect(router.currentRoute.value.path).toBe("/view/inbox/thread/a");
    const ev = new MouseEvent("click", { shiftKey: true, bubbles: true, cancelable: true });
    links()[2]!.element.dispatchEvent(ev);
    await flushPromises();
    expect(ev.defaultPrevented).toBe(true);
    expect(router.currentRoute.value.path).toBe("/view/inbox/thread/a");
    expect(boxes().map((b) => b.element.checked)).toEqual([true, true, true]);
  });

  it("repeated shift-clicks adjust the range from the original anchor", async () => {
    const five = ["a", "b", "c", "d", "e"].map((id) => row({ threadId: id, subject: id }));
    ep.threads.mockResolvedValue({ threads: five, nextCursor: null });
    const { w } = await mountView();
    const boxes = () => w.findAll<HTMLInputElement>('input[type="checkbox"]');
    const links = () => w.findAll("a.link");
    links()[1]!.element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
    links()[4]!.element.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([false, true, true, true, true]);
    links()[2]!.element.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([false, true, true, false, false]);
  });

  it("ctrl-click and meta-click toggle individual rows without navigating", async () => {
    const three = ["a", "b", "c"].map((id) => row({ threadId: id, subject: id }));
    ep.threads.mockResolvedValue({ threads: three, nextCursor: null });
    const { w, router } = await mountView();
    const boxes = () => w.findAll<HTMLInputElement>('input[type="checkbox"]');
    const links = () => w.findAll("a.link");
    const ev1 = new MouseEvent("click", { ctrlKey: true, bubbles: true, cancelable: true });
    links()[0]!.element.dispatchEvent(ev1);
    await flushPromises();
    expect(ev1.defaultPrevented).toBe(true);
    expect(router.currentRoute.value.path).toBe("/view/inbox");
    expect(boxes().map((b) => b.element.checked)).toEqual([true, false, false]);
    const ev2 = new MouseEvent("click", { metaKey: true, bubbles: true, cancelable: true });
    links()[2]!.element.dispatchEvent(ev2);
    await flushPromises();
    expect(ev2.defaultPrevented).toBe(true);
    expect(boxes().map((b) => b.element.checked)).toEqual([true, false, true]);
    links()[0]!.element.dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([false, false, true]);
  });

  it("ctrl+shift-click adds a range to the existing selection", async () => {
    const five = ["a", "b", "c", "d", "e"].map((id) => row({ threadId: id, subject: id }));
    ep.threads.mockResolvedValue({ threads: five, nextCursor: null });
    const { w } = await mountView();
    const boxes = () => w.findAll<HTMLInputElement>('input[type="checkbox"]');
    const links = () => w.findAll("a.link");
    links()[0]!.element.dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true, cancelable: true }));
    links()[2]!.element.dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([true, false, true, false, false]);
    links()[4]!.element.dispatchEvent(new MouseEvent("click", { ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([true, false, true, true, true]);
  });

  it("plain-clicking a row clears multi-selection and moves the anchor", async () => {
    const four = ["a", "b", "c", "d"].map((id) => row({ threadId: id, subject: id }));
    ep.threads.mockResolvedValue({ threads: four, nextCursor: null });
    const { w } = await mountView();
    const boxes = () => w.findAll<HTMLInputElement>('input[type="checkbox"]');
    const links = () => w.findAll("a.link");
    links()[0]!.element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    links()[2]!.element.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([true, true, true, false]);
    links()[1]!.element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([false, false, false, false]);
    links()[3]!.element.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([false, true, true, true]);
  });

  it("shift-click uses the already-open thread as the anchor on direct load", async () => {
    const three = ["a", "b", "c"].map((id) => row({ threadId: id, subject: id }));
    ep.threads.mockResolvedValue({ threads: three, nextCursor: null });
    const { w } = await mountView("inbox", "/view/inbox/thread/a");
    const boxes = () => w.findAll<HTMLInputElement>('input[type="checkbox"]');
    w.findAll("a.link")[2]!.element.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([true, true, true]);
  });

  it("shift-click on a checkbox sets the whole range to its new state", async () => {
    const five = ["a", "b", "c", "d", "e"].map((id) => row({ threadId: id, subject: id }));
    ep.threads.mockResolvedValue({ threads: five, nextCursor: null });
    const { w } = await mountView();
    const boxes = () => w.findAll<HTMLInputElement>('input[type="checkbox"]');
    await boxes()[4]!.setValue(true);
    boxes()[1]!.element.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([false, true, true, true, true]);
    boxes()[3]!.element.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(boxes().map((b) => b.element.checked)).toEqual([false, false, false, false, true]);
  });

  it("splits more than 500 ids into multiple PATCHes", async () => {
    ep.thread.mockResolvedValue({ messages: ids(1203, "m") });
    ep.patchMessages.mockResolvedValue({ updated: 1 });
    const { w } = await mountView();
    await w.get('input[type="checkbox"]').setValue(true);
    await w.get('button[data-action="read"]').trigger("click");
    await flushPromises();
    expect(ep.patchMessages.mock.calls.map((c) => c[0].length)).toEqual([500, 500, 203]);
  });
});

describe("NewAddressBanner", () => {
  it("Tag… and Auto-delete open the dialog with the right action", async () => {
    ep.threads.mockResolvedValue({ threads: [row({ newAddress: true })], nextCursor: null });
    const { w } = await mountView();
    await w.findAll("button").find((b) => b.text() === "Tag…")!.trigger("click");
    expect(w.findComponent(RuleDialog).props("action")).toBe("tag");
    await w.findComponent(RuleDialog).vm.$emit("close");
    await flushPromises();
    expect(w.findComponent(RuleDialog).exists()).toBe(false);
    await w.findAll("button").find((b) => b.text() === "Auto-delete")!.trigger("click");
    expect(w.findComponent(RuleDialog).props("action")).toBe("delete");
  });

  it("shows for newAddress rows and Keep in inbox calls review", async () => {
    ep.threads.mockResolvedValue({ threads: [row({ newAddress: true })], nextCursor: null });
    ep.reviewAddress.mockResolvedValue({ ok: true });
    const { w } = await mountView();
    expect(w.text()).toContain("shop@");
    const keep = w.findAll("button").find((b) => b.text() === "Keep in inbox")!;
    await keep.trigger("click");
    await flushPromises();
    expect(ep.reviewAddress).toHaveBeenCalledWith("shop");
  });

  it("shows one banner for several threads to the same new address", async () => {
    ep.threads.mockResolvedValue({
      threads: [row({ newAddress: true }), row({ threadId: "t2", latestId: "m2", newAddress: true }), row({ threadId: "t3", latestId: "m3", newAddress: true, recipientLocal: "other" })],
      nextCursor: null,
    });
    const { w } = await mountView();
    expect(w.findAll("button").filter((b) => b.text() === "Keep in inbox")).toHaveLength(2);
  });

  it("is absent when no row is a new address", async () => {
    const { w } = await mountView();
    expect(w.text()).not.toContain("Keep in inbox");
  });
});

describe("RuleDialog", () => {
  it("defaults applyToExisting off and submits false", async () => {
    ep.setAddressRule.mockResolvedValue({ affected: 0 });
    const w = mount(RuleDialog, { props: { local: "shop", action: "delete", tags: [], existingCount: 4 } });
    const box = w.get('input[name="applyToExisting"]');
    expect((box.element as HTMLInputElement).checked).toBe(false);
    expect(w.text()).toContain("4 existing messages");
    expect(w.text()).toContain("Trash");
    await w.get("form").trigger("submit");
    await flushPromises();
    expect(ep.setAddressRule).toHaveBeenCalledWith("shop", { action: "delete", applyToExisting: false });
    expect(w.emitted("done")).toBeTruthy();
  });

  it("phrases without a number when the count is unknown, and sends the tag", async () => {
    ep.setAddressRule.mockResolvedValue({ affected: 0 });
    const w = mount(RuleDialog, {
      props: { local: "shop", action: "tag", tags: [{ id: "tg1", name: "Receipts", color: null }], existingCount: null },
    });
    expect(w.text()).toContain("Also apply to existing messages at this address?");
    await w.get('input[name="tag"]').setValue("receipts "); // matches "Receipts"
    await w.get("form").trigger("submit");
    await flushPromises();
    expect(ep.setAddressRule).toHaveBeenCalledWith("shop", { action: "tag", tagId: "tg1", skipInbox: false, applyToExisting: false });
    expect(ep.createTag).not.toHaveBeenCalled();
  });

  it("creates a tag typed into the field, once, even if saving the rule is retried", async () => {
    ep.createTag.mockResolvedValue({ tag: { id: "tg2", name: "Bills", color: null } });
    ep.setAddressRule.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ affected: 0 });
    const w = mount(RuleDialog, { props: { local: "shop", action: "tag", tags: [], existingCount: null } });
    await w.get('input[name="tag"]').setValue("Bills");
    await w.get("form").trigger("submit");
    await flushPromises();
    await w.get("form").trigger("submit");
    await flushPromises();
    expect(ep.createTag).toHaveBeenCalledTimes(1);
    expect(ep.setAddressRule).toHaveBeenLastCalledWith("shop", { action: "tag", tagId: "tg2", skipInbox: false, applyToExisting: false });
  });
});

describe("MailboxView pane resize", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("renders a vertical separator and updates --list-width when dragged or reset", async () => {
    const { w } = await mountView();
    const mailbox = w.get(".mailbox");
    const divider = w.get('[role="separator"]');
    expect(divider.attributes("aria-orientation")).toBe("vertical");
    expect(divider.attributes("tabindex")).toBe("0");
    expect(mailbox.classes()).not.toContain("resized");

    vi.spyOn(mailbox.element, "getBoundingClientRect").mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, toJSON: () => ({}),
    });
    vi.spyOn(divider.element, "getBoundingClientRect").mockReturnValue({
      x: 400, y: 0, left: 400, top: 0, right: 403, bottom: 800, width: 3, height: 800, toJSON: () => ({}),
    });

    const down = new Event("pointerdown", { bubbles: true, cancelable: true });
    Object.defineProperty(down, "clientX", { value: 401 });
    Object.defineProperty(down, "button", { value: 0 });
    Object.defineProperty(down, "pointerId", { value: 1 });
    divider.element.dispatchEvent(down);
    await flushPromises();
    expect(mailbox.classes()).toContain("dragging");

    const move = new Event("pointermove", { bubbles: true, cancelable: true });
    Object.defineProperty(move, "clientX", { value: 481 });
    Object.defineProperty(move, "pointerId", { value: 1 });
    divider.element.dispatchEvent(move);
    await flushPromises();
    expect(mailbox.classes()).toContain("resized");
    expect((mailbox.element as HTMLElement).style.getPropertyValue("--list-width")).toBe("480px");

    const up = new Event("pointerup", { bubbles: true, cancelable: true });
    Object.defineProperty(up, "clientX", { value: 481 });
    Object.defineProperty(up, "pointerId", { value: 1 });
    divider.element.dispatchEvent(up);
    await flushPromises();
    expect(mailbox.classes()).not.toContain("dragging");
    expect(localStorage.getItem("slopmail.listWidth")).toBe("480");

    await divider.trigger("dblclick");
    expect(mailbox.classes()).not.toContain("resized");
    expect((mailbox.element as HTMLElement).style.getPropertyValue("--list-width")).toBe("");
    expect(localStorage.getItem("slopmail.listWidth")).toBeNull();
  });

  describe("unread in tags button", () => {
    const twoTags = { tags: [{ id: "tg1", name: "Receipts", color: null }, { id: "tg2", name: "News", color: null }] };

    it("is hidden when no tag has unread mail, and outside the inbox", async () => {
      folderCounts.value = { ...folderCounts.value, inbox: 2, all: 2 };
      const { w } = await mountView();
      expect(w.find('[data-action="tagged-unread"]').exists()).toBe(false);
      folderCounts.value = { ...folderCounts.value, all: 5, tags: { tg1: 3 } };
      const other = await mountView("all");
      expect(other.w.find('[data-action="tagged-unread"]').exists()).toBe(false);
    });

    it("links straight to the only tag with unread mail, counting unread outside the inbox", async () => {
      folderCounts.value = { ...folderCounts.value, inbox: 1, all: 4, tags: { tg1: 3 } };
      const { w } = await mountView();
      const btn = w.get('a[data-action="tagged-unread"]');
      expect(btn.text()).toContain("Receipts");
      expect(btn.get(".unread-count").text()).toBe("3");
      expect(btn.attributes("href")).toBe(`/view/${encodeURIComponent("tag:tg1")}`);
    });

    it("lists every tag with unread mail, updating live as counts change", async () => {
      ep.tags.mockResolvedValue(twoTags);
      folderCounts.value = { ...folderCounts.value, inbox: 0, all: 4, tags: { tg1: 3, tg2: 2 } };
      const { w, router } = await mountView();
      const btn = w.get('button[data-action="tagged-unread"]');
      expect(btn.get(".unread-count").text()).toBe("4"); // a thread under both tags counts once
      expect(btn.attributes("aria-expanded")).toBe("false");
      await btn.trigger("click");
      expect(btn.attributes("aria-expanded")).toBe("true");
      const links = w.findAll("#tagged-unread-list a");
      expect(links.map((l) => l.text())).toEqual(["Receipts3", "News2"]);
      await links[1]!.trigger("click");
      await flushPromises();
      expect(router.currentRoute.value.params.view).toBe("tag:tg2");

      await router.push("/view/inbox");
      await flushPromises();
      folderCounts.value = { ...folderCounts.value, all: 0, tags: {} };
      await flushPromises();
      expect(w.find('[data-action="tagged-unread"]').exists()).toBe(false);
    });

    it("falls back to the busiest tag when its unread mail is all archived", async () => {
      ep.tags.mockResolvedValue(twoTags);
      folderCounts.value = { ...folderCounts.value, inbox: 0, all: 0, tags: { tg1: 1, tg2: 2 } };
      const { w } = await mountView();
      expect(w.get('[data-action="tagged-unread"] .unread-count').text()).toBe("2");
    });
  });
});
