import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { ApiError } from "../src/api/client";

const ep = vi.hoisted(() => ({ send: vi.fn(), upload: vi.fn(), thread: vi.fn(), tags: vi.fn(), me: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);
vi.mock("../src/mail/rawCache", () => ({ loadMessage: vi.fn(), clearRawCache: vi.fn() }));
const sess = vi.hoisted(() => ({ getMe: vi.fn() }));
vi.mock("../src/session", () => sess);

import { createDraft } from "../src/mail/compose";
import { notice } from "../src/mail/notice";
import { backoff, enqueue, flushOutbox, memoryStore, outbox, retryNow, setOutboxStore, type OutboxStore } from "../src/mail/outbox";
import ComposeView from "../src/views/ComposeView.vue";

let store: OutboxStore;
const draft = (over: object = {}) => createDraft({ fromLocal: "me", to: ["a@b.test"], subject: "Hi", text: "body", ...over });
const ok = { id: "i", threadId: "t", stored: true };

beforeEach(() => {
  vi.clearAllMocks();
  store = memoryStore();
  setOutboxStore(store);
  outbox.value = [];
  notice.value = null;
  ep.tags.mockResolvedValue({ tags: [] });
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
});

describe("outbox flush", () => {
  it("sends a queued draft with its clientId and empties the Outbox", async () => {
    ep.send.mockResolvedValue(ok);
    const d = draft();
    await enqueue(d);
    await flushOutbox();
    expect(ep.send).toHaveBeenCalledOnce();
    expect(ep.send.mock.calls[0]![0]).toMatchObject({ clientId: d.clientId, to: ["a@b.test"], subject: "Hi" });
    expect(await store.all()).toEqual([]);
    expect(notice.value).toContain('Sent "Hi"');
  });

  it("keeps everything untouched while offline, and stops at the first network error", async () => {
    ep.send.mockRejectedValue(new ApiError(0, "network"));
    await enqueue(draft({ subject: "one" }));
    await enqueue(draft({ subject: "two" }));
    await flushOutbox();
    ep.send.mockClear();
    await flushOutbox();
    expect(ep.send).toHaveBeenCalledOnce();
    const all = await store.all();
    expect(all.map((e) => [e.state, e.attempts])).toEqual([["queued", 0], ["queued", 0]]);
    expect(outbox.value).toHaveLength(2);
  });

  it("backs off after a server error and marks a refusal as failed", async () => {
    ep.send.mockRejectedValueOnce(new ApiError(502, "resend")).mockRejectedValueOnce(new ApiError(400, "bad_request"));
    await enqueue(draft({ subject: "a" }));
    await new Promise((r) => setTimeout(r, 2));
    await enqueue(draft({ subject: "b" }));
    await flushOutbox();
    const [a, b] = (await store.all()).sort((x, y) => x.createdAt - y.createdAt);
    expect(a).toMatchObject({ state: "queued", attempts: 1 });
    expect(a!.nextAt).toBeGreaterThan(Date.now());
    expect(b).toMatchObject({ state: "failed" });
    expect(b!.error).toMatch(/invalid/);
    // Neither is due now, so nothing is sent until "Send now".
    ep.send.mockResolvedValue(ok);
    await flushOutbox();
    expect(ep.send).toHaveBeenCalledTimes(2);
    await retryNow(a!.clientId);
    expect(ep.send).toHaveBeenCalledTimes(3);
    expect((await store.all()).map((e) => e.draft.subject)).toEqual(["b"]);
  });

  it("uploads files picked offline before sending, and keeps uploads that succeeded", async () => {
    ep.upload.mockResolvedValueOnce({ id: "u1", filename: "x.txt", size: 1 }).mockRejectedValueOnce(new ApiError(0, "network"));
    const files = ["x.txt", "y.txt"].map((name) => ({ name, type: "text/plain", blob: new Blob(["1"]) }));
    await enqueue(draft(), files);
    await flushOutbox();
    const [e] = await store.all();
    expect(e!.draft.uploads.map((u) => u.id)).toEqual(["u1"]);
    expect(e!.files.map((f) => f.name)).toEqual(["y.txt"]);
    ep.upload.mockResolvedValueOnce({ id: "u2", filename: "y.txt", size: 1 });
    ep.send.mockResolvedValue(ok);
    await flushOutbox();
    expect(ep.upload).toHaveBeenCalledTimes(3);
    expect(ep.send.mock.calls[0]![0].uploadIds).toEqual(["u1", "u2"]);
  });

  it("backoff doubles from 30 s up to an hour", () => {
    expect([1, 2, 3, 20].map(backoff)).toEqual([30_000, 60_000, 120_000, 3_600_000]);
  });
});

const blank = defineComponent({ render: () => h("div") });
async function mountCompose(online = true) {
  if (!online) ep.send.mockRejectedValue(new ApiError(0, "network"));
  sess.getMe.mockResolvedValue({ domain: "example.test", hostname: "h", version: "1", sendingEnabled: true, vapidPublicKey: "", threading: true });
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => online });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/compose", component: ComposeView },
      { path: "/view/:view/thread/:id", component: blank },
      { path: "/view/:view", component: blank },
    ],
  });
  await router.push("/compose");
  await router.isReady();
  const w = mount(defineComponent({ render: () => h(RouterView) }), { global: { plugins: [router] }, attachTo: document.body });
  await flushPromises();
  await w.get("input[name=to]").setValue("a@b.test");
  await w.get("input[name=to]").trigger("blur");
  await w.get("#subject").setValue("Hi");
  await w.get("#body").setValue("text");
  return { w, router };
}

describe("ComposeView offline", () => {
  it("queues the draft without trying to send when offline", async () => {
    const { w, router } = await mountCompose(false);
    expect(w.text()).toContain("You're offline");
    await w.get("form").trigger("submit");
    await flushPromises();
    const [e] = await store.all();
    expect(e!.draft).toMatchObject({ to: ["a@b.test"], subject: "Hi", text: "text" });
    expect(router.currentRoute.value.path).toBe("/view/inbox");
    expect(notice.value).toContain("Outbox");
    w.unmount();
  });

  it("queues with the same clientId when a send hits a network error", async () => {
    ep.send.mockRejectedValue(new ApiError(0, "network"));
    const { w, router } = await mountCompose(true);
    await w.get("form").trigger("submit");
    await flushPromises();
    const [e] = await store.all();
    expect(e!.clientId).toBe(ep.send.mock.calls[0]![0].clientId);
    expect(router.currentRoute.value.path).toBe("/view/inbox");
    w.unmount();
  });

  it("keeps a file picked offline and queues it with the draft", async () => {
    const { w } = await mountCompose(false);
    const input = w.get("#attach").element as HTMLInputElement;
    const f = new File(["abc"], "a.txt", { type: "text/plain" });
    Object.defineProperty(input, "files", { configurable: true, value: [f] });
    await w.get("#attach").trigger("change");
    expect(ep.upload).not.toHaveBeenCalled();
    expect(w.text()).toContain("uploads when you're online");
    await w.get("form").trigger("submit");
    await flushPromises();
    const [e] = await store.all();
    expect(e!.files.map((x) => x.name)).toEqual(["a.txt"]);
    w.unmount();
  });
});

