import { ref } from "vue";
import { ApiError } from "../api/client";
import { send, upload } from "../api/endpoints";
import type { Draft } from "./compose";
import { notifyMailboxChanged } from "./events";
import { notice } from "./notice";

/**
 * The Outbox: messages sent while offline wait here (IndexedDB, so they survive closing the app) and go out when
 * the connection comes back. Each keeps its draft's clientId, so a send that reached the server before the
 * connection dropped is never sent twice.
 *
 * public/sw.js reads and flushes the same store on a Background Sync event (Chromium), so mail can go out with the
 * app closed. Keep DB_NAME, STORE, LOCK and the entry shape in step with it.
 */

export const DB_NAME = "slopmail";
export const STORE = "outbox";
export const LOCK = "slopmail-outbox";
export const SYNC_TAG = "slopmail-outbox";

/** A file picked while offline: uploaded just before its message is sent. */
export interface PendingFile {
  name: string;
  type: string;
  blob: Blob;
}

export interface OutboxEntry {
  clientId: string;
  createdAt: number;
  draft: Omit<Draft, "clientId">;
  files: PendingFile[];
  /** queued: will be tried again. failed: the server refused it; the user has to edit or delete it. */
  state: "queued" | "failed";
  error?: string;
  attempts: number;
  /** Not tried again before this time (backoff after a server error). */
  nextAt: number;
}

export interface OutboxStore {
  all(): Promise<OutboxEntry[]>;
  get(id: string): Promise<OutboxEntry | undefined>;
  put(e: OutboxEntry): Promise<void>;
  delete(id: string): Promise<void>;
  clear(): Promise<void>;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (!dbp) {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE, { keyPath: "clientId" });
    };
    dbp = req(open);
    dbp.catch(() => (dbp = null));
  }
  return dbp;
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return req(fn(d.transaction(STORE, mode).objectStore(STORE)));
}

export const idbStore: OutboxStore = {
  all: () => tx("readonly", (s) => s.getAll() as IDBRequest<OutboxEntry[]>),
  get: (id) => tx("readonly", (s) => s.get(id) as IDBRequest<OutboxEntry | undefined>),
  put: async (e) => void (await tx("readwrite", (s) => s.put(e))),
  delete: async (id) => void (await tx("readwrite", (s) => s.delete(id))),
  clear: async () => void (await tx("readwrite", (s) => s.clear())),
};

export function memoryStore(): OutboxStore {
  const m = new Map<string, OutboxEntry>();
  // Blobs are immutable, so they are shared rather than cloned.
  const copy = (e: OutboxEntry): OutboxEntry => ({ ...structuredClone({ ...e, files: [] }), files: e.files.map((f) => ({ ...f })) });
  return {
    all: async () => [...m.values()].map(copy),
    get: async (id) => (m.has(id) ? copy(m.get(id)!) : undefined),
    put: async (e) => void m.set(e.clientId, copy(e)),
    delete: async (id) => void m.delete(id),
    clear: async () => m.clear(),
  };
}

let store: OutboxStore = typeof indexedDB === "undefined" ? memoryStore() : idbStore;
/** Tests swap in memoryStore(). */
export function setOutboxStore(s: OutboxStore): void {
  store = s;
}

/** What the UI shows: every entry, oldest first. */
export const outbox = ref<OutboxEntry[]>([]);
/** Set while a flush is running. */
export const flushing = ref(false);

export async function refreshOutbox(): Promise<void> {
  try {
    outbox.value = (await store.all()).sort((a, b) => a.createdAt - b.createdAt);
  } catch {
    // no IndexedDB (private mode in some browsers): nothing queued
  }
}

/** Ask the service worker to flush when the connection returns, even if the app is closed (Chromium only). */
async function registerSync(): Promise<void> {
  try {
    const reg = (await navigator.serviceWorker?.ready) as (ServiceWorkerRegistration & { sync?: { register(t: string): Promise<void> } }) | undefined;
    await reg?.sync?.register(SYNC_TAG);
  } catch {
    // no Background Sync: the page flushes when it is next open and online
  }
}

/** Queues a draft (with any files not yet uploaded) and tries to send it straight away. */
export async function enqueue(d: Draft, files: PendingFile[] = []): Promise<void> {
  const { clientId, ...draft } = d;
  await store.put({
    clientId,
    createdAt: Date.now(),
    draft: structuredClone({ ...draft, to: [...d.to], cc: [...d.cc], bcc: [...d.bcc], uploads: d.uploads.map((u) => ({ ...u })) }),
    // Plain copies: callers may pass Vue reactive proxies, which IndexedDB can't clone.
    files: files.map((f) => ({ name: f.name, type: f.type, blob: f.blob })),
    state: "queued",
    attempts: 0,
    nextAt: 0,
  });
  await refreshOutbox();
  void registerSync();
  if (navigator.onLine !== false) void flushOutbox();
}

export async function removeFromOutbox(id: string): Promise<void> {
  await store.delete(id);
  await refreshOutbox();
}

export function getOutboxEntry(id: string): Promise<OutboxEntry | undefined> {
  return store.get(id);
}

/** "Send now": clears any backoff and tries again. */
export async function retryNow(id: string): Promise<void> {
  const e = await store.get(id);
  if (!e) return;
  await store.put({ ...e, state: "queued", nextAt: 0 });
  await refreshOutbox();
  await flushOutbox();
}

/** Signed-out: drop the queue (on sign-out only, not on an expired session, which keeps it for after sign-in). */
export async function clearOutbox(): Promise<void> {
  try {
    await store.clear();
  } catch {
    // nothing stored
  }
  outbox.value = [];
}

const BACKOFF_MAX = 60 * 60 * 1000;
export const backoff = (attempts: number): number => Math.min(BACKOFF_MAX, 30_000 * 2 ** Math.max(0, attempts - 1));

type Step = "sent" | "stop" | "next";

const refusal = (status: number): string =>
  ({
    400: "Rejected as invalid. Check the addresses and attachments (an attachment uploaded over a day ago has expired).",
    404: "The message you're replying to no longer exists.",
    409: "Sending isn't set up for this domain.",
    413: "The message is too large to send.",
  })[status] ?? `Sending failed (${status}).`;

/** One entry: uploads its files (saving progress as it goes), then sends. */
async function sendOne(e: OutboxEntry): Promise<Step> {
  try {
    while (e.files.length) {
      const f = e.files[0]!;
      const r = await upload(new File([f.blob], f.name, { type: f.type }));
      e.draft.uploads.push({ id: r.id, filename: r.filename, size: r.size });
      e.files.shift();
      await store.put(e);
    }
    const d = e.draft;
    await send({
      fromLocal: d.fromLocal,
      ...(d.fromName ? { fromName: d.fromName } : {}),
      to: d.to,
      cc: d.cc,
      bcc: d.bcc,
      subject: d.subject,
      text: d.text,
      ...(d.replyToMessageId ? { replyToMessageId: d.replyToMessageId } : {}),
      uploadIds: d.uploads.map((u) => u.id),
      clientId: e.clientId,
    });
    await store.delete(e.clientId);
    return "sent";
  } catch (err) {
    const status = err instanceof ApiError ? err.status : 0;
    // Offline, or signed out (the 401 handler already sent the user to sign in): try again later, untouched.
    if (status === 0 || status === 401) return "stop";
    if (status >= 500 || status === 429) {
      e.attempts++;
      e.nextAt = Date.now() + backoff(e.attempts);
      e.error = "The server couldn't send it. It will try again.";
    } else {
      e.state = "failed";
      e.error = refusal(status);
    }
    await store.put(e);
    return "next";
  }
}

async function withLock(fn: () => Promise<void>): Promise<void> {
  const locks = (navigator as { locks?: { request(n: string, o: { ifAvailable: boolean }, f: (l: unknown) => Promise<void>): Promise<void> } }).locks;
  // ifAvailable: if the service worker (or another tab) is already flushing, leave it to it.
  if (locks) await locks.request(LOCK, { ifAvailable: true }, async (l) => (l ? fn() : undefined));
  else await fn();
}

let running: Promise<void> | null = null;

/** Sends whatever is due. Safe to call often: concurrent calls share one run. */
export function flushOutbox(): Promise<void> {
  if (running) return running;
  running = (async () => {
    flushing.value = true;
    const sent: OutboxEntry[] = [];
    try {
      await withLock(async () => {
        const now = Date.now();
        const due = (await store.all()).filter((e) => e.state === "queued" && e.nextAt <= now).sort((a, b) => a.createdAt - b.createdAt);
        for (const e of due) {
          const step = await sendOne(e);
          if (step === "sent") sent.push(e);
          if (step === "stop") break;
        }
      });
    } catch {
      // storage error: try again on the next trigger
    } finally {
      flushing.value = false;
      running = null;
      await refreshOutbox();
    }
    if (sent.length) {
      notifyMailboxChanged();
      notice.value = sent.length === 1 ? `Sent "${sent[0]!.draft.subject || "(no subject)"}" from the Outbox.` : `Sent ${sent.length} messages from the Outbox.`;
    }
  })();
  return running;
}

let timer: ReturnType<typeof setInterval> | null = null;
const onVisible = () => {
  if (document.visibilityState === "visible") void flushOutbox();
};
const onOnline = () => void flushOutbox();
const onSwMessage = (e: MessageEvent) => {
  const t = (e.data as { type?: unknown } | null)?.type;
  if (t === "flush-outbox") void flushOutbox();
  if (t === "outbox-changed") void refreshOutbox();
};

/** Started by AppShell on signed-in routes: flushes now, on reconnect, on returning to the app, and every minute. */
export function startOutbox(): void {
  if (timer) return;
  void refreshOutbox().then(() => {
    if (outbox.value.length) void flushOutbox();
  });
  window.addEventListener("online", onOnline);
  document.addEventListener("visibilitychange", onVisible);
  navigator.serviceWorker?.addEventListener("message", onSwMessage);
  timer = setInterval(() => {
    if (outbox.value.some((e) => e.state === "queued")) void flushOutbox();
  }, 60_000);
}

export function stopOutbox(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  window.removeEventListener("online", onOnline);
  document.removeEventListener("visibilitychange", onVisible);
  navigator.serviceWorker?.removeEventListener("message", onSwMessage);
}
