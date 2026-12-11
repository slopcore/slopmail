import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import type { MessageMeta } from "../src/api/types";

const ep = vi.hoisted(() => ({
  thread: vi.fn(),
  rawMessage: vi.fn(),
  patchMessages: vi.fn(),
  tagMessages: vi.fn(),
  tags: vi.fn(),
  createTag: vi.fn(),
  notSpam: vi.fn(),
  markSpam: vi.fn(),
  allowSenders: vi.fn(),
  undoNotSpam: vi.fn(),
}));
vi.mock("../src/api/endpoints", () => ep);

const parse = vi.hoisted(() => ({
  parseRawMessage: vi.fn(),
  parseSentManifest: vi.fn(),
  buildInlineMap: vi.fn(async () => new Map()),
}));
vi.mock("../src/mail/parse", () => parse);
vi.mock("../src/mail/render", () => ({
  sanitizeEmailHtml: (html: string) => ({ html, remoteCount: 0 }),
  buildSrcdoc: (html: string) => `<body>${html}</body>`,
  textToHtml: (t: string) => t,
}));

import ThreadView from "../src/views/ThreadView.vue";
import { notifyMessagesTagged, threadPatched } from "../src/mail/events";
import { threading } from "../src/session";
import { clearRawCache } from "../src/mail/rawCache";
import { toast } from "../src/mail/toast";

const meta = (over: Partial<MessageMeta>): MessageMeta => ({
  id: "m1", threadId: "t1", direction: "in", receivedAt: 1700000000000, fromAddr: "a@x.test", fromName: "Alice", to: ["me@y.test"],
  cc: [], subject: "Hello", read: true, archived: false, trashedAt: null, recipientLocal: "me", tagIds: [],
  auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, hasAttachments: false,
  spam: false, spamScore: null, spamCheck: null, ...over,
});

const parsed = (over: object = {}) => ({
  ok: true, subject: "Hello", from: { name: "Alice", address: "a@x.test" }, to: ["me@y.test"], cc: [],
  date: new Date(1700000000000), html: null, text: "body text", attachments: [], ...over,
});

const blank = defineComponent({ render: () => h("div") });
async function mountView(id = "t1", path = `/thread/${id}`) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/view/:view", component: blank },
      { path: "/view/:view/thread/:id", component: ThreadView },
      { path: "/thread/:id", component: ThreadView },
      { path: "/compose", component: blank },
    ],
  });
  await router.push(path);
  await router.isReady();
  const w = mount(ThreadView, { global: { plugins: [router] }, attachTo: document.body });
  await flushPromises();
  return { w, router };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearRawCache();
  ep.tags.mockResolvedValue({ tags: [] });
  ep.patchMessages.mockResolvedValue({ updated: 1 });
  ep.tagMessages.mockResolvedValue({ ok: true });
  ep.rawMessage.mockImplementation(async () => new Response(new ArrayBuffer(4)));
  parse.parseRawMessage.mockResolvedValue(parsed());
  threadPatched.value = null;
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() }));
});

describe("ThreadView split-view reuse", () => {
  it("drops the previous thread's loaded messages when another thread opens", async () => {
    ep.thread.mockImplementation(async (id: string) => ({ messages: [meta({ id: id === "t1" ? "m1" : "m2" })] }));
    const { w, router } = await mountView("t1");
    const vm = w.vm as unknown as { loadedCount: () => number };
    expect(vm.loadedCount()).toBe(1);
    await router.push("/thread/t2");
    await flushPromises();
    expect(vm.loadedCount()).toBe(1); // m2 only; m1 was released
  });
});

describe("ThreadView", () => {
  it("renders every message, last one expanded, and marks unread read once", async () => {
    ep.thread.mockResolvedValue({ messages: [meta({ id: "m1", read: false }), meta({ id: "m2", read: true })] });
    const { w } = await mountView();
    const cards = w.findAll("article");
    expect(cards).toHaveLength(2);
    expect(cards[0]!.attributes("data-expanded")).toBe("false");
    expect(cards[1]!.attributes("data-expanded")).toBe("true");
    expect(ep.rawMessage).toHaveBeenCalledTimes(1);
    expect(ep.rawMessage).toHaveBeenCalledWith("m2");
    expect(ep.patchMessages).toHaveBeenCalledTimes(1);
    expect(ep.patchMessages).toHaveBeenCalledWith(["m1"], { read: true });
    expect(document.activeElement?.tagName).toBe("H1");
    // expanding the first fetches it lazily
    await cards[0]!.get("button.summary").trigger("click");
    await flushPromises();
    expect(ep.rawMessage).toHaveBeenCalledWith("m1");
  });

  it("does not patch when nothing is unread", async () => {
    ep.thread.mockResolvedValue({ messages: [meta({ id: "m1" })] });
    await mountView();
    expect(ep.patchMessages).not.toHaveBeenCalled();
  });

  it("warns when authentication failed", async () => {
    ep.thread.mockResolvedValue({ messages: [meta({ auth: { spf: "pass", dkim: "fail", dmarc: "pass" } })] });
    const { w } = await mountView();
    expect(w.text()).toContain("This sender failed authentication checks — it may be forged");
  });

  it("shows a raw fallback with an .eml download when parsing fails", async () => {
    ep.thread.mockResolvedValue({ messages: [meta({})] });
    parse.parseRawMessage.mockResolvedValue({ ...parsed(), ok: false, text: null, rawText: "RAW GARBAGE" });
    const { w } = await mountView();
    expect(w.get("pre").text()).toBe("RAW GARBAGE");
    const a = w.get("a[download='message.eml']");
    expect(a.attributes("href")).toBe("blob:x");
  });

  it("links sent attachments to /api/uploads/:id", async () => {
    ep.thread.mockResolvedValue({ messages: [meta({ id: "s1", direction: "out", hasAttachments: true })] });
    ep.rawMessage.mockImplementation(async () => new Response("{}"));
    parse.parseSentManifest.mockReturnValue(
      parsed({ attachments: [{ filename: "a.pdf", mimeType: "application/pdf", size: 10, contentId: null, inline: false, uploadId: "up1", blob: () => new Blob() }] }),
    );
    const { w } = await mountView();
    expect(w.get("a[href='/api/uploads/up1']").text()).toContain("a.pdf");
  });

  it("tag changes update locally without reloading or collapsing", async () => {
    ep.tags.mockResolvedValue({ tags: [{ id: "g1", name: "Work", color: null }] });
    ep.thread.mockResolvedValue({ messages: [meta({ id: "m1" }), meta({ id: "m2" })] });
    const { w } = await mountView();
    await w.get("article button.summary").trigger("click");
    await w.get("button[data-action='tags']").trigger("click");
    await w.get("dialog input[type=checkbox]").setValue(true);
    await flushPromises();
    expect(ep.tagMessages).toHaveBeenCalledWith(["m1", "m2"], ["g1"], undefined);
    expect(ep.thread).toHaveBeenCalledTimes(1);
    expect(w.findAll("article").every((a) => a.attributes("data-expanded") === "true")).toBe(true);
    expect(w.text()).toContain("Work");
    expect(threadPatched.value?.patch).toEqual({ tagIds: ["g1"] });
  });

  it("shows a tag added from the list (drag to tag) without reloading, and its undo", async () => {
    ep.tags.mockResolvedValue({ tags: [{ id: "g1", name: "Work", color: null }] });
    ep.thread.mockResolvedValue({ messages: [meta({ id: "m1" }), meta({ id: "m2" })] });
    const { w } = await mountView();
    expect(w.find("ul.chips").exists()).toBe(false);
    notifyMessagesTagged(["other"], ["g1"]);
    await flushPromises();
    expect(w.find("ul.chips").exists()).toBe(false);
    notifyMessagesTagged(["m1", "m2"], ["g1"]);
    await flushPromises();
    expect(w.get("ul.chips").text()).toContain("Work");
    expect(ep.thread).toHaveBeenCalledTimes(1);
    notifyMessagesTagged(["m1", "m2"], [], ["g1"]);
    await flushPromises();
    expect(w.find("ul.chips").exists()).toBe(false);
  });

  it("creates a tag from the tags dialog, applies it and shows it under the subject", async () => {
    ep.tags.mockResolvedValueOnce({ tags: [] }).mockResolvedValue({ tags: [{ id: "g2", name: "Bills", color: null }] });
    ep.createTag.mockResolvedValue({ tag: { id: "g2", name: "Bills", color: null } });
    ep.thread.mockResolvedValue({ messages: [meta({ id: "m1" })] });
    const { w } = await mountView();
    await w.get("button[data-action='tags']").trigger("click");
    await w.get("dialog input[name=newTag]").setValue("Bills");
    await w.get("dialog form").trigger("submit");
    await flushPromises();
    expect(ep.createTag).toHaveBeenCalledWith("Bills", null);
    expect(ep.tagMessages).toHaveBeenCalledWith(["m1"], ["g2"], undefined);
    expect(w.get("ul.chips").text()).toContain("Bills");
  });

  it("archives all messages and returns to the list; reply links go to compose", async () => {
    ep.thread.mockResolvedValue({ messages: [meta({ id: "m1" }), meta({ id: "m2" })] });
    const { w, router } = await mountView();
    expect(w.get("a[data-action='reply']").attributes("href")).toBe("/compose?mode=reply&id=m2&thread=t1");
    await w.get("button[data-action='archive']").trigger("click");
    await flushPromises();
    expect(ep.patchMessages).toHaveBeenCalledWith(["m1", "m2"], { archived: true });
    expect(router.currentRoute.value.path).toBe("/view/inbox");
  });
});

describe("ThreadView spam", () => {
  const spamMsgs = () => [meta({ id: "m1", fromAddr: "Bad@x.test", spam: true, spamScore: 0.95, spamCheck: "checked" }), meta({ id: "m2", direction: "out" })];

  it("opened from the spam view fetches spam and offers Not spam / Always allow", async () => {
    ep.thread.mockResolvedValue({ messages: spamMsgs() });
    ep.notSpam.mockResolvedValue({ updated: 1 });
    const { w, router } = await mountView("t1", "/view/spam/thread/t1");
    expect(ep.thread).toHaveBeenCalledWith("t1", { spam: true });
    expect(w.find('button[data-action="allow"]').exists()).toBe(true);
    expect(w.find('button[data-action="mark-spam"]').exists()).toBe(false);
    expect(w.find('button[data-action="archive"]').exists()).toBe(false);
    await w.get('button[data-action="not-spam"]').trigger("click");
    await flushPromises();
    expect(ep.notSpam).toHaveBeenCalledWith(["m1"]);
    expect(router.currentRoute.value.path).toBe("/view/spam");
  });

  it("Always allow asks in a dialog and passes the answer as rescueOthers", async () => {
    ep.thread.mockResolvedValue({ messages: spamMsgs() });
    ep.allowSenders.mockResolvedValue({ updated: 2, allowed: ["bad@x.test"], moved: ["m1", "m9"], added: ["bad@x.test"] });
    const { w } = await mountView("t1", "/view/spam/thread/t1");
    await w.get('button[data-action="allow"]').trigger("click");
    await flushPromises();
    expect(w.get("dialog").text()).toContain("Also move other mail from bad@x.test out of Spam?");
    expect(ep.allowSenders).not.toHaveBeenCalled();
    await w.get('button[data-action="allow-yes"]').trigger("click");
    await flushPromises();
    expect(ep.allowSenders).toHaveBeenCalledWith(["m1"], true);
    expect(toast.value?.message).toBe("Sender allowed");
    await toast.value!.undo!();
    expect(ep.undoNotSpam).toHaveBeenCalledWith(["m1", "m9"], ["bad@x.test"]);
  });

  it("answering No allows without rescuing; Cancel does nothing", async () => {
    ep.thread.mockResolvedValue({ messages: spamMsgs() });
    ep.allowSenders.mockResolvedValue({ updated: 1, allowed: [], moved: ["m1"], added: [] });
    const { w } = await mountView("t1", "/view/spam/thread/t1");
    await w.get('button[data-action="allow"]').trigger("click");
    await w.get('button[data-action="allow-cancel"]').trigger("click");
    await flushPromises();
    expect(w.find("dialog").exists()).toBe(false);
    expect(ep.allowSenders).not.toHaveBeenCalled();
    await w.get('button[data-action="allow"]').trigger("click");
    await w.get('button[data-action="allow-no"]').trigger("click");
    await flushPromises();
    expect(ep.allowSenders).toHaveBeenCalledWith(["m1"], false);
  });

  it("the toolbar's Mark as spam takes only the newest received message and leaves the rest showing", async () => {
    ep.thread.mockResolvedValue({
      messages: [meta({ id: "m1", fromAddr: "a@x.test" }), meta({ id: "m2", fromAddr: "b@x.test", fromName: "Bob" }), meta({ id: "m3", direction: "out" })],
    });
    ep.markSpam.mockResolvedValue({ updated: 1 });
    const { w, router } = await mountView("t1", "/view/inbox/thread/t1");
    const btns = w.findAll('button[data-action="mark-spam"]');
    expect(btns).toHaveLength(1);
    expect(w.find('[role="toolbar"] button[data-action="mark-spam"]').exists()).toBe(true);
    await btns[0]!.trigger("click");
    await flushPromises();
    expect(ep.markSpam.mock.calls).toEqual([[["m2"]]]);
    expect(w.findAll("article")).toHaveLength(2);
    expect(router.currentRoute.value.path).toBe("/view/inbox/thread/t1");
  });

  it("offers collapse only when messages are threaded", async () => {
    ep.thread.mockResolvedValue({ messages: [meta({ id: "m1" })] });
    const { w } = await mountView();
    expect(w.find("button.collapse").exists()).toBe(true);
    threading.value = false;
    await flushPromises();
    expect(w.find("button.collapse").exists()).toBe(false);
    threading.value = true;
  });

  it("leaves the thread once its last message is marked as spam", async () => {
    ep.thread.mockResolvedValue({ messages: [meta({ id: "m1" })] });
    ep.markSpam.mockResolvedValue({ updated: 1 });
    const { w, router } = await mountView("t1", "/view/inbox/thread/t1");
    await w.get('button[data-action="mark-spam"]').trigger("click");
    await flushPromises();
    expect(ep.markSpam).toHaveBeenCalledWith(["m1"]);
    expect(router.currentRoute.value.path).toBe("/view/inbox");
  });

  it("offers no per-message Mark as spam in spam, sent or trash", async () => {
    for (const v of ["spam", "sent", "trash"]) {
      ep.thread.mockResolvedValue({ messages: [meta({ id: "m1", spam: v === "spam" })] });
      const { w } = await mountView("t1", `/view/${v}/thread/t1`);
      expect(w.find('button[data-action="mark-spam"]').exists()).toBe(false);
    }
  });

  it("notes messages that could not be checked for spam", async () => {
    ep.thread.mockResolvedValue({ messages: [meta({ spamCheck: "failed" })] });
    const { w } = await mountView();
    expect(w.text()).toContain("Not checked for spam");
  });
});
