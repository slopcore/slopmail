import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  url: string;
  readyState = 0; // CONNECTING
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn(() => {
    this.readyState = 3;
  });

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  emitOpen() {
    this.readyState = 1;
    this.onopen?.();
  }

  emitMessage(data: unknown) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }

  emitClose() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function loadSync() {
  vi.resetModules();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const setBadge = vi.fn(async () => {});
  const clearBadge = vi.fn(async () => {});
  const closeAllNotifications = vi.fn(async () => {});
  const setThreading = vi.fn();
  vi.doMock("../src/push/badge", () => ({ setBadge, clearBadge, closeAllNotifications }));
  vi.doMock("../src/session", () => ({ setThreading }));
  const events = await import("../src/mail/events");
  const sync = await import("../src/mail/sync");
  return { sync, events, setBadge, clearBadge, closeAllNotifications, setThreading };
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.unstubAllGlobals();
  document.title = "slopmail";
  setVisibility("visible");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.doUnmock("../src/push/badge");
  vi.doUnmock("../src/session");
});

describe("live sync controller", () => {
  it("opens WebSocket to /api/live, fetches /api/counts, updates folderCounts, title, and badge", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonRes({
          rev: 1,
          changed: true,
          threading: false,
          counts: { inbox: 3, all: 8, sent: 1, archive: 0, trash: 2, spam: 4, tags: { t1: 5 } },
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          rev: 2,
          changed: true,
          threading: true,
          counts: { inbox: 0, all: 0, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { sync, setBadge, setThreading } = await loadSync();
    sync.startSync();
    await vi.advanceTimersByTimeAsync(0);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]!.url).toMatch(/^wss?:\/\/.+\/api\/live$/);
    expect(fetchMock).toHaveBeenCalledWith("/api/counts", expect.objectContaining({ cache: "no-store", credentials: "same-origin" }));
    expect(sync.folderCounts.value).toEqual({ inbox: 3, all: 8, sent: 1, archive: 0, trash: 2, spam: 4, tags: { t1: 5 } });
    // Badge and title count unread across the inbox and every tag (All Mail), not just the inbox.
    expect(document.title).toBe("(8) slopmail");
    expect(setBadge).toHaveBeenCalledWith(8);
    expect(setThreading).toHaveBeenCalledWith(false);

    await sync.syncNow();
    expect(document.title).toBe("slopmail");
    expect(setBadge).toHaveBeenLastCalledWith(0);
    expect(setThreading).toHaveBeenLastCalledWith(true);

    sync.stopSync();
  });

  it("handles WS update messages with ?since=<rev>, bumps mailboxChanged only when rev advances", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonRes({
          rev: 10,
          changed: true,
          threading: true,
          counts: { inbox: 1, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
        }),
      )
      .mockResolvedValueOnce(jsonRes({ rev: 10, changed: false }))
      .mockResolvedValueOnce(
        jsonRes({
          rev: 11,
          changed: true,
          threading: true,
          counts: { inbox: 2, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { sync, events } = await loadSync();
    const initialChanged = events.mailboxChanged.value;
    sync.startSync();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    expect(events.mailboxChanged.value).toBe(initialChanged);

    // changed: false -> should NOT bump mailboxChanged
    ws.emitMessage({ type: "update" });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/counts?since=10", expect.anything());
    expect(events.mailboxChanged.value).toBe(initialChanged);

    // changed: true with rev 11 -> bumps mailboxChanged and updates counts
    ws.emitMessage({ type: "update" });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenNthCalledWith(3, "/api/counts?since=10", expect.anything());
    expect(sync.folderCounts.value.inbox).toBe(2);
    expect(events.mailboxChanged.value).toBe(initialChanged + 1);

    sync.stopSync();
  });

  it("signals only the topics whose revision moved, and not on the first answer", async () => {
    const counts = { inbox: 0, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} };
    const base = { tags: 1, addresses: 1, images: 1, spam: 1, account: 1 };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonRes({ rev: 5, changed: true, threading: true, counts, topics: base }))
      .mockResolvedValueOnce(jsonRes({ rev: 5, changed: false, topics: { ...base, tags: 2, images: 3 } }))
      .mockResolvedValueOnce(jsonRes({ rev: 5, changed: false, topics: { ...base, tags: 2, images: 3, future: 9 } }));
    vi.stubGlobal("fetch", fetchMock);

    const { sync, events } = await loadSync();
    const before = Object.fromEntries(Object.entries(events.liveSignals).map(([k, r]) => [k, r.value]));
    sync.startSync();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    const now = () => Object.fromEntries(Object.entries(events.liveSignals).map(([k, r]) => [k, r.value]));
    expect(now()).toEqual(before);

    // A label added on another device: the hub says "update", the answer carries the new revisions.
    ws.emitMessage({ type: "update" });
    await vi.advanceTimersByTimeAsync(0);
    expect(now()).toEqual({ ...before, tags: before.tags! + 1, images: before.images! + 1 });
    expect(events.tagsChanged.value).toBe(before.tags! + 1);

    // Nothing moved (an unknown topic is ignored).
    ws.emitMessage({ type: "update" });
    await vi.advanceTimersByTimeAsync(0);
    expect(now()).toEqual({ ...before, tags: before.tags! + 1, images: before.images! + 1 });

    sync.stopSync();
  });

  it("on 401 from /api/counts, closes WebSocket, stops timers, resets counts, title, and clears badge", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonRes({
          rev: 5,
          changed: true,
          threading: true,
          counts: { inbox: 4, sent: 1, archive: 0, trash: 0, spam: 0, tags: { t1: 2 } },
        }),
      )
      .mockResolvedValueOnce(jsonRes({ error: "unauthorized" }, 401));
    vi.stubGlobal("fetch", fetchMock);

    const { sync, clearBadge } = await loadSync();
    sync.startSync();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    expect(document.title).toBe("(4) slopmail");

    ws.emitMessage({ type: "update" });
    await vi.advanceTimersByTimeAsync(0);

    expect(ws.close).toHaveBeenCalled();
    expect(sync.folderCounts.value).toEqual({ inbox: 0, all: 0, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} });
    expect(document.title).toBe("slopmail");
    expect(clearBadge).toHaveBeenCalled();

    // Advancing timers should not trigger any further fetches or reconnects
    const callsBefore = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("falls back to periodic polling (30s visible / 180s hidden) when WebSocket fails before opening", async () => {
    const fetchMock = vi.fn(async () =>
      jsonRes({
        rev: 1,
        changed: true,
        threading: true,
        counts: { inbox: 1, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { sync } = await loadSync();
    sync.startSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // WebSocket closes before ever opening (e.g. 503)
    FakeWebSocket.instances[0]!.emitClose();

    // Visible: polls every 30_000 ms
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Switch to hidden: polls every 180_000 ms
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(149_999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    sync.stopSync();
  });

  it("reconnects with exponential backoff after opening and syncs immediately on visibilitychange/online", async () => {
    const fetchMock = vi.fn(async () =>
      jsonRes({
        rev: 1,
        changed: true,
        threading: true,
        counts: { inbox: 1, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { sync } = await loadSync();
    sync.startSync();
    await vi.advanceTimersByTimeAsync(0);
    FakeWebSocket.instances[0]!.emitOpen();

    // First disconnect -> 1s backoff
    FakeWebSocket.instances[0]!.emitClose();
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // Second disconnect -> 2s backoff
    FakeWebSocket.instances[1]!.emitClose();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.instances).toHaveLength(3);

    // Coming online while disconnected reconnects and syncs immediately
    FakeWebSocket.instances[2]!.emitClose();
    const fetchesBefore = fetchMock.mock.calls.length;
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(4);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(fetchesBefore);

    sync.stopSync();
  });

  it("does not fetch when syncNow() is called before startSync() or after stopSync()", async () => {
    const fetchMock = vi.fn(async () =>
      jsonRes({
        rev: 1,
        changed: true,
        threading: true,
        counts: { inbox: 1, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { sync } = await loadSync();
    await sync.syncNow();
    expect(fetchMock).not.toHaveBeenCalled();

    sync.startSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    sync.stopSync();
    await sync.syncNow({ force: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("runs a fresh /api/counts fetch on stopSync() + startSync() while an older fetch is still pending", async () => {
    let resolveOld!: (res: Response) => void;
    let resolveNew!: (res: Response) => void;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => new Promise<Response>((r) => (resolveOld = r)))
      .mockImplementationOnce(() => new Promise<Response>((r) => (resolveNew = r)));
    vi.stubGlobal("fetch", fetchMock);

    const { sync } = await loadSync();
    sync.startSync();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Logout + re-login while the first fetch is still in flight
    sync.stopSync();
    sync.startSync();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Old fetch resolves while new fetch is still pending: must be ignored and must not clear new inflight
    resolveOld(
      jsonRes({
        rev: 1,
        changed: true,
        threading: false,
        counts: { inbox: 99, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.folderCounts.value.inbox).toBe(0);

    // New fetch resolves and applies
    resolveNew(
      jsonRes({
        rev: 2,
        changed: true,
        threading: true,
        counts: { inbox: 4, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.folderCounts.value.inbox).toBe(4);

    sync.stopSync();
  });

  it("closes all notifications when inbox unread count reaches 0", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonRes({
          rev: 1,
          changed: true,
          threading: true,
          counts: { inbox: 2, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          rev: 2,
          changed: true,
          threading: true,
          counts: { inbox: 0, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { sync, closeAllNotifications } = await loadSync();
    sync.startSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(closeAllNotifications).not.toHaveBeenCalled();

    await sync.syncNow();
    expect(closeAllNotifications).toHaveBeenCalledTimes(1);

    sync.stopSync();
  });

  it("syncNow({ force: true, notify: false }) updates counts without bumping mailboxChanged, unless coalesced with notify: true", async () => {
    let resolveSilent!: (res: Response) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonRes({
          rev: 10,
          changed: true,
          threading: true,
          counts: { inbox: 3, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          rev: 11,
          changed: true,
          threading: true,
          counts: { inbox: 2, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
        }),
      )
      .mockImplementationOnce(() => new Promise<Response>((r) => (resolveSilent = r)))
      .mockResolvedValueOnce(jsonRes({ rev: 12, changed: false }));
    vi.stubGlobal("fetch", fetchMock);

    const { sync, events } = await loadSync();
    const initialChanged = events.mailboxChanged.value;
    sync.startSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(sync.folderCounts.value.inbox).toBe(3);
    expect(events.mailboxChanged.value).toBe(initialChanged);

    // Silent forced sync updates counts and rev without bumping mailboxChanged
    await sync.syncNow({ force: true, notify: false });
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/counts", expect.anything());
    expect(sync.folderCounts.value.inbox).toBe(2);
    expect(events.mailboxChanged.value).toBe(initialChanged);

    // Coalescing a notify: true call while a notify: false call is in flight still bumps mailboxChanged
    const p1 = sync.syncNow({ force: true, notify: false });
    const p2 = sync.syncNow();
    resolveSilent(
      jsonRes({
        rev: 12,
        changed: true,
        threading: true,
        counts: { inbox: 1, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} },
      }),
    );
    await Promise.all([p1, p2]);
    expect(sync.folderCounts.value.inbox).toBe(1);
    expect(events.mailboxChanged.value).toBe(initialChanged + 1);

    sync.stopSync();
  });
});
