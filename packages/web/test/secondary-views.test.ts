import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import type { AddressRow, ThreadSummary } from "../src/api/types";

const ep = vi.hoisted(() => ({
  search: vi.fn(),
  tags: vi.fn(),
  createTag: vi.fn(),
  renameTag: vi.fn(),
  deleteTag: vi.fn(),
  addresses: vi.fn(),
  setAddressRule: vi.fn(),
  reviewAddress: vi.fn(),
  passkeys: vi.fn(),
  deletePasskey: vi.fn(),
  passkeyEnrollLink: vi.fn(),
  sessions: vi.fn(),
  revokeSession: vi.fn(),
  logout: vi.fn(),
  updateStatus: vi.fn(async () => ({ current: "1.2.3", latest: "1.2.3", checkedAt: 1, updateAvailable: false, canApply: false, needsCli: false, cliCommand: "", checkError: null })),
  checkForUpdate: vi.fn(),
  applyUpdateStep: vi.fn(),
  health: vi.fn(),
  spamSettings: vi.fn(),
  saveSpamSettings: vi.fn(),
  spamAllowList: vi.fn(),
  removeAllowed: vi.fn(),
  imageAllowList: vi.fn(),
  allowImages: vi.fn(),
  removeImageAllowed: vi.fn(),
  savePreferences: vi.fn(),
  senderTagList: vi.fn(),
  addSenderTag: vi.fn(),
  removeSenderTag: vi.fn(),
}));
vi.mock("../src/api/endpoints", () => ep);
const sess = vi.hoisted(() => ({ clearSession: vi.fn(), getMe: vi.fn() }));
vi.mock("../src/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/session")>();
  return { ...actual, ...sess };
});

const push = vi.hoisted(() => ({ pushState: vi.fn(async (): Promise<string> => "unsupported"), disablePush: vi.fn(async () => "off") }));
vi.mock("../src/push/subscribe", () => ({ pushState: push.pushState, enablePush: vi.fn(), disablePush: push.disablePush }));
const pk_ = vi.hoisted(() => ({ assertPasskey: vi.fn() }));
vi.mock("../src/auth/passkey", () => pk_);

import { ApiError } from "../src/api/client";
import SearchView from "../src/views/SearchView.vue";
import TagsView from "../src/views/TagsView.vue";
import { notifyTagsChanged } from "../src/mail/events";
import AddressesView from "../src/views/AddressesView.vue";
import SettingsView from "../src/views/SettingsView.vue";

const blank = defineComponent({ render: () => h("div") });
async function mountAt(comp: object, path: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/search", component: comp },
      { path: "/tags", component: comp },
      { path: "/addresses", component: comp },
      { path: "/settings", component: comp },
      { path: "/login", component: blank },
      { path: "/thread/:id", component: blank },
    ],
  });
  await router.push(path);
  await router.isReady();
  const w = mount(comp, { global: { plugins: [router] }, attachTo: document.body });
  await flushPromises();
  return { w, router };
}

const thread = (): ThreadSummary => ({
  threadId: "t1", latestId: "m1", latestAt: Date.now(), subject: "Hello there", participants: ["Ann"], snippet: "hi",
  count: 1, unread: 0, recipientLocal: null, newAddress: false, tagIds: [], hasAttachments: false, spamScore: null,
});
const addr = (local: string): AddressRow => ({
  localPart: local, action: "inbox", tagId: null, skipInbox: false, reviewed: false, firstSeen: 1700000000000, messageCount: 3, droppedCount: 1,
});

beforeEach(() => {
  vi.clearAllMocks();
  pk_.assertPasskey.mockResolvedValue({ ok: true, proof: { challengeId: "ch", response: {} } });
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  ep.tags.mockResolvedValue({ tags: [{ id: "g1", name: "Shopping", color: null }] });
  ep.imageAllowList.mockResolvedValue({ addresses: [] });
  ep.senderTagList.mockResolvedValue({ rules: [] });
  sess.getMe.mockResolvedValue({ version: "1.2.3", vapidPublicKey: "KEY", domain: "x", hostname: "x", sendingEnabled: true });
});

describe("SearchView", () => {
  it("searches the q param and renders rows", async () => {
    ep.search.mockResolvedValue({ threads: [thread()] });
    const { w } = await mountAt(SearchView, "/search?q=hello");
    expect(ep.search).toHaveBeenCalledWith("hello");
    expect(w.text()).toContain("Hello there");
  });
  it("makes no request for an empty query and shows a hint", async () => {
    const { w } = await mountAt(SearchView, "/search");
    expect(ep.search).not.toHaveBeenCalled();
    expect(w.text()).toContain("Type something");
  });
  it("shows an empty state", async () => {
    ep.search.mockResolvedValue({ threads: [] });
    const { w } = await mountAt(SearchView, "/search?q=zzz");
    expect(w.text()).toContain("No results");
  });
  it("debounces typing by 250ms", async () => {
    vi.useFakeTimers();
    try {
      ep.search.mockResolvedValue({ threads: [] });
      const { w } = await mountAt(SearchView, "/search");
      await w.find("input").setValue("abc");
      await vi.advanceTimersByTimeAsync(200);
      expect(ep.search).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      await flushPromises();
      expect(ep.search).toHaveBeenCalledWith("abc");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SearchView typing", () => {
  it("keeps trailing space while the route catches up and coalesces keystrokes", async () => {
    vi.useFakeTimers();
    try {
      ep.search.mockResolvedValue({ threads: [] });
      const { w } = await mountAt(SearchView, "/search");
      const inp = w.find("input");
      await inp.setValue("h");
      await inp.setValue("he");
      await inp.setValue("hello ");
      await vi.advanceTimersByTimeAsync(300);
      await flushPromises();
      expect((inp.element as HTMLInputElement).value).toBe("hello ");
      expect(ep.search).toHaveBeenCalledTimes(1);
      expect(ep.search).toHaveBeenCalledWith("hello");
    } finally {
      vi.useRealTimers();
    }
  });
  it("a route-originated q change updates the input and cancels a pending commit", async () => {
    vi.useFakeTimers();
    try {
      ep.search.mockResolvedValue({ threads: [] });
      const { w, router } = await mountAt(SearchView, "/search");
      const inp = w.find("input");
      await inp.setValue("foo");
      await router.push("/search?q=bar");
      await flushPromises();
      expect((inp.element as HTMLInputElement).value).toBe("bar");
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();
      expect(router.currentRoute.value.query.q).toBe("bar");
      expect(ep.search).not.toHaveBeenCalledWith("foo");
    } finally {
      vi.useRealTimers();
    }
  });
  it("Enter searches immediately", async () => {
    vi.useFakeTimers();
    try {
      ep.search.mockResolvedValue({ threads: [] });
      const { w } = await mountAt(SearchView, "/search");
      await w.find("input").setValue("abc");
      await w.find("form").trigger("submit");
      await flushPromises();
      expect(ep.search).toHaveBeenCalledWith("abc");
    } finally {
      vi.useRealTimers();
    }
  });
  it("hides the selection checkbox in results", async () => {
    ep.search.mockResolvedValue({ threads: [thread()] });
    const { w } = await mountAt(SearchView, "/search?q=hello");
    expect(w.find('input[type="checkbox"]').exists()).toBe(false);
  });
});

describe("TagsView", () => {
  it("renames a tag and shows 409 on duplicate", async () => {
    ep.renameTag.mockResolvedValueOnce({ tag: { id: "g1", name: "Shops", color: null } });
    const { w } = await mountAt(TagsView, "/tags");
    await w.find('button[aria-label="Rename Shopping"]').trigger("click");
    await w.find('input[aria-label="Name for Shopping"]').setValue("Shops");
    await w.find("li form").trigger("submit");
    await flushPromises();
    expect(ep.renameTag).toHaveBeenCalledWith("g1", "Shops", null);
    expect(w.text()).toContain("Shops");
    ep.renameTag.mockRejectedValueOnce(new ApiError(409, "duplicate"));
    await w.find('button[aria-label="Rename Shops"]').trigger("click");
    await w.find('input[aria-label="Name for Shops"]').setValue("Other");
    await w.find("li form").trigger("submit");
    await flushPromises();
    expect(w.find('[role="alert"]').text()).toBe("A tag with that name already exists");
  });
  it("lists senders tagged automatically and removes one", async () => {
    ep.senderTagList.mockResolvedValue({ rules: [{ address: "news@shop.com", tagId: "g1", createdAt: 1 }] });
    ep.removeSenderTag.mockResolvedValue({ ok: true });
    const { w } = await mountAt(TagsView, "/tags");
    const sec = w.get("section.senders");
    expect(sec.text()).toContain("news@shop.com");
    expect(sec.text()).toContain("Shopping");
    await sec.get('button[aria-label="Stop tagging mail from news@shop.com as Shopping"]').trigger("click");
    await flushPromises();
    expect(ep.removeSenderTag).toHaveBeenCalledWith("news@shop.com", "g1");
    expect(w.get("section.senders").text()).toContain("No senders yet.");
  });
  it("reloads when tags change on another device", async () => {
    const { w } = await mountAt(TagsView, "/tags");
    expect(w.text()).toContain("Shopping");
    ep.tags.mockResolvedValue({ tags: [{ id: "g1", name: "Shopping", color: null }, { id: "g2", name: "Travel", color: null }] });
    notifyTagsChanged();
    await flushPromises();
    expect(w.text()).toContain("Travel");
  });
  it("confirms before deleting", async () => {
    ep.deleteTag.mockResolvedValue({ ok: true });
    const { w } = await mountAt(TagsView, "/tags");
    await w.find('button[aria-label="Delete Shopping"]').trigger("click");
    await flushPromises();
    expect(w.find("dialog").text()).toContain("Messages keep their other tags; untagged ones return to the inbox");
    expect(ep.deleteTag).not.toHaveBeenCalled();
    await w.findAll("dialog button").find((b) => b.text() === "Delete tag")!.trigger("click");
    await flushPromises();
    expect(ep.deleteTag).toHaveBeenCalledWith("g1");
    expect(w.text()).not.toContain("Shopping");
  });
  it("shows a duplicate-name message on 409", async () => {
    ep.createTag.mockRejectedValue(new ApiError(409, "duplicate"));
    const { w } = await mountAt(TagsView, "/tags");
    await w.find('input[name="name"]').setValue("Shopping");
    await w.find("form.add").trigger("submit");
    await flushPromises();
    expect(w.find('[role="alert"]').text()).toBe("A tag with that name already exists");
  });
});

describe("AddressesView", () => {
  it("loads more with nextCursor and filters unreviewed", async () => {
    ep.addresses
      .mockResolvedValueOnce({ addresses: [addr("a")], nextCursor: "c1" })
      .mockResolvedValueOnce({ addresses: [addr("b")], nextCursor: null })
      .mockResolvedValue({ addresses: [addr("a")], nextCursor: null });
    const { w } = await mountAt(AddressesView, "/addresses");
    expect(w.text()).toContain("a@");
    expect(w.text()).toContain("3 messages");
    await w.findAll("button").find((b) => b.text() === "Load more")!.trigger("click");
    await flushPromises();
    expect(ep.addresses).toHaveBeenLastCalledWith({ cursor: "c1", unreviewed: false });
    expect(w.text()).toContain("b@");
    await w.find('input[type="checkbox"]').setValue(true);
    await flushPromises();
    expect(ep.addresses).toHaveBeenLastCalledWith({ cursor: undefined, unreviewed: true });
  });
  it("Deliver to inbox sends applyToExisting:false", async () => {
    ep.addresses.mockResolvedValue({ addresses: [addr("a")], nextCursor: null });
    ep.setAddressRule.mockResolvedValue({ affected: 0 });
    const { w } = await mountAt(AddressesView, "/addresses");
    await w.find('button[aria-label="Rules for a"]').trigger("click");
    await w.findAll("button").find((b) => b.text() === "Deliver to inbox")!.trigger("click");
    await flushPromises();
    expect(ep.setAddressRule).toHaveBeenCalledWith("a", { action: "inbox", applyToExisting: false });
  });
  it("Mark reviewed calls reviewAddress and hides the button", async () => {
    ep.addresses.mockResolvedValue({ addresses: [addr("a")], nextCursor: null });
    ep.reviewAddress.mockResolvedValue({ ok: true });
    const { w } = await mountAt(AddressesView, "/addresses");
    await w.find('button[aria-label="Mark a reviewed"]').trigger("click");
    await flushPromises();
    expect(ep.reviewAddress).toHaveBeenCalledWith("a");
    expect(w.find('button[aria-label="Mark a reviewed"]').exists()).toBe(false);
  });
  it("opens the rule dialog from Change rule", async () => {
    ep.addresses.mockResolvedValue({ addresses: [addr("a")], nextCursor: null });
    const { w } = await mountAt(AddressesView, "/addresses");
    await w.find('button[aria-label="Rules for a"]').trigger("click");
    await w.findAll("button").find((b) => b.text() === "Auto-delete…")!.trigger("click");
    await flushPromises();
    expect(w.find("dialog.rule-dialog").exists()).toBe(true);
  });
});

describe("SettingsView", () => {
  const pk = (id: string) => ({ id, name: id, transports: [], created_at: 1, last_used_at: null });
  const se = (h: string, current: boolean, passkey_id = "p") => ({ id_hash: h, passkey_id, user_agent: "UA " + h, created_at: 1, expires_at: 2, current });
  beforeEach(() => {
    ep.passkeys.mockResolvedValue({ passkeys: [pk("only")] });
    ep.sessions.mockResolvedValue({ sessions: [se("cur", true), se("other", false)] });
    ep.spamSettings.mockResolvedValue({ enabled: true, threshold: 0.8, available: true });
    ep.spamAllowList.mockResolvedValue({ addresses: [] });
  });
  const shown = (w: Awaited<ReturnType<typeof mountAt>>["w"]) =>
    w.findAll("[data-section]").filter((d) => (d.element as HTMLElement).style.display !== "none").map((d) => d.attributes("data-section"));
  const visible = (w: Awaited<ReturnType<typeof mountAt>>["w"], sel: string) => (w.get(sel).element as HTMLElement).style.display !== "none";
  it("shows one section at a time, chosen by the address", async () => {
    const { w, router } = await mountAt(SettingsView, "/settings#updates");
    expect(shown(w)).toEqual(["updates"]);
    expect(w.find('[data-section="addresses"]').exists()).toBe(false);
    await router.push("/settings#addresses");
    await flushPromises();
    expect(w.get('[data-section="addresses"] h2').text()).toBe("Addresses");
    await router.push("/settings#tags");
    await flushPromises();
    expect(w.get('[data-section="tags"] h2').text()).toBe("Tags");
  });
  it("on a narrow screen, lists every section in groups and opens one with a way back", async () => {
    const { w, router } = await mountAt(SettingsView, "/settings");
    const nav = 'nav[aria-label="Settings sections"]';
    expect(visible(w, nav)).toBe(true);
    expect(visible(w, ".content")).toBe(false);
    expect(w.findAll(`${nav} h2`).map((g) => g.text())).toEqual(["Mail", "Security", "This install"]);
    expect(w.findAll(`${nav} a .title`).map((a) => a.text())).toEqual(["General", "Addresses", "Tags", "Spam", "Account", "Agents", "Domain", "Usage", "Updates"]);
    expect(w.get(`${nav} a`).text()).toContain("Theme, threads, images, notifications");
    await w.get(`${nav} a[href="/settings#spam"]`).trigger("click", { button: 0 });
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe("/settings#spam");
    expect(visible(w, nav)).toBe(false);
    expect(visible(w, ".content")).toBe(true);
    expect(shown(w)).toEqual(["spam"]);
    await w.get("a.back").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe("/settings");
    expect(visible(w, nav)).toBe(true);
  });
  it("on a wide screen, keeps the list beside the section and shows General by default", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    try {
      const { w, router } = await mountAt(SettingsView, "/settings");
      const nav = 'nav[aria-label="Settings sections"]';
      expect(w.classes()).toContain("split");
      expect(visible(w, nav)).toBe(true);
      expect(shown(w)).toEqual(["general"]);
      expect(w.find("a.back").exists()).toBe(false);
      expect(w.get(`${nav} a[aria-current]`).text()).toContain("General");
      await w.get(`${nav} a[href="/settings#usage"]`).trigger("click", { button: 0 });
      await flushPromises();
      expect(router.currentRoute.value.fullPath).toBe("/settings#usage");
      expect(w.get(`${nav} a[aria-current]`).text()).toContain("Usage");
      expect(visible(w, nav)).toBe(true);
    } finally {
      width.mockRestore();
    }
  });
  it("theme radios switch the color scheme", async () => {
    localStorage.removeItem("slopmail.theme");
    const { w } = await mountAt(SettingsView, "/settings");
    const radio = (v: string) => w.find(`input[name="theme"][value="${v}"]`);
    expect((radio("system").element as HTMLInputElement).checked).toBe(true);
    await radio("dark").setValue(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(localStorage.getItem("slopmail.theme")).toBe("dark");
    await radio("system").setValue(true);
    expect(document.documentElement.style.colorScheme).toBe("light dark");
  });
  it("makes a passkey setup link after a passkey check", async () => {
    ep.passkeyEnrollLink.mockResolvedValue({ token: "tok123", expiresAt: Date.now() + 3600000 });
    const { w } = await mountAt(SettingsView, "/settings#account");
    await w.get('[data-section="account"] .enroll-link button').trigger("click");
    await flushPromises();
    expect(pk_.assertPasskey).toHaveBeenCalled();
    expect(ep.passkeyEnrollLink).toHaveBeenCalledWith({ challengeId: "ch", response: {} });
    expect((w.get('input[aria-label="Passkey setup link"]').element as HTMLInputElement).value).toBe(`${location.origin}/enroll#tok123`);
    expect(w.text()).toContain("It works once");
  });

  it("makes no setup link when the passkey check is cancelled", async () => {
    pk_.assertPasskey.mockResolvedValue({ ok: false, reason: "cancelled" });
    const { w } = await mountAt(SettingsView, "/settings#account");
    await w.get('[data-section="account"] .enroll-link button').trigger("click");
    await flushPromises();
    expect(ep.passkeyEnrollLink).not.toHaveBeenCalled();
    expect(w.find('input[aria-label="Passkey setup link"]').exists()).toBe(false);
    expect(w.text()).toContain("Making a setup link needs a passkey to confirm it.");
  });

  it("explains the last-passkey 409", async () => {
    ep.deletePasskey.mockRejectedValue(new ApiError(409, "last_passkey"));
    const { w } = await mountAt(SettingsView, "/settings");
    await w.find('button[aria-label="Delete passkey only"]').trigger("click");
    await flushPromises();
    expect(w.text()).toContain("You can't remove your last passkey");
    expect(w.text()).toContain("only");
  });
  it("deleting a passkey refetches sessions; a gone current session signs out", async () => {
    ep.passkeys.mockResolvedValue({ passkeys: [pk("a"), pk("b")] });
    ep.deletePasskey.mockResolvedValue({ ok: true });
    const { w, router } = await mountAt(SettingsView, "/settings");
    ep.sessions.mockResolvedValueOnce({ sessions: [se("other", false)] });
    await w.find('button[aria-label="Delete passkey a"]').trigger("click");
    await flushPromises();
    expect(ep.sessions).toHaveBeenCalledTimes(2);
    expect(sess.clearSession).toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe("/login");
  });
  it("deleting the current session's passkey disables push before the delete request", async () => {
    ep.passkeys.mockResolvedValue({ passkeys: [pk("a"), pk("b")] });
    ep.sessions.mockResolvedValue({ sessions: [se("cur", true, "a"), se("other", false, "b")] });
    ep.deletePasskey.mockResolvedValue({ ok: true });
    const { w } = await mountAt(SettingsView, "/settings");
    ep.sessions.mockResolvedValueOnce({ sessions: [se("other", false, "b")] });
    await w.find('button[aria-label="Delete passkey a"]').trigger("click");
    await flushPromises();
    expect(push.disablePush).toHaveBeenCalled();
    expect(push.disablePush.mock.invocationCallOrder[0]!).toBeLessThan(ep.deletePasskey.mock.invocationCallOrder[0]!);
  });
  it("deleting the only passkey (server refuses) does not touch push", async () => {
    ep.passkeys.mockResolvedValue({ passkeys: [pk("a")] });
    ep.sessions.mockResolvedValue({ sessions: [se("cur", true, "a")] });
    ep.deletePasskey.mockRejectedValue(new ApiError(409, "last_passkey"));
    const { w } = await mountAt(SettingsView, "/settings");
    await w.find('button[aria-label="Delete passkey a"]').trigger("click");
    await flushPromises();
    expect(push.disablePush).not.toHaveBeenCalled();
    expect(w.text()).toContain("You can't remove your last passkey");
  });
  it("removing a passkey asks for one first; a cancel changes nothing", async () => {
    ep.passkeys.mockResolvedValue({ passkeys: [pk("a"), pk("b")] });
    ep.sessions.mockResolvedValue({ sessions: [se("cur", true, "a")] });
    pk_.assertPasskey.mockResolvedValue({ ok: false, reason: "cancelled" });
    const { w } = await mountAt(SettingsView, "/settings");
    await w.find('button[aria-label="Delete passkey a"]').trigger("click");
    await flushPromises();
    expect(ep.deletePasskey).not.toHaveBeenCalled();
    expect(push.disablePush).not.toHaveBeenCalled();
    expect(w.text()).toContain("Removing a passkey needs a passkey to confirm it.");
  });
  it("a failed delete after dropping push refreshes the push state", async () => {
    ep.passkeys.mockResolvedValue({ passkeys: [pk("a"), pk("b")] });
    ep.sessions.mockResolvedValue({ sessions: [se("cur", true, "a")] });
    ep.deletePasskey.mockRejectedValue(new ApiError(500, "http_500"));
    const { w } = await mountAt(SettingsView, "/settings");
    await flushPromises();
    push.pushState.mockClear();
    await w.find('button[aria-label="Delete passkey a"]').trigger("click");
    await flushPromises();
    expect(push.disablePush).toHaveBeenCalled();
    expect(push.pushState).toHaveBeenCalled();
  });
  it("a failed revoke of the current session refreshes the push state", async () => {
    ep.revokeSession.mockRejectedValue(new ApiError(500, "http_500"));
    const { w } = await mountAt(SettingsView, "/settings");
    await flushPromises();
    push.pushState.mockClear();
    await w.find('button[aria-label="Revoke session UA cur"]').trigger("click");
    await flushPromises();
    expect(push.pushState).toHaveBeenCalled();
    expect(w.text()).toContain("Could not revoke the session.");
  });
  it("deleting another passkey does not touch push", async () => {
    ep.passkeys.mockResolvedValue({ passkeys: [pk("a"), pk("b")] });
    ep.sessions.mockResolvedValue({ sessions: [se("cur", true, "a")] });
    ep.deletePasskey.mockResolvedValue({ ok: true });
    const { w } = await mountAt(SettingsView, "/settings");
    await w.find('button[aria-label="Delete passkey b"]').trigger("click");
    await flushPromises();
    expect(push.disablePush).not.toHaveBeenCalled();
  });
  it("deleting a passkey keeps the page when the current session survives", async () => {
    ep.passkeys.mockResolvedValue({ passkeys: [pk("a"), pk("b")] });
    ep.deletePasskey.mockResolvedValue({ ok: true });
    const { w, router } = await mountAt(SettingsView, "/settings");
    ep.sessions.mockResolvedValueOnce({ sessions: [se("cur", true)] });
    await w.find('button[aria-label="Delete passkey a"]').trigger("click");
    await flushPromises();
    expect(w.text()).not.toContain("UA other");
    expect(router.currentRoute.value.path).toBe("/settings");
  });
  it("a 401 on the sessions refetch is left to the global handler", async () => {
    ep.passkeys.mockResolvedValue({ passkeys: [pk("a"), pk("b")] });
    ep.deletePasskey.mockResolvedValue({ ok: true });
    const { w, router } = await mountAt(SettingsView, "/settings");
    ep.sessions.mockRejectedValueOnce(new ApiError(401, "unauthorized"));
    await w.find('button[aria-label="Delete passkey a"]').trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.path).toBe("/settings");
    expect(sess.clearSession).not.toHaveBeenCalled();
  });
  it("a 404 on revoke removes the row without an error", async () => {
    ep.revokeSession.mockRejectedValue(new ApiError(404, "not_found"));
    const { w } = await mountAt(SettingsView, "/settings");
    await w.find('button[aria-label="Revoke session UA other"]').trigger("click");
    await flushPromises();
    expect(w.text()).not.toContain("UA other");
    expect(w.find('[role="alert"]').exists()).toBe(false);
  });
  it("disables enabling push when the VAPID key is empty", async () => {
    sess.getMe.mockResolvedValue({ version: "1", vapidPublicKey: "", domain: "x", hostname: "x", sendingEnabled: true });
    push.pushState.mockResolvedValue("off");
    const { w } = await mountAt(SettingsView, "/settings");
    const b = w.findAll("button").find((x) => x.text() === "Turn on notifications")!;
    expect(b.attributes("disabled")).toBeDefined();
  });
  it("shows the passkey each session signed in with, when it has a name", async () => {
    ep.sessions.mockResolvedValue({ sessions: [{ ...se("cur", true), passkey_name: "MacBook" }, { ...se("other", false), passkey_name: null }] });
    const { w } = await mountAt(SettingsView, "/settings");
    const rows = w.findAll('section[aria-labelledby="s-se"] li');
    expect(rows[0]!.text()).toContain("Passkey “MacBook”");
    expect(rows[1]!.text()).not.toContain("Passkey");
  });
  it("renders passkeys and sessions while push state is still pending", async () => {
    push.pushState.mockReturnValueOnce(new Promise(() => {}));
    const { w } = await mountAt(SettingsView, "/settings");
    expect(w.text()).toContain("Version 1.2.3");
    expect(w.text()).toContain("UA other");
  });
  it("disables push before logout even when the push state is unknown", async () => {
    push.pushState.mockReturnValueOnce(new Promise(() => {}));
    ep.logout.mockResolvedValue({ ok: true });
    const { w } = await mountAt(SettingsView, "/settings");
    await w.findAll("button").find((b) => b.text() === "Sign out")!.trigger("click");
    await flushPromises();
    expect(push.disablePush).toHaveBeenCalled();
    expect(push.disablePush.mock.invocationCallOrder[0]!).toBeLessThan(ep.logout.mock.invocationCallOrder[0]!);
  });
  it("signs out and routes to /login", async () => {
    ep.logout.mockResolvedValue({ ok: true });
    const { w, router } = await mountAt(SettingsView, "/settings");
    await w.findAll("button").find((b) => b.text() === "Sign out")!.trigger("click");
    await flushPromises();
    expect(ep.logout).toHaveBeenCalled();
    expect(sess.clearSession).toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe("/login");
  });
  it("revoking the current session clears state and routes to /login; others just disappear", async () => {
    ep.revokeSession.mockResolvedValue({ ok: true });
    const { w, router } = await mountAt(SettingsView, "/settings");
    expect(w.text()).toContain("(this device)");
    expect(w.text()).toContain("Version 1.2.3");
    await w.find('button[aria-label="Revoke session UA other"]').trigger("click");
    await flushPromises();
    expect(ep.revokeSession).toHaveBeenCalledWith("other");
    expect(w.text()).not.toContain("UA other");
    expect(router.currentRoute.value.path).toBe("/settings");
    await w.find('button[aria-label="Revoke session UA cur"]').trigger("click");
    await flushPromises();
    expect(push.disablePush).toHaveBeenCalledTimes(1);
    expect(push.disablePush.mock.invocationCallOrder[0]!).toBeLessThan(ep.revokeSession.mock.invocationCallOrder[1]!);
    expect(sess.clearSession).toHaveBeenCalled();
    expect(router.currentRoute.value.path).toBe("/login");
  });

  describe("Spam section", () => {
    const section = (w: Awaited<ReturnType<typeof mountAt>>["w"]) => w.get('section[aria-labelledby="s-sp"]');
    it("shows the toggle, threshold, note and allow list", async () => {
      ep.spamAllowList.mockResolvedValue({ addresses: [{ address: "a@x.test", createdAt: 1 }] });
      const { w } = await mountAt(SettingsView, "/settings");
      const s = section(w);
      expect(s.get("h2").text()).toBe("Spam");
      expect(s.text()).toContain("Check mail for spam");
      expect((s.get('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(true);
      expect((s.get('input[type="checkbox"]').element as HTMLInputElement).disabled).toBe(false);
      const r = s.get('input[type="range"]');
      expect(r.attributes("min")).toBe("50");
      expect(r.attributes("max")).toBe("99");
      expect((r.element as HTMLInputElement).value).toBe("80");
      expect(s.text()).toContain("Unknown senders' mail is sent to Cloudflare Workers AI (Clef) to check. Cloudflare keeps no copy. The free plan covers about 2,000 emails a day.");
      expect(s.text()).toContain("a@x.test");
    });
    it("saves the toggle and the threshold as a fraction", async () => {
      ep.saveSpamSettings.mockResolvedValue({ enabled: false, threshold: 0.8, available: true });
      const { w } = await mountAt(SettingsView, "/settings");
      await section(w).get('input[type="checkbox"]').setValue(false);
      await flushPromises();
      expect(ep.saveSpamSettings).toHaveBeenCalledWith({ enabled: false });
      const r = section(w).get('input[type="range"]');
      (r.element as HTMLInputElement).value = "90";
      await r.trigger("change");
      await flushPromises();
      expect(ep.saveSpamSettings).toHaveBeenLastCalledWith({ threshold: 0.9 });
    });
    it("puts the checkbox back to the saved value when the save fails", async () => {
      ep.saveSpamSettings.mockRejectedValue(new Error("boom"));
      const { w } = await mountAt(SettingsView, "/settings");
      const box = section(w).get('input[type="checkbox"]');
      await box.setValue(false);
      await flushPromises();
      expect(section(w).text()).toContain("Could not save spam settings.");
      expect((box.element as HTMLInputElement).checked).toBe(true);
    });
    it("removes an allowed address", async () => {
      ep.spamAllowList.mockResolvedValue({ addresses: [{ address: "a@x.test", createdAt: 1 }, { address: "b@x.test", createdAt: 2 }] });
      ep.removeAllowed.mockResolvedValue({ ok: true });
      const { w } = await mountAt(SettingsView, "/settings");
      await section(w).findAll("button").find((b) => b.text() === "Remove")!.trigger("click");
      await flushPromises();
      expect(ep.removeAllowed).toHaveBeenCalledWith("a@x.test");
      expect(section(w).text()).not.toContain("a@x.test");
      expect(section(w).text()).toContain("b@x.test");
    });
    it("disables the checkbox when the AI binding is missing", async () => {
      ep.spamSettings.mockResolvedValue({ enabled: false, threshold: 0.8, available: false });
      const { w } = await mountAt(SettingsView, "/settings");
      expect((section(w).get('input[type="checkbox"]').element as HTMLInputElement).disabled).toBe(true);
      expect(section(w).text()).toContain("Spam checking needs the AI binding: run npx slopmail to update this install.");
    });
  });
});

describe("SettingsView remote images", () => {
  it("lists the senders whose images always load and removes one", async () => {
    ep.imageAllowList.mockResolvedValue({ addresses: [{ address: "news@shop.com", createdAt: 1 }] });
    ep.removeImageAllowed.mockResolvedValue({ ok: true });
    const { w } = await mountAt(SettingsView, "/settings");
    await flushPromises();
    const remove = w.get('[aria-label="Stop loading images from news@shop.com"]');
    await remove.trigger("click");
    await flushPromises();
    expect(ep.removeImageAllowed).toHaveBeenCalledWith("news@shop.com");
    expect(w.find('[aria-label="Stop loading images from news@shop.com"]').exists()).toBe(false);
    expect(w.text()).toContain("No senders yet.");
  });
});
