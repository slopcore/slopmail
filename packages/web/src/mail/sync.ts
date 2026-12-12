import { ref } from "vue";
import type { CountsResponse, FolderCounts, TopicRevs } from "../api/types";
import { clearBadge, closeAllNotifications, setBadge } from "../push/badge";
import { setThreading } from "../session";
import { notifyLive, notifyMailboxChanged } from "./events";
import { setFaviconCount } from "./favicon";

const emptyCounts = (): FolderCounts => ({ inbox: 0, all: 0, sent: 0, archive: 0, trash: 0, spam: 0, tags: {} });

export const folderCounts = ref<FolderCounts>(emptyCounts());

const POLL_VISIBLE_MS = 30_000;
const POLL_HIDDEN_MS = 180_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

let active = false;
let generation = 0;
let ws: WebSocket | null = null;
let everOpened = false;
let currentRev: number | null = null;
/** Last topic revisions seen; null until the first answer, which only sets the baseline (views load on mount). */
let currentTopics: TopicRevs | null = null;
let reconnectDelay = RECONNECT_MIN_MS;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;

let inflight: Promise<void> | null = null;
let pendingAgain = false;
let pendingForce = false;
let pendingNotify = false;

function clearTimers(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function closeSocket(): void {
  if (!ws) return;
  const sock = ws;
  ws = null;
  sock.onopen = null;
  sock.onmessage = null;
  sock.onclose = null;
  sock.onerror = null;
  try {
    sock.close();
  } catch {
    // ignore close errors
  }
}

function setDocumentTitle(unread: number): void {
  if (typeof document === "undefined") return;
  document.title = unread > 0 ? `(${unread}) slopmail` : "slopmail";
  void setFaviconCount(unread);
}

function startFallbackPoll(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (!active) return;
  const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  const ms = hidden ? POLL_HIDDEN_MS : POLL_VISIBLE_MS;
  pollTimer = setInterval(() => {
    if (active) void syncNow();
  }, ms);
}

function scheduleReconnect(): void {
  if (!active || reconnectTimer !== null) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (active) connectSocket();
  }, delay);
}

function wsUrl(): string | null {
  if (typeof location === "undefined" || !location.host) return null;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/api/live`;
}

function connectSocket(): void {
  if (!active || ws) return;
  if (typeof WebSocket === "undefined") {
    startFallbackPoll();
    return;
  }
  const url = wsUrl();
  if (!url) {
    startFallbackPoll();
    return;
  }

  let sock: WebSocket;
  try {
    sock = new WebSocket(url);
  } catch {
    if (!everOpened) startFallbackPoll();
    else scheduleReconnect();
    return;
  }
  ws = sock;

  sock.onopen = () => {
    if (ws !== sock || !active) return;
    const wasReconnect = everOpened;
    everOpened = true;
    reconnectDelay = RECONNECT_MIN_MS;
    clearTimers();
    if (wasReconnect) void syncNow();
  };

  sock.onmessage = (event: MessageEvent) => {
    if (ws !== sock || !active) return;
    try {
      const msg = JSON.parse(String(event.data)) as { type?: unknown } | null;
      if (msg && msg.type === "update") void syncNow();
    } catch {
      // ignore malformed messages
    }
  };

  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    if (!active) return;
    if (!everOpened) {
      startFallbackPoll();
    } else {
      scheduleReconnect();
    }
  };

  sock.onerror = () => {
    // Browser fires close after error; no extra action needed here.
  };
}

function onVisibilityChange(): void {
  if (!active) return;
  if (typeof document !== "undefined" && document.visibilityState === "visible") {
    void syncNow();
    if (!ws && everOpened) {
      clearTimers();
      reconnectDelay = RECONNECT_MIN_MS;
      connectSocket();
    } else if (!ws && !everOpened) {
      startFallbackPoll();
    }
  } else if (!ws && !everOpened) {
    startFallbackPoll();
  }
}

function onOnline(): void {
  if (!active) return;
  void syncNow();
  if (!ws) {
    clearTimers();
    reconnectDelay = RECONNECT_MIN_MS;
    connectSocket();
  }
}

async function fetchCounts(force: boolean, notify: boolean, gen: number): Promise<boolean> {
  const url = !force && currentRev !== null ? `/api/counts?since=${currentRev}` : "/api/counts";
  let res: Response;
  try {
    res = await fetch(url, { credentials: "same-origin", cache: "no-store" });
  } catch {
    return false;
  }
  if (gen !== generation) return false;
  if (res.status === 401) {
    stopSync();
    return false;
  }
  if (!res.ok) return false;
  const body = (await res.json().catch(() => null)) as CountsResponse | null;
  if (gen !== generation || !body || typeof body.rev !== "number") return false;
  applyTopics(body.topics);
  if (!body.changed) {
    currentRev = body.rev;
    return true;
  }
  const prevRev = currentRev;
  currentRev = body.rev;
  folderCounts.value = body.counts;
  if (typeof body.threading === "boolean") setThreading(body.threading);
  // Badge and title count unread mail across the inbox and every tag (All Mail), like push notifications.
  const unread = body.counts.all ?? body.counts.inbox;
  setDocumentTitle(unread);
  await setBadge(unread);
  if (unread === 0) await closeAllNotifications();
  if ((notify || pendingNotify) && prevRev !== null && body.rev !== prevRev) {
    notifyMailboxChanged();
  }
  return true;
}

/** Signals every topic whose revision moved since the last answer (another device, or this one, changed it). */
function applyTopics(topics: TopicRevs | undefined): void {
  if (!topics || typeof topics !== "object") return;
  const prev = currentTopics;
  currentTopics = { ...topics };
  if (!prev) return;
  for (const [topic, rev] of Object.entries(topics)) {
    if (typeof rev === "number" && rev !== prev[topic]) notifyLive(topic);
  }
}

export function syncNow(opts?: { force?: boolean; notify?: boolean }): Promise<void> {
  if (!active) return Promise.resolve();
  const force = Boolean(opts?.force);
  const notify = opts?.notify ?? true;
  if (inflight) {
    pendingAgain = true;
    pendingForce = pendingForce || force;
    pendingNotify = pendingNotify || notify;
    return inflight;
  }
  const gen = generation;
  let p: Promise<void> | null = null;
  p = (async () => {
    let nextForce = force;
    let nextNotify = notify;
    try {
      while (true) {
        pendingAgain = false;
        pendingForce = false;
        pendingNotify = false;
        const ok = await fetchCounts(nextForce, nextNotify, gen);
        if (!ok || !pendingAgain || gen !== generation) break;
        nextForce = pendingForce;
        nextNotify = pendingNotify;
      }
    } finally {
      if (inflight === p) inflight = null;
    }
  })();
  inflight = p;
  return p;
}

export function startSync(): void {
  if (active) return;
  active = true;
  generation++;
  everOpened = false;
  reconnectDelay = RECONNECT_MIN_MS;
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
  }
  connectSocket();
  void syncNow();
}

export function stopSync(): void {
  active = false;
  generation++;
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", onVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.removeEventListener("online", onOnline);
  }
  closeSocket();
  clearTimers();
  everOpened = false;
  currentRev = null;
  currentTopics = null;
  reconnectDelay = RECONNECT_MIN_MS;
  inflight = null;
  pendingAgain = false;
  pendingForce = false;
  pendingNotify = false;
  folderCounts.value = emptyCounts();
  setDocumentTitle(0);
  void clearBadge();
}
