import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import type { FolderCounts } from "../src/api/types";

const { fetchTags, startSync, stopSync } = vi.hoisted(() => ({
  fetchTags: vi.fn(),
  startSync: vi.fn(),
  stopSync: vi.fn(),
}));
const folderCounts = vi.hoisted(() => ({ value: { inbox: 0, all: 0, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} } as FolderCounts }));

vi.mock("../src/api/endpoints", () => ({ tags: (...a: unknown[]) => fetchTags(...a) }));
vi.mock("../src/session", () => ({ getMe: vi.fn().mockResolvedValue({ domain: "example.test", hostname: "h", version: "1", vapidPublicKey: "", threading: true }) }));
vi.mock("../src/mail/sync", async () => {
  const { ref } = await import("vue");
  const counts = ref<FolderCounts>({ inbox: 0, all: 0, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} });
  Object.defineProperty(folderCounts, "value", {
    get: () => counts.value,
    set: (v: FolderCounts) => {
      counts.value = v;
    },
  });
  return { folderCounts: counts, startSync, stopSync };
});

import AppShell from "../src/components/AppShell.vue";

const blank = defineComponent({ render: () => h("div") });

beforeEach(() => {
  fetchTags.mockReset().mockResolvedValue({ tags: [] });
  startSync.mockReset();
  stopSync.mockReset();
  folderCounts.value = { inbox: 0, all: 0, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} };
});

describe("app shell brand", () => {
  it("shows the envelope logo in the top bar, with chrome scanlines on bar and nav", async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/view/:view", component: blank }] });
    await router.push("/view/inbox");
    await router.isReady();
    const Root = defineComponent({ render: () => h(AppShell, null, { default: () => h(RouterView) }) });
    const w = mount(Root, { global: { plugins: [router] } });
    await flushPromises();
    const top = w.find("header.top");
    expect(top.classes()).toContain("chrome");
    expect(top.find('img.logo[src="/logo.svg"]').attributes("alt")).toBe("");
    expect(w.find("nav.nav").classes()).toContain("chrome");
    expect(w.find('nav.nav a[href="/view/spam"]').text()).toBe("Spam");
    expect(top.find("button.compose").classes()).toContain("primary");
    expect(startSync).toHaveBeenCalledTimes(1);
    w.unmount();
    expect(stopSync).toHaveBeenCalledTimes(1);
  });

  it("shows the mail domain instead of the slopmail name in the top bar on wide screens", async () => {
    const mm = vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList,
    );
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/view/:view", component: blank }] });
    await router.push("/view/inbox");
    await router.isReady();
    const Root = defineComponent({ render: () => h(AppShell, null, { default: () => h(RouterView) }) });
    const w = mount(Root, { global: { plugins: [router] } });
    await flushPromises();
    const brand = w.find("header.top a.brand");
    expect(brand.find(".wordmark").text()).toBe("example.test");
    expect(brand.attributes("aria-label")).toBe("example.test inbox");
    expect(brand.attributes("title")).toBe("example.test");
    expect(w.find("header.top").text()).not.toContain("slopmail");
    w.unmount();
    mm.mockRestore();
  });

  it("renders unread counters for all folders and tags when > 0, hides when 0, and formats >= 999 as 999+", async () => {
    fetchTags.mockResolvedValue({
      tags: [
        { id: "t1", name: "Work", color: null },
        { id: "t2", name: "Quiet", color: null },
      ],
    });
    folderCounts.value = {
      inbox: 12,
      all: 16,
      sent: 1,
      archive: 0,
      trash: 999,
      spam: 1200,
      tags: { t1: 4, t2: 0 },
    };

    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/view/:view", component: blank }] });
    await router.push("/view/inbox");
    await router.isReady();
    const Root = defineComponent({ render: () => h(AppShell, null, { default: () => h(RouterView) }) });
    const w = mount(Root, { global: { plugins: [router] } });
    await flushPromises();

    const countIn = (href: string) => {
      const el = w.find(`nav.nav a[href="${href}"] .unread-count`);
      return el.exists() ? el.text() : null;
    };

    expect(countIn("/view/inbox")).toBe("12");
    expect(countIn("/view/all")).toBe("16");
    expect(countIn("/view/sent")).toBe("1");
    // All Mail sits after the tags, directly above Sent.
    const links = w.findAll("nav.nav a").map((a) => a.attributes("href"));
    expect(links.indexOf("/view/all")).toBe(links.indexOf("/view/sent") - 1);
    expect(links.indexOf("/view/all")).toBeGreaterThan(links.indexOf(`/view/${encodeURIComponent("tag:t2")}`));
    expect(countIn("/view/archive")).toBeNull();
    expect(countIn("/view/trash")).toBe("999+");
    expect(countIn("/view/spam")).toBe("999+");
    expect(countIn(`/view/${encodeURIComponent("tag:t1")}`)).toBe("4");
    expect(countIn(`/view/${encodeURIComponent("tag:t2")}`)).toBeNull();

    w.unmount();
  });
});

describe("left-edge swipe on a phone", () => {
  beforeEach(() => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList,
    );
  });
  afterEach(() => vi.restoreAllMocks());

  const swipe = async () => {
    for (const [type, x] of [["touchstart", 5], ["touchmove", 120], ["touchend", 120]] as const) {
      const e = new Event(type, { cancelable: true });
      Object.defineProperty(e, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: 300 }] });
      document.dispatchEvent(e);
    }
    await new Promise((r) => setTimeout(r, 0));
    await flushPromises();
  };
  async function open(...paths: string[]) {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: ["/view/:view", "/view/:view/thread/:id", "/thread/:id", "/search"].map((path) => ({ path, component: blank })),
    });
    for (const p of paths) await router.push(p);
    const w = mount(AppShell, { global: { plugins: [router] }, attachTo: document.body });
    await flushPromises();
    const nav = w.get("nav.nav").element as HTMLElement;
    nav.showPopover = vi.fn();
    return { router, w, nav };
  }

  it("goes back to the folder from a message, without opening the menu", async () => {
    const { router, w, nav } = await open("/view/tag%3At1", "/view/tag%3At1/thread/a");
    await swipe();
    expect(router.currentRoute.value.params).toEqual({ view: "tag:t1" });
    expect(nav.showPopover).not.toHaveBeenCalled();
    w.unmount();
  });

  it("goes to the inbox from a message opened by a notification", async () => {
    const { router, w } = await open("/thread/a");
    await swipe();
    expect(router.currentRoute.value.path).toBe("/view/inbox");
    w.unmount();
  });

  it("opens the menu from a folder", async () => {
    const { router, w, nav } = await open("/view/archive");
    await swipe();
    expect(nav.showPopover).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.path).toBe("/view/archive");
    w.unmount();
  });
});
