// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ToastHost from "../src/components/ToastHost.vue";
import { mailboxChanged } from "../src/mail/events";
import { showToast, toast, undoFor } from "../src/mail/toast";

describe("toast", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    toast.value = null;
  });
  afterEach(() => vi.useRealTimers());

  it("goes away after 5 seconds, but not while hovered", async () => {
    const w = mount(ToastHost);
    showToast("Archived", async () => {});
    await flushPromises();
    await vi.advanceTimersByTimeAsync(4999);
    expect(w.find(".toast").exists()).toBe(true);
    await w.get(".toast").trigger("pointerenter");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w.find(".toast").exists()).toBe(true);
    await w.get(".toast").trigger("pointerleave");
    await vi.advanceTimersByTimeAsync(5000);
    expect(w.find(".toast").exists()).toBe(false);
  });

  it("Undo reverses the changed ids in batches, then refreshes the list", async () => {
    const w = mount(ToastHost);
    const fn = vi.fn(async () => {});
    const ids = Array.from({ length: 501 }, (_, i) => `m${i}`);
    const before = mailboxChanged.value;
    showToast("Moved to trash", undoFor(ids, fn));
    await flushPromises();
    await w.get("button[data-action='undo']").trigger("click");
    await flushPromises();
    expect(fn.mock.calls).toEqual([[ids.slice(0, 500)], [ids.slice(500)]]);
    expect(mailboxChanged.value).toBe(before + 1);
    expect(w.find(".toast").exists()).toBe(false);
  });

  it("offers no undo when nothing changed, and says so when undo fails", async () => {
    expect(undoFor([], vi.fn())).toBeUndefined();
    const w = mount(ToastHost);
    showToast("Archived", () => Promise.reject(new Error("offline")));
    await flushPromises();
    await w.get("button[data-action='undo']").trigger("click");
    await flushPromises();
    expect(w.get(".toast").text()).toContain("Couldn't undo");
  });

  it("shows an offer next to Undo; pressing it replaces the toast with what it did", async () => {
    const w = mount(ToastHost);
    const run = vi.fn(async () => "New mail from a@b.c will be tagged X");
    showToast("Tag added. Always tag mail from a@b.c?", async () => {}, { label: "Always", run });
    await flushPromises();
    expect(w.get("p.sr-only").text()).toContain("Always available");
    await w.get("button[data-action='toast-action']").trigger("click");
    await flushPromises();
    expect(run).toHaveBeenCalledOnce();
    expect(w.get(".toast").text()).toContain("New mail from a@b.c will be tagged X");
    expect(w.find("button[data-action='undo']").exists()).toBe(false);
  });
});
