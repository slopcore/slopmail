<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { useRoute } from "vue-router";
import { ApiError } from "../api/client";
import { addresses, allowSenders, emptyTrash, markSpam, notSpam, patchMessages, tagMessages, tags as fetchTags, undoNotSpam, thread as fetchThread } from "../api/endpoints";
import type { MessageSet, Tag, ThreadSummary, View } from "../api/types";
import NavIcon from "../components/NavIcon.vue";
import NewAddressBanner from "../components/NewAddressBanner.vue";
import SpamReleaseDialog from "../components/SpamReleaseDialog.vue";
import TaggedUnreadButton from "../components/TaggedUnreadButton.vue";
import ThreadRow, { type RowActions } from "../components/ThreadRow.vue";
import { usePaneResize } from "../composables/usePaneResize";
import { rowDrag, type DropTarget } from "../mail/drag";
import { mailboxChanged, notifyMessagesTagged, tagsChanged, threadPatched } from "../mail/events";
import { allowUndo, showToast, undoFor, type Toast } from "../mail/toast";
import { alwaysTagSender, hasSenderTag, loadSenderTags } from "../mail/senderTags";
import { createThreadPager, type ThreadPager } from "../mail/paging";
import { threads as fetchThreads } from "../api/endpoints";
import { threading } from "../session";

const rowKey = (t: ThreadSummary) => (threading.value ? t.threadId : t.latestId);

const route = useRoute();
const view = computed(() => String(route.params.view ?? "inbox") as View);
const inTrash = computed(() => view.value === "trash");
const inSpam = computed(() => view.value === "spam");
const canMarkSpam = computed(() => !["spam", "sent", "trash"].includes(view.value));
const title = computed(() => {
  if (view.value === "all") return "All Mail";
  if (!view.value.startsWith("tag:")) return view.value.charAt(0).toUpperCase() + view.value.slice(1);
  return tagList.value.find((t) => `tag:${t.id}` === view.value)?.name ?? "Tag";
});
const threadOpts = () => (inSpam.value ? { spam: true } : { trash: inTrash.value });

const pager = shallowRef<ThreadPager>();
const error = ref<"unknown" | "failed" | null>(null);
const selected = ref(new Set<string>());
// The last row picked: a shift-click selects everything between it and the clicked row.
let anchor: string | null = null;
const tagList = ref<Tag[]>([]);
const counts = ref(new Map<string, number>());
const countsLoaded = ref(false);
const busy = ref(false);
const sentinel = ref<HTMLElement | null>(null);
const mailbox = ref<HTMLElement | null>(null);
const pane = usePaneResize(mailbox, { storageKey: "slopmail.listWidth", minWidthRem: 18, minOtherRem: 20 });
const mailboxStyle = computed(() => (pane.width.value !== null ? { "--list-width": `${pane.width.value}px` } : undefined));
let observer: IntersectionObserver | undefined;
let intersecting = false;

async function load(p: ThreadPager, fn: () => Promise<void>) {
  error.value = null;
  try {
    await fn();
  } catch (e) {
    if (pager.value !== p) return;
    error.value = e instanceof ApiError && e.status === 400 ? "unknown" : "failed";
  }
}

function open(v: View) {
  const p = createThreadPager((cursor) => fetchThreads(v, cursor), { keyOf: rowKey });
  pager.value = p;
  selected.value = new Set();
  anchor = null;
  void kick(p, () => p.loadMore());
}
watch(view, open, { immediate: true });

function more() {
  const p = pager.value;
  if (!p || error.value || p.done.value || p.needsManualLoad.value || p.loading.value) return;
  void kick(p, () => p.loadMore());
}

async function kick(p: ThreadPager, fn: () => Promise<void>) {
  await load(p, fn);
  // The observer only fires on changes: if the sentinel is still on screen, keep going.
  if (pager.value === p && intersecting) more();
}
function manualMore() {
  const p = pager.value;
  if (p) void load(p, () => p.loadMore());
}

const loadTags = () => void fetchTags().then((r) => (tagList.value = r.tags)).catch(() => {});
watch(tagsChanged, loadTags);
onMounted(() => {
  loadTags();
  if (typeof IntersectionObserver !== "undefined") {
    observer = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1];
      if (!last) return;
      intersecting = last.isIntersecting;
      if (intersecting) more();
    });
    if (sentinel.value) observer.observe(sentinel.value);
  }
});
// The sentinel is recreated (v-else) after an unknown-folder view; always observe the current element.
watch(sentinel, (el, old) => {
  if (old) observer?.unobserve(old);
  intersecting = false;
  if (el) observer?.observe(el);
});
onBeforeUnmount(() => observer?.disconnect());

watch(mailboxChanged, () => void refresh());
watch(threading, () => {
  selected.value = new Set();
  anchor = null;
});
watch(threadPatched, (e) => {
  if (e) pager.value?.patch(e.threadId, e.patch);
});

const rows = computed(() => pager.value?.threads.value ?? []);

// Existing-message counts for the rule dialog come from GET /api/addresses (no per-address endpoint).
watch(rows, async (r) => {
  if (countsLoaded.value || !r.some((t) => t.newAddress)) return;
  countsLoaded.value = true;
  try {
    const page = await addresses({ unreviewed: true });
    counts.value = new Map(page.addresses.map((a) => [a.localPart, a.messageCount]));
  } catch {
    // fall back to the unnumbered phrasing
  }
});

// One banner per new address: only the first row for each recipientLocal carries it.
const bannerFor = computed(() => {
  const seen = new Set<string>();
  const ids = new Set<string>();
  for (const t of rows.value) {
    if (!t.newAddress || !t.recipientLocal || seen.has(t.recipientLocal)) continue;
    seen.add(t.recipientLocal);
    ids.add(rowKey(t));
  }
  return ids;
});

function spanTo(id: string): { span: string[]; base: string | null } {
  const ids = rows.value.map(rowKey);
  const base = anchor ?? (typeof route.params.id === "string" ? route.params.id : null);
  const from = base !== null ? ids.indexOf(base) : -1;
  const to = ids.indexOf(id);
  if (from >= 0 && to >= 0) return { span: ids.slice(Math.min(from, to), Math.max(from, to) + 1), base };
  return { span: [id], base: null };
}

function toggle(id: string, on: boolean, range = false) {
  const s = new Set(selected.value);
  const span = range ? spanTo(id).span : [id];
  for (const x of span) {
    if (on) s.add(x);
    else s.delete(x);
  }
  selected.value = s;
  anchor = id;
}

function pick(id: string, shift: boolean, mod: boolean) {
  if (shift) {
    const { span, base } = spanTo(id);
    const s = mod ? new Set(selected.value) : new Set<string>();
    for (const x of span) s.add(x);
    selected.value = s;
    anchor = base ?? id;
    return;
  }
  if (mod) {
    const s = new Set(selected.value);
    if (s.has(id)) s.delete(id);
    else s.add(id);
    selected.value = s;
    anchor = id;
    return;
  }
  selected.value = new Set();
  anchor = id;
}

type Pick = "all" | "inbound" | "latestInbound";

interface Done {
  message: string;
  /** Reverses the action for a batch of ids. */
  undo?: (ids: string[]) => Promise<unknown>;
  /** For an action whose server reply says what to reverse, instead of `undo`. */
  undoAll?: () => Toast["undo"];
  /** Which messages the action will really change, so undo leaves the others alone. */
  changes?: (m: { id: string; read: boolean; archived: boolean; tagIds: string[] }) => boolean;
  /** A follow-up offer on the toast. */
  action?: Toast["action"];
}

/**
 * Runs `fn` over the selected threads' message ids (500 at a time). `pick` chooses which messages of each thread:
 * all of them, only those we received, or just the newest one we received.
 */
async function forSelected(fn: (ids: string[]) => Promise<unknown>, done: Done, pick: Pick = "all", keys = [...selected.value]) {
  if (busy.value || !keys.length) return;
  busy.value = true;
  error.value = null;
  const changed: string[] = [];
  try {
    if (!threading.value) {
      const ids = keys;
      const byKey = new Map(rows.value.map((t) => [rowKey(t), t]));
      const state = (id: string) => ({ id, read: !byKey.get(id)?.unread, archived: view.value === "archive", tagIds: byKey.get(id)?.tagIds ?? [] });
      changed.push(...ids.filter((id) => done.changes?.(state(id)) ?? true));
      for (let i = 0; i < ids.length; i += 500) await fn(ids.slice(i, i + 500));
    } else {
      for (const id of keys) {
        const { messages } = await fetchThread(id, threadOpts());
        let targets = messages.filter((m) => pick === "all" || m.direction === "in");
        if (pick === "latestInbound") targets = targets.slice(-1);
        const ids = targets.map((m) => m.id);
        changed.push(...targets.filter((m) => done.changes?.(m) ?? true).map((m) => m.id));
        for (let i = 0; i < ids.length; i += 500) await fn(ids.slice(i, i + 500));
      }
    }
    selected.value = new Set([...selected.value].filter((k) => !keys.includes(k)));
    anchor = null;
    showToast(done.message, done.undoAll ? done.undoAll() : done.undo && undoFor(changed, done.undo), done.action);
    await refresh();
  } catch {
    error.value = "failed";
  } finally {
    busy.value = false;
  }
}

const patch = (set: MessageSet) => (ids: string[]) => patchMessages(ids, set);
const act = (set: MessageSet, done: Done, keys?: string[]) => forSelected(patch(set), done, "all", keys);
const archive = (keys?: string[]) => act({ archived: true }, { message: "Archived", undo: patch({ archived: false }), changes: (m) => !m.archived }, keys);
const trash = (keys?: string[]) => act({ trashed: true }, { message: "Moved to trash", undo: patch({ trashed: false }) }, keys);
const restore = (keys?: string[]) => act({ trashed: false }, { message: "Restored", undo: patch({ trashed: true }) }, keys);
const markRead = (keys?: string[]) => act({ read: true }, { message: "Marked as read", undo: patch({ read: false }), changes: (m) => !m.read }, keys);
const markUnread = (keys?: string[]) => act({ read: false }, { message: "Marked as unread", undo: patch({ read: true }), changes: (m) => m.read }, keys);
const actNotSpam = (keys?: string[]) => forSelected((ids) => notSpam(ids), { message: "Marked as not spam", undo: (ids) => undoNotSpam(ids) }, "inbound", keys);
function actAllow() {
  const allow = allowUndo(undoNotSpam);
  return forSelected(async (ids) => allow.record(await allowSenders(ids, true)), { message: "Sender allowed", undoAll: allow.undo }, "inbound");
}
// Only the newest inbound message of each thread: older messages in a conversation may be mail you want.
const actMarkSpam = (keys?: string[]) => forSelected((ids) => markSpam(ids), { message: "Moved to spam", undo: notSpam }, "latestInbound", keys);

// Hover buttons and swipes act on their own row only.
const rowActions = (key: string): RowActions => ({
  archive: view.value !== "archive" && !inSpam.value,
  trashed: inTrash.value,
  run: (action) => ({ archive, trash, restore, read: markRead, unread: markUnread })[action]([key]),
});

// Dragging a row to a sidebar folder. A selected row takes the whole selection with it.
function accepts(target: DropTarget): boolean {
  const v = view.value;
  if (target === v) return false;
  if (target === "inbox") return v !== "sent";
  if (target === "spam") return canMarkSpam.value;
  return true;
}
type Step = (ids: string[]) => Promise<unknown>;
interface Allow {
  allow: boolean;
}
/**
 * Moving mail out of Spam or Trash: take it out, then do what was asked (spam can't be archived and neither folder's
 * mail shows under a tag). Undo puts it back where it was, and takes back any allow listing.
 */
function rescue(keys: string[], message: string, then?: Step, undoThen?: Step, choice?: Allow) {
  const spam = inSpam.value;
  const trusted = spam && choice?.allow ? allowUndo(undoNotSpam) : null;
  const out: Step = trusted
    ? async (ids) => trusted.record(await allowSenders(ids, true))
    : spam
      ? (ids) => notSpam(ids)
      : patch({ trashed: false });
  const moved: string[] = [];
  const fn = async (ids: string[]) => {
    await out(ids);
    await then?.(ids);
    moved.push(...ids);
  };
  const undoAll = (): Toast["undo"] => {
    const reverseThen = undoThen && undoFor(moved, undoThen);
    const back = trusted ? trusted.undo() : undoFor(moved, spam ? (ids) => undoNotSpam(ids) : patch({ trashed: true }));
    return (
      back &&
      (async () => {
        await reverseThen?.();
        await back();
      })
    );
  };
  return forSelected(fn, { message, undoAll }, spam ? "inbound" : "all", keys);
}

// A drop out of Spam waits here for the dialog's answer.
const releasing = ref<{ target: DropTarget; keys: string[]; senders: string[] } | null>(null);
function release(choice: Allow) {
  const r = releasing.value;
  releasing.value = null;
  if (r) void move(r.target, r.keys, choice);
}
watch(view, () => (releasing.value = null));

function drop(target: DropTarget, keys: string[]) {
  if (inSpam.value && target !== "trash") {
    const dragged = rows.value.filter((t) => keys.includes(rowKey(t)));
    releasing.value = { target, keys, senders: [...new Set(dragged.flatMap((t) => t.participants))] };
    return;
  }
  void move(target, keys);
}
function move(target: DropTarget, keys: string[], choice?: Allow) {
  if (target === "trash") return trash(keys);
  if (target === "spam") return actMarkSpam(keys);
  const stuck = inSpam.value || inTrash.value;
  if (target === "inbox") {
    if (inSpam.value) return rescue(keys, "Moved to inbox", undefined, undefined, choice);
    if (inTrash.value) return restore(keys);
    return toInbox(keys);
  }
  if (target === "archive") {
    if (!stuck) return archive(keys);
    // Undoing spam clears the archive flag by itself; trashed mail has to be unarchived.
    return rescue(keys, "Archived", patch({ archived: true }), inTrash.value ? patch({ archived: false }) : undefined, choice);
  }
  const tag = target.slice("tag:".length);
  // The open message isn't reloaded after a list action: tell it, so its tag chips match.
  const add: Step = async (ids) => {
    await tagMessages(ids, [tag]);
    notifyMessagesTagged(ids, [tag]);
  };
  const untag: Step = async (ids) => {
    await tagMessages(ids, undefined, [tag]);
    notifyMessagesTagged(ids, [], [tag]);
  };
  if (stuck) return rescue(keys, "Tag added", add, untag, choice);
  return tagDropped(tag, keys, add, untag);
}

/** Groups message ids by the tags they had, for one tag call per tag. */
function byTag(ids: string[], tagsOf: Map<string, string[]>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const id of ids) for (const t of tagsOf.get(id) ?? []) out.set(t, [...(out.get(t) ?? []), id]);
  return out;
}

// The inbox is untagged mail, so moving mail there un-archives it and takes its tags off. Undo puts both back.
function toInbox(keys: string[]) {
  const tagsOf = new Map<string, string[]>();
  const archived: string[] = [];
  const untagged: string[] = [];
  const changes = (m: { id: string; archived: boolean; tagIds: string[] }) => {
    if (m.tagIds.length) tagsOf.set(m.id, m.tagIds);
    if (m.archived) archived.push(m.id);
    return m.archived || m.tagIds.length > 0;
  };
  const fn = async (ids: string[]) => {
    await patchMessages(ids, { archived: false });
    for (const [t, tids] of byTag(ids, tagsOf)) await tagMessages(tids, undefined, [t]);
    untagged.push(...ids.filter((id) => tagsOf.has(id)));
  };
  const undoAll = (): Toast["undo"] => {
    if (!archived.length && !untagged.length) return undefined;
    return async () => {
      for (const [t, tids] of byTag(untagged, tagsOf)) for (let i = 0; i < tids.length; i += 500) await tagMessages(tids.slice(i, i + 500), [t]);
      await undoFor(archived, patch({ archived: true }))?.();
    };
  };
  return forSelected(fn, { message: "Moved to inbox", undoAll, changes }, "all", keys);
}

// Tagging rows that all came from one sender also offers to tag that sender's new mail the same way.
async function tagDropped(tag: string, keys: string[], add: Step, untag: Step) {
  const dragged = rows.value.filter((t) => keys.includes(rowKey(t)));
  const from = view.value === "sent" ? [] : [...new Set(dragged.map((t) => t.sender?.address.toLowerCase() ?? ""))];
  const sender = from.length === 1 && from[0] ? from[0] : null;
  if (sender) await loadSenderTags().catch(() => {});
  const name = tagList.value.find((t) => t.id === tag)?.name;
  const action: Toast["action"] =
    sender && name && !hasSenderTag(sender, tag)
      ? { label: "Always", run: async () => (await alwaysTagSender(sender, tag), `New mail from ${sender} will be tagged ${name}`) }
      : undefined;
  const message = action ? `Tag added. Always tag mail from ${sender}?` : "Tag added";
  return forSelected(add, { message, undo: untag, changes: (m) => !m.tagIds?.includes(tag), action }, "all", keys);
}
function startDrag(key: string) {
  const keys = selected.value.has(key) ? [...selected.value] : [key];
  rowDrag.value = { accepts, drop: (t) => drop(t, keys) };
}

// Deleting forever can't be undone, so it asks first and has no toast.
const emptyFailed = ref(false);
async function emptyTrashNow() {
  if (!confirm("Delete everything in the trash forever? This can't be undone.")) return;
  busy.value = true;
  emptyFailed.value = false;
  try {
    await emptyTrash();
    selected.value = new Set();
  } catch {
    emptyFailed.value = true;
  } finally {
    busy.value = false;
    await refresh();
  }
}

async function refresh() {
  const p = pager.value;
  if (p) await kick(p, () => p.refresh());
}
</script>

<template>
  <SpamReleaseDialog v-if="releasing" :senders="releasing.senders" @confirm="release" @close="releasing = null" />
  <div ref="mailbox" class="mailbox" :class="{ reading: !!route.params.id, resized: pane.width.value !== null, dragging: pane.dragging.value }" :style="mailboxStyle">
    <section class="list" aria-label="Messages">
      <p v-if="error === 'unknown'" role="alert" class="msg">Unknown folder.</p>
      <template v-else>
        <div class="bar" :class="{ selecting: selected.size }">
          <h2 class="sr-only">{{ title }}</h2>
          <div class="toolbar" role="toolbar" aria-label="Actions for selected threads">
            <!-- Every action keeps its slot in every folder: an unavailable one leaves a gap or sits at the end. -->
            <button v-if="view !== 'archive' && !inSpam" type="button" class="quiet icon-btn" data-action="archive" aria-label="Archive" title="Archive" :disabled="!selected.size || busy" @click="archive()"><NavIcon name="archive" /></button>
            <span v-else class="icon-btn slot" aria-hidden="true"></span>
            <button v-if="!inTrash" type="button" class="quiet icon-btn" data-action="trash" aria-label="Trash" title="Trash" :disabled="!selected.size || busy" @click="trash()"><NavIcon name="trash" /></button>
            <button v-else type="button" class="quiet icon-btn" data-action="restore" aria-label="Restore" title="Restore" :disabled="!selected.size || busy" @click="restore()"><NavIcon name="restore" /></button>
            <button type="button" class="quiet icon-btn" data-action="read" aria-label="Mark read" title="Mark read" :disabled="!selected.size || busy" @click="markRead()"><NavIcon name="read" /></button>
            <button type="button" class="quiet icon-btn" data-action="unread" aria-label="Mark unread" title="Mark unread" :disabled="!selected.size || busy" @click="markUnread()"><NavIcon name="unread" /></button>
            <button v-if="canMarkSpam" type="button" class="quiet icon-btn" data-action="mark-spam" aria-label="Mark as spam" title="Mark as spam" :disabled="!selected.size || busy" @click="actMarkSpam()"><NavIcon name="spam" /></button>
            <button v-else-if="inSpam" type="button" class="quiet icon-btn" data-action="not-spam" aria-label="Not spam" title="Not spam" :disabled="!selected.size || busy" @click="actNotSpam()"><NavIcon name="not-spam" /></button>
            <button v-if="inSpam" type="button" class="quiet icon-btn" data-action="allow" aria-label="Always allow" title="Always allow" :disabled="!selected.size || busy" @click="actAllow"><NavIcon name="allow" /></button>
            <span class="count" role="status">{{ selected.size }} selected</span>
          </div>
        </div>
        <TaggedUnreadButton v-if="view === 'inbox'" :tags="tagList" />
        <p v-if="inSpam" class="msg">Spam is deleted after 30 days.</p>
        <p v-if="inTrash" class="msg trash-note">
          <span>Trash is deleted after 30 days.</span>
          <button type="button" class="quiet danger" data-action="empty-trash" :disabled="busy || !rows.length" @click="emptyTrashNow">Empty trash now</button>
        </p>
        <p v-if="emptyFailed" role="alert" class="msg">Couldn't empty the trash. Some mail may already be gone; try again.</p>
        <p v-if="error === 'failed'" role="alert" class="msg">
          Something went wrong. <button type="button" @click="manualMore">Retry</button>
        </p>
        <ul class="rows">
          <li v-for="t in rows" :key="rowKey(t)">
            <NewAddressBanner
              v-if="bannerFor.has(rowKey(t)) && t.recipientLocal"
              :local="t.recipientLocal"
              :tags="tagList"
              :existing-count="counts.get(t.recipientLocal) ?? null"
              @resolved="refresh"
            />
            <ThreadRow :thread="t" :selected="selected.has(rowKey(t))" :threaded="threading" :actions="rowActions(rowKey(t))" @drag="startDrag(rowKey(t))" @dragend="rowDrag = null" @toggle="(on, range) => toggle(rowKey(t), on, range)" @pick="(shift, mod) => pick(rowKey(t), shift, mod)" />
          </li>
        </ul>
        <p v-if="pager?.done.value && !rows.length && !error" class="msg">Nothing here.</p>
        <p v-if="pager?.loading.value" class="msg" role="status">Loading…</p>
        <p v-if="pager?.needsManualLoad.value" class="msg">
          <button type="button" @click="manualMore">Load older</button>
        </p>
        <div ref="sentinel" class="sentinel" aria-hidden="true"></div>
      </template>
    </section>
    <div
      class="divider"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize message list"
      :aria-valuenow="pane.width.value ?? undefined"
      tabindex="0"
      title="Drag to resize, double-click to reset"
      @pointerdown="pane.onPointerDown"
      @pointermove="pane.onPointerMove"
      @pointerup="pane.onPointerUp"
      @pointercancel="pane.onPointerUp"
      @lostpointercapture="pane.onPointerUp"
      @dblclick="pane.onDoubleClick"
      @keydown="pane.onKeyDown"
    ></div>
    <section class="reader" aria-label="Reader">
      <router-view name="reader" />
      <p v-if="!route.params.id" class="placeholder">Select a message to read it.</p>
    </section>
  </div>
</template>

<style scoped>
/* Narrow: list (the page scrolls) or reader (fills the screen; the mail scrolls inside it). Wide (>= 900px, same
   breakpoint as AppShell): list and reader side by side, filling the rest of the screen, each scrolling on its own. */
.mailbox { display: grid; grid-template-columns: minmax(0, 1fr); }
.list { container: messages / inline-size; }
.divider { display: none; }
.reader { display: none; }
.reading .list { display: none; }
.reading .reader { display: flex; flex-direction: column; min-block-size: 0; }
@media not (min-width: 900px) {
  /* The minimum is for a phone on its side with a notice showing: then the page scrolls too. */
  .mailbox.reading { flex: 1 1 0; min-block-size: 12rem; grid-template-rows: minmax(0, 1fr); }
  .bar { position: fixed; inset: auto 0.75rem calc(0.75rem + var(--safe-bottom)) 0.75rem; }
  /* Room to scroll the last message clear of the floating actions. */
  .list:has(.selecting) { padding-block-end: 6rem; }
}
@media (min-width: 900px) {
  .mailbox { flex: 1 1 0; min-block-size: 0; grid-template-columns: var(--list-col, minmax(18rem, 28rem)) 3px minmax(0, 1fr); }
  .mailbox.resized { --list-col: clamp(18rem, var(--list-width), max(18rem, calc(100% - 20rem - 3px))); }
  .mailbox.dragging { user-select: none; cursor: col-resize; }
  .mailbox.dragging .reader { pointer-events: none; }
  .list, .reading .list { display: flex; flex-direction: column; overflow-y: auto; overscroll-behavior: none; }
  .bar { position: sticky; order: 1; inset: auto 0 0.5rem 0; margin: auto 0.5rem 0.5rem; }
  .list:has(.selecting) { padding-block-end: 0; }
  .divider { display: block; position: relative; cursor: col-resize; touch-action: none; }
  .divider::before { content: ""; position: absolute; inset: 0; border-inline-start: 3px solid var(--border); pointer-events: none; }
  .divider::after { content: ""; position: absolute; inset-block: 0; inset-inline: -4px; z-index: 2; }
  .divider:hover::before, .dragging .divider::before { border-inline-start-color: var(--accent); }
  .divider:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .divider:focus-visible::before { border-inline-start-color: var(--focus); }
  .reader, .reading .reader { display: flex; flex-direction: column; overflow-y: auto; overscroll-behavior: none; }
}
@media (min-width: 1600px) {
  .mailbox { grid-template-columns: var(--list-col, minmax(18rem, 34rem)) 3px minmax(0, 1fr); }
}
/* The actions float at the bottom while something is selected, so the list never moves when a box is ticked. */
.bar { visibility: hidden; padding: 0.375rem 0.5rem; border: 2px solid var(--edge); background: var(--surface); box-shadow: 4px 4px 0 var(--shadow); z-index: 1; }
.bar.selecting { visibility: visible; }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; }
/* The count takes what's left of the row, down to its longest word, so on a phone it wraps inside the bar
   ("1 / selected") before it drops below the buttons on a line of its own. */
.count { flex: 1 0 0; min-inline-size: min-content; padding-inline-end: 0.25rem; color: var(--text-muted); font-size: 0.875em; text-align: end; line-height: 1.2; }
.rows { list-style: none; margin: 0; padding: 0; }
.msg { margin: 0; padding: 0.75rem; color: var(--text-muted); }
.trash-note { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem; }
.placeholder { color: var(--text-muted); padding: 4rem var(--space); text-align: center; }
.sentinel { height: 1px; }
</style>
