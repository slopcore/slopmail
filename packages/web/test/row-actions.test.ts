// @vitest-environment happy-dom
import { flushPromises, mount, RouterLinkStub } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import ThreadRow from "../src/components/ThreadRow.vue";
import type { ThreadSummary } from "../src/api/types";

vi.mock("vue-router", () => ({ useRoute: () => ({ params: { view: "inbox" } }) }));

const thread = {
  threadId: "t1", latestId: "m1", latestAt: 1, subject: "Hi", participants: ["A"], snippet: "", count: 1, unread: 1,
  recipientLocal: null, newAddress: false, tagIds: [], hasAttachments: false, spamScore: null,
} as ThreadSummary;

const mountRow = (actions: { archive: boolean; trashed: boolean; run: (a: string) => unknown }) =>
  mount(ThreadRow, { props: { thread, selected: false, actions }, global: { stubs: { RouterLink: RouterLinkStub } } });

const coarse = (matches: boolean) =>
  vi.stubGlobal("matchMedia", () => ({ matches, addEventListener() {}, removeEventListener() {} }));

describe("ThreadRow actions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("offers hover buttons for a mouse, with read or unread by state", async () => {
    coarse(false);
    const run = vi.fn();
    const w = mountRow({ archive: true, trashed: false, run });
    for (const a of ["archive", "trash", "read"]) await w.get(`[data-quick="${a}"]`).trigger("click");
    expect(run.mock.calls.map((c) => c[0])).toEqual(["archive", "trash", "read"]);
    expect(w.find('[data-quick="unread"]').exists()).toBe(false);
    expect(w.find(".gap").exists()).toBe(false);
  });

  it.each([
    ["right (towards the start)", 20, "archive"],
    ["left (towards the end)", 780, "trash"],
  ])("on touch, swiping %s past most of the row runs the action once, after the finger lifts", async (_name, to, action) => {
    vi.useFakeTimers();
    coarse(true);
    const run = vi.fn();
    const w = mountRow({ archive: true, trashed: false, run });
    await flushPromises();
    expect(w.find(".quick").exists()).toBe(false);
    const el = w.get(".track").element as HTMLElement;
    Object.defineProperty(el, "clientWidth", { value: 400 });
    const scrollTo = async (x: number) => {
      el.scrollLeft = x;
      await w.get(".track").trigger("scroll");
      await vi.advanceTimersByTimeAsync(200);
    };
    await w.get(".track").trigger("touchstart");
    await scrollTo(to);
    expect(run).not.toHaveBeenCalled(); // still held
    await scrollTo(to < 400 ? 300 : 500); // dragged back before letting go
    await w.get(".track").trigger("touchend");
    await vi.advanceTimersByTimeAsync(200);
    expect(run).not.toHaveBeenCalled();
    await scrollTo(to);
    expect(run.mock.calls).toEqual([[action]]);
    expect(el.scrollLeft).toBe(400); // back at rest, for a row that stays
    vi.useRealTimers();
  });
});

describe("ThreadRow attachments", () => {
  const mountWith = (hasAttachments: boolean) =>
    mount(ThreadRow, { props: { thread: { ...thread, hasAttachments }, selected: false }, global: { stubs: { RouterLink: RouterLinkStub } } });

  it("shows a paperclip with the date when the thread has attachments", () => {
    const w = mountWith(true);
    expect(w.get(".when .clip").text()).toBe("Has attachments");
    expect(w.find(".when .clip svg").exists()).toBe(true);
  });

  it("shows no paperclip without attachments", () => {
    expect(mountWith(false).find(".clip").exists()).toBe(false);
  });
});
