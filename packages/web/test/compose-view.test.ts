import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { ApiError } from "../src/api/client";

const ep = vi.hoisted(() => ({ send: vi.fn(), upload: vi.fn(), thread: vi.fn(), tags: vi.fn() }));
const rc = vi.hoisted(() => ({ loadMessage: vi.fn() }));
vi.mock("../src/mail/rawCache", () => rc);
vi.mock("../src/api/endpoints", () => ep);
const sess = vi.hoisted(() => ({ getMe: vi.fn() }));
vi.mock("../src/session", () => sess);
vi.mock("../src/mail/sync", async () => {
  const { ref } = await import("vue");
  return {
    folderCounts: ref({ inbox: 0, all: 0, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} }),
    startSync: vi.fn(),
    stopSync: vi.fn(),
    syncNow: vi.fn(),
  };
});

import ComposeView from "../src/views/ComposeView.vue";
import AppShell from "../src/components/AppShell.vue";
import { notice } from "../src/mail/notice";

const blank = defineComponent({ render: () => h("div") });
async function mountView(me: { sendingEnabled: boolean }, path = "/compose", shell = false) {
  sess.getMe.mockResolvedValue({ domain: "example.test", hostname: "h", version: "1", vapidPublicKey: "", ...me });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/compose", component: ComposeView },
      { path: "/view/:view/thread/:id", component: blank },
      { path: "/view/:view", component: blank },
      { path: "/elsewhere", component: blank },
    ],
  });
  await router.push(path);
  await router.isReady();
  const Root = shell
    ? defineComponent({ render: () => h(AppShell, null, { default: () => h(RouterView) }) })
    : defineComponent({ render: () => h(RouterView) });
  const w = mount(Root, { global: { plugins: [router] }, attachTo: document.body });
  await flushPromises();
  return { w, router };
}

async function fill(w: ReturnType<typeof mount>) {
  await w.get("#from-local").setValue("me");
  await w.get("input[name=to]").setValue("a@b.test");
  await w.get("input[name=to]").trigger("blur");
  await w.get("#subject").setValue("Hi");
  await w.get("#body").setValue("text");
}

beforeEach(() => {
  vi.clearAllMocks();
  notice.value = null;
  ep.tags.mockResolvedValue({ tags: [] });
});

describe("ComposeView", () => {
  it("disables sending and explains when sendingEnabled is false", async () => {
    const { w } = await mountView({ sendingEnabled: false });
    expect(w.get("button[type=submit]").attributes("disabled")).toBeDefined();
    expect(w.text()).toContain("Sending isn't set up for this domain");
    expect(w.text()).toContain("npx slopmail example.test");
  });

  it("shows a not-saved notice on stored:false and navigates to /view/sent", async () => {
    ep.send.mockResolvedValue({ id: "i", threadId: "t9", stored: false });
    const { w, router } = await mountView({ sendingEnabled: true }, "/compose", true);
    await fill(w);
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    await flushPromises();
    expect(router.currentRoute.value.path).toBe("/view/sent");
    expect(w.get("[role=status]").text()).toContain("not saved to Sent");
    await router.push("/elsewhere");
    await flushPromises();
    expect(w.find("[role=status]").exists()).toBe(false);
  });

  it("offers Retry on 502 and re-sends the same clientId", async () => {
    ep.send.mockRejectedValueOnce(new ApiError(502, "resend")).mockResolvedValueOnce({ id: "i", threadId: "t", stored: true });
    const { w, router } = await mountView({ sendingEnabled: true });
    await fill(w);
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    await flushPromises();
    const retry = w.findAll("button").find((b) => b.text() === "Retry")!;
    expect(retry).toBeTruthy();
    await retry.trigger("click");
    await flushPromises();
    expect(ep.send).toHaveBeenCalledTimes(2);
    expect(ep.send.mock.calls[1]![0].clientId).toBe(ep.send.mock.calls[0]![0].clientId);
    expect(router.currentRoute.value.path).toBe("/view/sent/thread/t");
  });
});

const orig = (over: object = {}) => ({
  id: "m1", direction: "in", receivedAt: 1700000000000, fromAddr: "alice@x.test", fromName: "Alice", to: ["shop@example.test"],
  cc: [], subject: "Hello", read: true, archived: false, trashedAt: null, recipientLocal: "shop", tagIds: [], auth: null,
  hasAttachments: false, ...over,
});
const loaded = (parsed: object) => ({ parsed: { ok: true, text: null, html: null, ...parsed }, inline: new Map(), raw: null });
const OK = { sendingEnabled: true };

describe("ComposeView reply/forward loading", () => {
  it("builds a reply draft from the thread and cached text", async () => {
    ep.thread.mockResolvedValue({ messages: [orig()] });
    rc.loadMessage.mockResolvedValue(loaded({ text: "line1\nline2" }));
    const { w } = await mountView(OK, "/compose?mode=reply&id=m1&thread=t1");
    expect(ep.thread).toHaveBeenCalledWith("t1");
    expect((w.get("#subject").element as HTMLInputElement).value).toBe("Re: Hello");
    expect((w.get("#from-local").element as HTMLInputElement).value).toBe("shop");
    expect(w.text()).toContain("alice@x.test");
    expect((w.get("#body").element as HTMLTextAreaElement).value).toContain("> line1\n> line2");
  });

  it("falls back to tag-stripped html and warns about attachments on forward", async () => {
    ep.thread.mockResolvedValue({ messages: [orig()] });
    rc.loadMessage.mockResolvedValue(loaded({ html: "<p>Hi <b>there</b></p><script>x()</script>" }));
    const { w } = await mountView(OK, "/compose?mode=forward&id=m1&thread=t1");
    const body = (w.get("#body").element as HTMLTextAreaElement).value;
    expect(body).toContain("> Hi there");
    expect(body).not.toContain("<b>");
    expect(body).not.toContain("x()");
    expect(w.text()).toContain("Attachments from the original aren't forwarded");
  });

  it("re-initialises when the query changes to a plain /compose", async () => {
    ep.thread.mockResolvedValue({ messages: [orig()] });
    rc.loadMessage.mockResolvedValue(loaded({ text: "t" }));
    const { w, router } = await mountView(OK, "/compose?mode=reply&id=m1&thread=t1");
    expect((w.get("#subject").element as HTMLInputElement).value).toBe("Re: Hello");
    await router.push("/compose");
    await flushPromises();
    expect((w.get("#subject").element as HTMLInputElement).value).toBe("");
    expect((w.get("#body").element as HTMLTextAreaElement).value).toBe("");
    expect(w.find("dialog[open]").exists()).toBe(false);
  });
});

describe("ComposeView uploads", () => {
  const pick = async (w: ReturnType<typeof mount>, files: File[]) => {
    const input = w.get("#attach");
    Object.defineProperty(input.element, "files", { value: files, configurable: true });
    await input.trigger("change");
    await flushPromises();
  };

  it("shows progress, blocks Send while uploading, then includes the upload", async () => {
    let progress!: (l: number, t: number) => void;
    let done!: (v: object) => void;
    ep.upload.mockImplementation((_f: File, cb: typeof progress) => {
      progress = cb;
      return new Promise((r) => (done = r));
    });
    ep.send.mockResolvedValue({ id: "i", threadId: "t", stored: true });
    const { w } = await mountView(OK);
    await fill(w);
    await pick(w, [new File(["abcd"], "a.txt")]);
    progress(2, 4);
    await flushPromises();
    expect((w.get("progress").element as HTMLProgressElement).value).toBe(2);
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    await flushPromises();
    expect(ep.send).not.toHaveBeenCalled();
    expect(w.get("[role=alert]").text()).toContain("uploading");
    done({ id: "u1", filename: "a.txt", size: 4 });
    await flushPromises();
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    await flushPromises();
    expect(ep.send.mock.calls[0]![0].uploadIds).toEqual(["u1"]);
  });

  it("drops an upload that resolves after the draft was re-initialised", async () => {
    let done!: (v: object) => void;
    ep.upload.mockImplementation(() => new Promise((r) => (done = r)));
    ep.thread.mockResolvedValue({ messages: [orig()] });
    rc.loadMessage.mockResolvedValue(loaded({ text: "t" }));
    const { w, router } = await mountView(OK);
    await pick(w, [new File(["abcd"], "a.txt")]);
    expect(w.find("progress").exists()).toBe(true);
    const nav = router.push("/compose?mode=reply&id=m1&thread=t1");
    await flushPromises();
    await w.findAll("dialog button").find((b) => b.text() === "Discard")!.trigger("click");
    await nav;
    await flushPromises();
    expect(w.find("progress").exists()).toBe(false);
    done({ id: "u1", filename: "a.txt", size: 4 });
    await flushPromises();
    expect(w.text()).not.toContain("a.txt");
    ep.send.mockResolvedValue({ id: "i", threadId: "t", stored: true });
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    await flushPromises();
    expect(ep.send.mock.calls[0]![0].uploadIds).toEqual([]);
  });

  it("leaves a failed upload out of uploadIds", async () => {
    ep.upload.mockImplementation(async (f: File) => {
      if (f.name === "bad.txt") throw new ApiError(500, "x");
      return { id: "ok1", filename: f.name, size: 1 };
    });
    ep.send.mockResolvedValue({ id: "i", threadId: "t", stored: true });
    const { w } = await mountView(OK);
    await fill(w);
    await pick(w, [new File(["a"], "good.txt"), new File(["b"], "bad.txt")]);
    expect(w.text()).toContain("Upload failed");
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    await flushPromises();
    expect(ep.send.mock.calls[0]![0].uploadIds).toEqual(["ok1"]);
  });
});

describe("ComposeView send behaviour", () => {
  it("double-click Send sends once", async () => {
    let resolve!: (v: object) => void;
    ep.send.mockReturnValue(new Promise((r) => (resolve = r)));
    const { w } = await mountView(OK);
    await fill(w);
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    resolve({ id: "i", threadId: "t", stored: true });
    await flushPromises();
    expect(ep.send).toHaveBeenCalledTimes(1);
  });

  it("locks the form while sending and after a retryable failure; Discard and edit gets a new clientId", async () => {
    let reject!: (e: Error) => void;
    ep.send.mockReturnValueOnce(new Promise((_, r) => (reject = r))).mockResolvedValue({ id: "i", threadId: "t", stored: true });
    const { w } = await mountView(OK);
    await fill(w);
    const locked = () => w.get("fieldset").attributes("disabled") !== undefined;
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    expect(locked()).toBe(true);
    reject(new ApiError(502, "resend"));
    await flushPromises();
    expect(locked()).toBe(true);
    await w.findAll("button").find((b) => b.text() === "Discard and edit")!.trigger("click");
    expect(locked()).toBe(false);
    await w.get("#subject").setValue("Edited");
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    await flushPromises();
    expect(ep.send.mock.calls[1]![0].clientId).not.toBe(ep.send.mock.calls[0]![0].clientId);
    expect(ep.send.mock.calls[1]![0].subject).toBe("Edited");
  });

});

describe("ComposeView leave guard", () => {
  it("opens a dialog for a dirty draft and lets the user stay or discard", async () => {
    const { w, router } = await mountView(OK);
    await w.get("#subject").setValue("draft");
    const nav = router.push("/elsewhere");
    await flushPromises();
    expect(w.get("dialog").attributes("open")).toBeDefined();
    expect(router.currentRoute.value.path).toBe("/compose");
    await w.findAll("dialog button").find((b) => b.text() === "Keep editing")!.trigger("click");
    await nav;
    expect(router.currentRoute.value.path).toBe("/compose");
    const nav2 = router.push("/elsewhere");
    await flushPromises();
    await w.findAll("dialog button").find((b) => b.text() === "Discard")!.trigger("click");
    await nav2;
    expect(router.currentRoute.value.path).toBe("/elsewhere");
  });

  it("does not prompt for a clean draft or after a successful send", async () => {
    ep.send.mockResolvedValue({ id: "i", threadId: "t", stored: true });
    const clean = await mountView(OK);
    await clean.router.push("/elsewhere");
    expect(clean.router.currentRoute.value.path).toBe("/elsewhere");
    clean.w.unmount();
    const { w, router } = await mountView(OK);
    await fill(w);
    await w.get("section[aria-labelledby=compose-h] form").trigger("submit");
    await flushPromises();
    expect(router.currentRoute.value.path).toBe("/view/sent/thread/t");
    expect(w.find("dialog[open]").exists()).toBe(false);
  });
});
