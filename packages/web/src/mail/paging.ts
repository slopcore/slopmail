import { readonly, ref, shallowRef, type Ref } from "vue";
import type { ThreadSummary } from "../api/types";

export interface ThreadPager {
  threads: Readonly<Ref<ThreadSummary[]>>;
  loading: Ref<boolean>;
  done: Ref<boolean>;
  needsManualLoad: Ref<boolean>;
  loadMore(): Promise<void>;
  reset(): Promise<void>;
  refresh(): Promise<void>;
  /** Locally patch one loaded row (no refetch). */
  patch(threadId: string, patch: Partial<ThreadSummary>): void;
}

type FetchPage = (cursor?: string) => Promise<{ threads: ThreadSummary[]; nextCursor: string | null }>;

export function createThreadPager(
  fetchPage: FetchPage,
  opts: { maxEmptyPages?: number; keyOf?: (t: ThreadSummary) => string } = {},
): ThreadPager {
  const maxEmpty = opts.maxEmptyPages ?? 5;
  const keyOf = opts.keyOf ?? ((t) => t.threadId);
  const threads = shallowRef<ThreadSummary[]>([]);
  const loading = ref(false);
  const done = ref(false);
  const needsManualLoad = ref(false);
  let cursor: string | undefined;
  let seen = new Set<string>();
  let inflight: Promise<void> | null = null;
  let gen = 0;

  async function run(): Promise<void> {
    const myGen = gen;
    needsManualLoad.value = false;
    loading.value = true;
    try {
      let empties = 0;
      for (;;) {
        let res: Awaited<ReturnType<FetchPage>>;
        try {
          res = await fetchPage(cursor);
        } catch (e) {
          if (myGen !== gen) return; // stale fetch failed after reset(): not our error any more
          throw e;
        }
        if (myGen !== gen) return; // reset() happened meanwhile; drop stale page
        cursor = res.nextCursor ?? undefined;
        const fresh = res.threads.filter((x) => !seen.has(keyOf(x)));
        for (const x of fresh) seen.add(keyOf(x));
        if (fresh.length) threads.value = [...threads.value, ...fresh];
        if (res.nextCursor === null) {
          done.value = true;
          return;
        }
        if (fresh.length) return;
        if (++empties >= maxEmpty) {
          needsManualLoad.value = true;
          return;
        }
      }
    } finally {
      if (myGen === gen) {
        loading.value = false;
        inflight = null;
      }
    }
  }

  function loadMore(): Promise<void> {
    if (inflight) return inflight;
    if (done.value) return Promise.resolve();
    inflight = run();
    return inflight;
  }

  function reset(): Promise<void> {
    gen++;
    inflight = null;
    cursor = undefined;
    seen = new Set();
    threads.value = [];
    done.value = false;
    needsManualLoad.value = false;
    loading.value = false;
    return loadMore();
  }

  async function runRefresh(): Promise<void> {
    const myGen = gen;
    let nextCursor: string | undefined;
    const nextSeen = new Set<string>();
    const nextThreads: ThreadSummary[] = [];
    let nextDone = false;
    let nextNeedsManualLoad = false;
    let empties = 0;
    try {
      for (;;) {
        let res: Awaited<ReturnType<FetchPage>>;
        try {
          res = await fetchPage(nextCursor);
        } catch (e) {
          if (myGen !== gen) return;
          throw e;
        }
        if (myGen !== gen) return;
        nextCursor = res.nextCursor ?? undefined;
        const fresh = res.threads.filter((x) => !nextSeen.has(keyOf(x)));
        for (const x of fresh) nextSeen.add(keyOf(x));
        if (fresh.length) nextThreads.push(...fresh);
        if (res.nextCursor === null) {
          nextDone = true;
          break;
        }
        if (fresh.length) break;
        if (++empties >= maxEmpty) {
          nextNeedsManualLoad = true;
          break;
        }
      }
      if (myGen !== gen) return;
      cursor = nextCursor;
      seen = nextSeen;
      threads.value = nextThreads;
      done.value = nextDone;
      needsManualLoad.value = nextNeedsManualLoad;
    } finally {
      if (myGen === gen) {
        inflight = null;
      }
    }
  }

  function refresh(): Promise<void> {
    gen++;
    loading.value = false;
    inflight = runRefresh();
    return inflight;
  }

  function patch(id: string, p: Partial<ThreadSummary>) {
    threads.value = threads.value.map((t) => (keyOf(t) === id ? { ...t, ...p } : t));
  }

  return { patch, threads: readonly(threads) as Readonly<Ref<ThreadSummary[]>>, loading, done, needsManualLoad, loadMore, reset, refresh };
}
