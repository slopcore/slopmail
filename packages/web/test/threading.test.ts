import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import type { MessageMeta, ThreadSummary } from "../src/api/types";

const ep = vi.hoisted(() => ({
  me: vi.fn(),
  threads: vi.fn(),
  thread: vi.fn(),
  message: vi.fn(),
  rawMessage: vi.fn(),
  patchMessages: vi.fn(),
  tagMessages: vi.fn(),
  tags: vi.fn(),
  addresses: vi.fn(),
  setAddressRule: vi.fn(),
  reviewAddress: vi.fn(),
  notSpam: vi.fn(),
  markSpam: vi.fn(),
  allowSenders: vi.fn(),
  passkeys: vi.fn(),
  deletePasskey: vi.fn(),
  sessions: vi.fn(),
  revokeSession: vi.fn(),
  logout: vi.fn(),
  updateStatus: vi.fn(),
  checkForUpdate: vi.fn(),
  applyUpdateStep: vi.fn(),
  health: vi.fn(),
  spamSettings: vi.fn(),
  saveSpamSettings: vi.fn(),
  spamAllowList: vi.fn(),
  removeAllowed: vi.fn(),
  savePreferences: vi.fn(),
  emptyTrash: vi.fn(),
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
vi.mock("../src/push/subscribe", () => ({
  pushState: vi.fn(async () => "unsupported"),
  enablePush: vi.fn(),
  disablePush: vi.fn(async () => "off"),
}));

import ThreadRow from "../src/components/ThreadRow.vue";
import MailboxView from "../src/views/MailboxView.vue";
import ThreadView from "../src/views/ThreadView.vue";
import SettingsView from "../src/views/SettingsView.vue";
import { mailboxChanged, notifyThreadPatched, threadPatched } from "../src/mail/events";
import { clearRawCache } from "../src/mail/rawCache";
import { clearSession, setThreading, threading } from "../src/session";

const blank = defineComponent({ render: () => h("div") });

const row = (over: Partial<ThreadSummary> = {}): ThreadSummary => ({
  threadId: "t1",
  latestId: "m1",
  latestAt: Date.now(),
  subject: "Hello",
  participants: ["Alice"],
  snippet: "first message",
  count: 1,
  unread: 1,
  recipientLocal: "me",
  newAddress: false,
  tagIds: [],
  hasAttachments: false,
  spamScore: null,
  ...over,
});

const msgMeta = (over: Partial<MessageMeta> = {}): MessageMeta => ({
  id: "m2",
  threadId: "t1",
  direction: "in",
  receivedAt: 1700000000000,
  fromAddr: "a@x.test",
  fromName: "Alice",
  to: ["me@y.test"],
  cc: [],
  subject: "Hello",
  read: false,
  archived: false,
  trashedAt: null,
  recipientLocal: "me",
  tagIds: [],
  auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
  hasAttachments: false,
  spam: false,
  spamScore: null,
  spamCheck: null,
  ...over,
});

const mounted: { unmount(): void }[] = [];
afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount();
});

beforeEach(() => {
  vi.clearAllMocks();
  clearSession();
  clearRawCache();
  setThreading(true);
  threadPatched.value = null;
  ep.me.mockResolvedValue({
    domain: "x.test",
    hostname: "mail.x.test",
    version: "1.2.3",
    sendingEnabled: true,
    vapidPublicKey: "KEY",
    threading: true,
  });
  ep.tags.mockResolvedValue({ tags: [] });
  ep.addresses.mockResolvedValue({ addresses: [], nextCursor: null });
  ep.patchMessages.mockResolvedValue({ updated: 1 });
  ep.rawMessage.mockImplementation(async () => new Response(new ArrayBuffer(4)));
  parse.parseRawMessage.mockResolvedValue({
    ok: true,
    subject: "Hello",
    from: { name: "Alice", address: "a@x.test" },
    to: ["me@y.test"],
    cc: [],
    date: new Date(1700000000000),
    html: null,
    text: "body text",
    attachments: [],
  });
  ep.passkeys.mockResolvedValue({ passkeys: [] });
  ep.sessions.mockResolvedValue({ sessions: [] });
  ep.spamSettings.mockResolvedValue({ enabled: true, threshold: 0.8, available: true });
  ep.spamAllowList.mockResolvedValue({ addresses: [] });
  ep.updateStatus.mockResolvedValue({
    current: "1.2.3",
    latest: "1.2.3",
    checkedAt: 1,
    updateAvailable: false,
    canApply: false,
    needsCli: false,
    cliCommand: "",
    checkError: null,
  });
});

describe("ThreadRow threading prop", () => {
  async function mountRow(threaded: boolean, path = "/view/inbox") {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/view/:view", component: blank },
        { path: "/view/:view/thread/:id", component: blank },
        { path: "/view/:view/message/:id", component: blank },
        { path: "/thread/:id", component: blank },
        { path: "/message/:id", component: blank },
        { path: "/search", component: blank },
      ],
    });
    await router.push(path);
    await router.isReady();
    const w = mount(ThreadRow, {
      props: { thread: row({ threadId: "t1", latestId: "m42" }), selected: false, threaded },
      global: { plugins: [router] },
    });
    mounted.push(w);
    return w;
  }

  it("links to /view/inbox/thread/<threadId> when threaded is true", async () => {
    const w = await mountRow(true);
    expect(w.get("a.link").attributes("href")).toBe("/view/inbox/thread/t1");
  });

  it("links to /view/inbox/message/<latestId> when threaded is false", async () => {
    const w = await mountRow(false);
    expect(w.get("a.link").attributes("href")).toBe("/view/inbox/message/m42");
  });

  it("links to /message/<latestId> outside a mailbox view when threaded is false", async () => {
    const w = await mountRow(false, "/search");
    expect(w.get("a.link").attributes("href")).toBe("/message/m42");
  });
});

describe("MailboxView unthreaded mode", () => {
  async function mountMailbox() {
    setThreading(false);
    ep.threads.mockResolvedValue({
      threads: [
        row({ threadId: "t1", latestId: "m1", subject: "First", unread: 1 }),
        row({ threadId: "t1", latestId: "m2", subject: "Second", unread: 1 }),
      ],
      nextCursor: null,
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {
          path: "/view/:view",
          component: MailboxView,
          children: [
            { path: "thread/:id", components: { reader: blank } },
            { path: "message/:id", components: { reader: blank } },
          ],
        },
      ],
    });
    await router.push("/view/inbox");
    await router.isReady();
    const w = mount(MailboxView, { global: { plugins: [router] } });
    mounted.push(w);
    await flushPromises();
    return { w, router };
  }

  it("renders sibling messages distinctly and patches only the selected message without fetching the thread", async () => {
    const { w } = await mountMailbox();
    const rows = w.findAll(".row");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.get("a.link").attributes("href")).toBe("/view/inbox/message/m1");
    expect(rows[1]!.get("a.link").attributes("href")).toBe("/view/inbox/message/m2");

    const boxes = w.findAll('input[type="checkbox"]');
    await boxes[0]!.setValue(true);
    await w.get('button[data-action="read"]').trigger("click");
    await flushPromises();

    expect(ep.thread).not.toHaveBeenCalled();
    expect(ep.patchMessages).toHaveBeenCalledTimes(1);
    expect(ep.patchMessages).toHaveBeenCalledWith(["m1"], { read: true });
  });

  it("patches only the matching message row on notifyThreadPatched", async () => {
    const { w } = await mountMailbox();
    const rows = w.findAll(".row");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.classes()).toContain("unread");
    expect(rows[1]!.classes()).toContain("unread");

    notifyThreadPatched("m1", { unread: 0 });
    await flushPromises();

    const after = w.findAll(".row");
    expect(after[0]!.classes()).not.toContain("unread");
    expect(after[1]!.classes()).toContain("unread");
  });
});

describe("MailboxView empty trash", () => {
  async function mountTrash() {
    ep.threads.mockResolvedValue({ threads: [row({ threadId: "t1", latestId: "m1", subject: "Gone" })], nextCursor: null });
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/view/:view", component: MailboxView }] });
    await router.push("/view/trash");
    await router.isReady();
    const w = mount(MailboxView, { global: { plugins: [router] } });
    mounted.push(w);
    await flushPromises();
    return w;
  }

  it("asks first, then deletes and reloads the list", async () => {
    const w = await mountTrash();
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    ep.emptyTrash.mockResolvedValue(1);
    await w.get('button[data-action="empty-trash"]').trigger("click");
    expect(ep.emptyTrash).not.toHaveBeenCalled();
    ep.threads.mockResolvedValue({ threads: [], nextCursor: null });
    await w.get('button[data-action="empty-trash"]').trigger("click");
    await flushPromises();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(ep.emptyTrash).toHaveBeenCalledTimes(1);
    expect(w.findAll(".row")).toHaveLength(0);
    expect(w.get('button[data-action="empty-trash"]').attributes("disabled")).toBeDefined();
    vi.unstubAllGlobals();
  });

  it("is only in the trash", async () => {
    ep.threads.mockResolvedValue({ threads: [], nextCursor: null });
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/view/:view", component: MailboxView }] });
    await router.push("/view/inbox");
    await router.isReady();
    const w = mount(MailboxView, { global: { plugins: [router] } });
    mounted.push(w);
    await flushPromises();
    expect(w.find('button[data-action="empty-trash"]').exists()).toBe(false);
  });
});

describe("ThreadView single-message mode", () => {
  it("fetches GET /api/messages/:id, marks only that message read, notifies by id, and uses threadId in Reply URL", async () => {
    ep.message.mockResolvedValue({ messages: [msgMeta({ id: "m2", threadId: "t1", read: false })] });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/view/:view", component: blank },
        { path: "/view/:view/message/:id", component: ThreadView },
        { path: "/compose", component: blank },
      ],
    });
    await router.push("/view/inbox/message/m2");
    await router.isReady();
    const w = mount(ThreadView, { global: { plugins: [router] } });
    mounted.push(w);
    await flushPromises();

    expect(ep.message).toHaveBeenCalledWith("m2");
    expect(ep.thread).not.toHaveBeenCalled();
    expect(ep.patchMessages).toHaveBeenCalledWith(["m2"], { read: true });
    expect(threadPatched.value).toMatchObject({ threadId: "m2", patch: { unread: 0 } });
    expect(w.get('a[data-action="reply"]').attributes("href")).toBe("/compose?mode=reply&id=m2&thread=t1");
  });
});

describe("SettingsView threading toggle", () => {
  it("renders Group messages into threads toggle, calls PUT /api/settings/preferences, and updates threading", async () => {
    setThreading(true);
    ep.savePreferences.mockResolvedValue({ threading: false });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/settings", component: SettingsView },
        { path: "/login", component: blank },
      ],
    });
    await router.push("/settings");
    await router.isReady();
    const w = mount(SettingsView, { global: { plugins: [router] } });
    mounted.push(w);
    await flushPromises();

    const label = w.findAll("label").find((l) => l.text().includes("Group messages into threads"));
    expect(label).toBeDefined();
    const checkbox = label!.get('input[type="checkbox"]');
    expect((checkbox.element as HTMLInputElement).checked).toBe(true);

    const before = mailboxChanged.value;
    await checkbox.setValue(false);
    await flushPromises();

    expect(ep.savePreferences).toHaveBeenCalledWith({ threading: false });
    expect(threading.value).toBe(false);
    expect(mailboxChanged.value).toBe(before + 1);
  });
});
