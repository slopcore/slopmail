import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";

const ep = vi.hoisted(() => ({
  threads: vi.fn(),
  thread: vi.fn(),
  tags: vi.fn(async () => ({ tags: [] })),
  rawMessage: vi.fn(async () => new Response(new ArrayBuffer(1))),
  patchMessages: vi.fn(async () => ({ updated: 1 })),
  tagMessages: vi.fn(), addresses: vi.fn(), me: vi.fn(),
}));
vi.mock("../src/api/endpoints", () => ep);
vi.mock("../src/mail/parse", () => ({
  parseRawMessage: vi.fn(async () => ({ ok: true, subject: "S", from: null, to: [], cc: [], date: null, html: null, text: "hi", attachments: [] })),
  parseSentManifest: vi.fn(),
  buildInlineMap: vi.fn(async () => new Map()),
}));
vi.mock("../src/mail/render", () => ({
  sanitizeEmailHtml: (html: string) => ({ html, remoteCount: 0 }),
  buildSrcdoc: (h: string) => h,
  textToHtml: (t: string) => t,
}));
vi.mock("../src/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/session")>();
  return { ...actual, getMe: vi.fn(async () => ({})), clearSession: vi.fn() };
});

import { routes, createAppRouter } from "../src/router";

describe("thread routes", () => {
  const mk = () => createRouter({ history: createMemoryHistory(), routes });

  it("nests the reader under the mailbox so the list stays visible", async () => {
    const r = mk();
    await r.push("/view/archive/thread/t1");
    const m = r.currentRoute.value.matched;
    expect(m).toHaveLength(2);
    expect(m[0]!.path).toBe("/view/:view");
    expect(m[1]!.components).toHaveProperty("reader");
    expect(r.currentRoute.value.params).toMatchObject({ view: "archive", id: "t1" });
  });

  it("keeps /thread/:id as a standalone deep link", async () => {
    const r = mk();
    await r.push("/thread/t9");
    expect(r.currentRoute.value.matched).toHaveLength(1);
    expect(r.currentRoute.value.params.id).toBe("t9");
  });

  it("renders list and reader together", async () => {
    const r = mk();
    await r.push("/view/inbox/thread/t1");
    const App = defineComponent({ render: () => h("div", [h(RouterView)]) });
    const w = mount(App, { global: { plugins: [r] } });
    await flushPromises();
    expect(w.find("section.list").exists()).toBe(true);
    expect(w.find("section.reader section.thread").exists()).toBe(true);
    expect(w.find(".mailbox").classes()).toContain("reading");
  });

  describe("list stays in sync with the nested reader", () => {
    const summary = { threadId: "t1", latestId: "m1", latestAt: 1, subject: "Subj", participants: ["A"], snippet: "", count: 1,
      unread: 1, recipientLocal: null, newAddress: false, tagIds: [], hasAttachments: false };
    const msgMeta = { id: "m1", direction: "in", receivedAt: 1, fromAddr: "a@x", fromName: null, to: [], cc: [], subject: "Subj",
      read: false, archived: false, trashedAt: null, recipientLocal: null, tagIds: [], auth: null, hasAttachments: false };
    let listed: unknown[];
    beforeEach(() => {
      listed = [summary];
      ep.threads.mockImplementation(async () => ({ threads: listed, nextCursor: null }));
      ep.thread.mockResolvedValue({ messages: [msgMeta] });
      ep.patchMessages.mockClear();
    });
    const open = async () => {
      const r = mk();
      await r.push("/view/inbox");
      const App = defineComponent({ render: () => h("div", [h(RouterView)]) });
      const w = mount(App, { global: { plugins: [r] } });
      await flushPromises();
      return { r, w };
    };

    it("un-bolds the row once the thread is marked read", async () => {
      const { r, w } = await open();
      expect(w.find(".row").classes()).toContain("unread");
      await r.push("/view/inbox/thread/t1");
      await flushPromises();
      expect(ep.patchMessages).toHaveBeenCalledWith(["m1"], { read: true });
      expect(w.find(".row").classes()).not.toContain("unread");
    });

    it("drops the thread from the list after Archive from the reader", async () => {
      const { r, w } = await open();
      await r.push("/view/inbox/thread/t1");
      await flushPromises();
      expect(w.find(".row").exists()).toBe(true);
      listed = [];
      await w.get(".thread [data-action='archive']").trigger("click");
      await flushPromises();
      expect(r.currentRoute.value.path).toBe("/view/inbox");
      expect(w.find(".row").exists()).toBe(false);
    });
  });
});

describe("installed iOS app", () => {
  it("keeps no history, so there is nothing for an edge swipe to navigate", async () => {
    Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
    try {
      const router = createAppRouter(createMemoryHistory());
      const replaced = vi.spyOn(router, "replace").mockResolvedValue(undefined);
      await router.push("/settings");
      expect(replaced).toHaveBeenCalledWith("/settings");
    } finally {
      delete (navigator as { standalone?: boolean }).standalone;
    }
  });
});
