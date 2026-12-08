import { describe, expect, it, vi } from "vitest";
import { createThreadPager } from "../src/mail/paging";
import type { ThreadSummary } from "../src/api/types";

const t = (id: string): ThreadSummary => ({
  threadId: id, latestId: id, latestAt: 1, subject: id, participants: [], snippet: "", count: 1, unread: 0,
  recipientLocal: null, newAddress: false, tagIds: [], hasAttachments: false, spamScore: null,
});
const page = (threads: ThreadSummary[], nextCursor: string | null) => ({ threads, nextCursor });

describe("createThreadPager", () => {
  it("drains empty pages until a thread arrives", async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(page([], "c1"))
      .mockResolvedValueOnce(page([], "c2"))
      .mockResolvedValueOnce(page([t("t1")], null));
    const p = createThreadPager(f);
    await p.loadMore();
    expect(p.threads.value.map((x) => x.threadId)).toEqual(["t1"]);
    expect(p.done.value).toBe(true);
    expect(f).toHaveBeenCalledTimes(3);
    expect(f.mock.calls.map((c) => c[0])).toEqual([undefined, "c1", "c2"]);
  });

  it("stops after 5 empty pages and resumes on the next call", async () => {
    let n = 0;
    const f = vi.fn(async () => {
      n++;
      return n < 7 ? page([], `c${n}`) : page([t("x")], null);
    });
    const p = createThreadPager(f);
    await p.loadMore();
    expect(f).toHaveBeenCalledTimes(5);
    expect(p.needsManualLoad.value).toBe(true);
    expect(p.done.value).toBe(false);
    await p.loadMore();
    expect(p.needsManualLoad.value).toBe(false);
    expect(p.threads.value).toHaveLength(1);
    expect(p.done.value).toBe(true);
  });

  it("de-duplicates by threadId", async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(page([t("a"), t("b")], "c1"))
      .mockResolvedValueOnce(page([t("b"), t("c")], null));
    const p = createThreadPager(f);
    await p.loadMore();
    await p.loadMore();
    expect(p.threads.value.map((x) => x.threadId)).toEqual(["a", "b", "c"]);
  });

  it("coalesces concurrent loadMore calls", async () => {
    const f = vi.fn().mockResolvedValue(page([t("a")], "c1"));
    const p = createThreadPager(f);
    await Promise.all([p.loadMore(), p.loadMore()]);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("reset clears state and refetches from the start", async () => {
    const f = vi.fn().mockResolvedValue(page([t("a")], null));
    const p = createThreadPager(f);
    await p.loadMore();
    await p.reset();
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[1]?.[0]).toBeUndefined();
    expect(p.threads.value).toHaveLength(1);
  });

  it("ignores a stale fetch that rejects after reset()", async () => {
    let rejectStale!: (e: Error) => void;
    const f = vi.fn()
      .mockImplementationOnce(() => new Promise((_, rej) => (rejectStale = rej)))
      .mockResolvedValue(page([t("new")], null));
    const p = createThreadPager(f);
    const stale = p.loadMore();
    const fresh = p.reset();
    rejectStale(new Error("boom"));
    await expect(stale).resolves.toBeUndefined();
    await fresh;
    expect(p.threads.value.map((x) => x.threadId)).toEqual(["new"]);
  });

  it("drops a stale page that resolves after reset()", async () => {
    let resolveStale!: (v: ReturnType<typeof page>) => void;
    const f = vi.fn()
      .mockImplementationOnce(() => new Promise((res) => (resolveStale = res)))
      .mockResolvedValue(page([t("new")], null));
    const p = createThreadPager(f);
    void p.loadMore();
    await p.reset();
    resolveStale(page([t("old")], "x"));
    await Promise.resolve();
    expect(p.threads.value.map((x) => x.threadId)).toEqual(["new"]);
  });

  it("refresh keeps existing threads visible without flashing loading while page 1 is in flight, then swaps cleanly", async () => {
    let resolveRefresh!: (v: ReturnType<typeof page>) => void;
    const f = vi.fn()
      .mockResolvedValueOnce(page([t("a"), t("b")], "c1"))
      .mockResolvedValueOnce(page([t("c")], null))
      .mockImplementationOnce(() => new Promise((res) => (resolveRefresh = res)))
      .mockResolvedValueOnce(page([t("z")], null));
    const p = createThreadPager(f);
    await p.loadMore();
    await p.loadMore();
    expect(p.threads.value.map((x) => x.threadId)).toEqual(["a", "b", "c"]);
    expect(p.done.value).toBe(true);

    const refreshing = p.refresh();
    // While in flight: existing rows stay intact and loading does not flash
    expect(p.threads.value.map((x) => x.threadId)).toEqual(["a", "b", "c"]);
    expect(p.loading.value).toBe(false);
    expect(f).toHaveBeenNthCalledWith(3, undefined);

    resolveRefresh(page([t("x"), t("y")], "c2"));
    await refreshing;
    expect(p.threads.value.map((x) => x.threadId)).toEqual(["x", "y"]);
    expect(p.done.value).toBe(false);

    // Subsequent loadMore uses the refreshed cursor
    await p.loadMore();
    expect(f).toHaveBeenNthCalledWith(4, "c2");
    expect(p.threads.value.map((x) => x.threadId)).toEqual(["x", "y", "z"]);
    expect(p.done.value).toBe(true);
  });

  it("drops a stale refresh that resolves after reset()", async () => {
    let resolveStale!: (v: ReturnType<typeof page>) => void;
    const f = vi.fn()
      .mockResolvedValueOnce(page([t("a")], null))
      .mockImplementationOnce(() => new Promise((res) => (resolveStale = res)))
      .mockResolvedValueOnce(page([t("fresh")], null));
    const p = createThreadPager(f);
    await p.loadMore();
    const stale = p.refresh();
    await p.reset();
    resolveStale(page([t("stale")], null));
    await stale;
    expect(p.threads.value.map((x) => x.threadId)).toEqual(["fresh"]);
  });
});
