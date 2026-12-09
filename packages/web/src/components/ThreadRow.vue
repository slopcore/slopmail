<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import type { ThreadSummary } from "../api/types";
import { useMedia } from "../composables/useMedia";
import { fullDate, listDate } from "../mail/dates";
import NavIcon from "./NavIcon.vue";
import SenderAvatar from "./SenderAvatar.vue";

/** Actions on one row, from its hover buttons or a swipe. What a folder doesn't allow is switched off. */
export interface RowActions {
  archive: boolean;
  trashed: boolean;
  run: (action: "archive" | "trash" | "restore" | "read" | "unread") => unknown;
}

const props = withDefaults(
  defineProps<{ thread: ThreadSummary; selected: boolean; selectable?: boolean; threaded?: boolean; actions?: RowActions }>(),
  { selectable: true, threaded: true, actions: undefined },
);
// `drag` and `dragend` report a row picked up with the mouse, for dropping on a folder.
// `range` is true for a shift-click on the checkbox: the parent extends the selection from the anchor.
// `pick` fires on row link clicks so the parent can handle Shift/Ctrl/Meta list selection or track the anchor.
const emit = defineEmits<{ toggle: [on: boolean, range: boolean]; pick: [shift: boolean, mod: boolean]; drag: []; dragend: [] }>();
const route = useRoute();
// Inside a mailbox the reader opens beside the list; elsewhere (e.g. search) fall back to the full-page route.
const to = computed(() => {
  const kind = props.threaded ? "thread" : "message";
  const id = encodeURIComponent(props.threaded ? props.thread.threadId : props.thread.latestId);
  const view = route.params.view;
  return typeof view === "string" ? `/view/${encodeURIComponent(view)}/${kind}/${id}` : `/${kind}/${id}`;
});

const date = computed(() => listDate(props.thread.latestAt));
const unread = computed(() => props.thread.unread > 0);

// `change` carries no modifier keys, so a shift-click is handled on `click` (which runs after the box flips)
// and its `change` skipped. Plain clicks, the keyboard and programmatic changes go through `change`.
let handled = false;
function onBoxClick(e: MouseEvent) {
  handled = props.selectable && e.shiftKey;
  if (handled) emit("toggle", (e.target as HTMLInputElement).checked, true);
}
function onChange(e: Event) {
  if (handled) {
    handled = false;
    return;
  }
  emit("toggle", (e.target as HTMLInputElement).checked, false);
}
// Shift/Ctrl/Cmd-click on a row selects in the list instead of opening the thread in a new window/tab;
// plain clicks still navigate and let the parent update the selection anchor.
function onLinkClick(e: MouseEvent) {
  if (!props.selectable || e.button !== 0 || e.altKey) return;
  const mod = e.ctrlKey || e.metaKey;
  if (e.shiftKey || mod) e.preventDefault();
  emit("pick", e.shiftKey, mod);
}
// Stop shift-click from also selecting the row's text.
function onMouseDown(e: MouseEvent) {
  if (props.selectable && e.shiftKey) e.preventDefault();
}
// Touch: the row sits in a horizontal scroll-snap track with a coloured gap on each side. Swiping scrolls a gap
// into view (right: archive, left: trash) and scrolling most of the way across runs the action.
const touch = useMedia("(pointer: coarse)");
const swipeRight = computed(() => !!props.actions && props.actions.archive && !props.actions.trashed);
const swipeLeft = computed(() => !!props.actions && !props.actions.trashed);
const track = ref<HTMLElement | null>(null);
// The action waits until the finger is up and the snap has finished: acting mid-scroll can fire twice and leaves
// the track wherever the momentum takes it. (A quiet timer rather than `scrollend`, which Safari was late to.)
const SETTLED_MS = 150;
let held = false;
let busy = false;
let timer: ReturnType<typeof setTimeout> | undefined;

const rest = (el: HTMLElement) => (swipeRight.value ? el.clientWidth : 0);
function settle() {
  const el = track.value;
  if (el && touch.value) el.scrollLeft = rest(el);
}
function onScroll() {
  clearTimeout(timer);
  if (touch.value && !held) timer = setTimeout(() => void commit(), SETTLED_MS);
}
function hold(on: boolean) {
  held = on;
  onScroll();
}
async function commit() {
  const el = track.value;
  if (!el || busy || !el.clientWidth) return;
  const moved = el.scrollLeft - rest(el);
  if (Math.abs(moved) < el.clientWidth * 0.8) return;
  busy = true;
  await props.actions?.run(moved < 0 ? "archive" : "trash");
  busy = false;
  settle(); // still here if the action failed or the folder keeps the row
}
let resize: ResizeObserver | undefined;
onMounted(() => {
  settle();
  if (typeof ResizeObserver !== "undefined" && track.value) {
    resize = new ResizeObserver(settle);
    resize.observe(track.value);
  }
});
watch([touch, swipeRight], () => void nextTick(settle));
onBeforeUnmount(() => {
  resize?.disconnect();
  clearTimeout(timer);
});

function onDragStart(e: DragEvent) {
  e.dataTransfer?.setData("text/plain", props.thread.subject || "(no subject)");
  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
  emit("drag");
}
</script>

<template>
  <div ref="track" class="track" :class="{ swipeable: touch && (swipeLeft || swipeRight) }" @scroll.passive="onScroll" @touchstart.passive="hold(true)" @touchend.passive="hold(false)" @touchcancel.passive="hold(false)">
  <div v-if="touch && swipeRight" class="gap archive" aria-hidden="true"><NavIcon name="archive" /></div>
  <div class="row" :class="{ unread }" :draggable="!!actions && !touch" @mousedown="onMouseDown" @dragstart="onDragStart" @dragend="emit('dragend')">
    <label v-if="selectable" class="pick">
      <input type="checkbox" :checked="selected" :aria-label="`Select ${thread.subject || '(no subject)'}`" @click="onBoxClick" @change="onChange" />
    </label>
    <SenderAvatar class="face" :name="thread.sender?.name ?? thread.participants[0]" :address="thread.sender?.address ?? thread.participants[0] ?? ''" :avatar="thread.avatar" />
    <router-link class="link" :class="{ attach: thread.hasAttachments }" :to="to" draggable="false" @click.capture="onLinkClick">
      <span class="who">{{ thread.participants.join(", ") }}<span v-if="thread.count > 1" class="count"> ({{ thread.count }})</span></span>
      <span class="subject">{{ thread.subject || "(no subject)" }}</span>
      <span class="when">
        <time :title="fullDate(thread.latestAt)" :datetime="new Date(thread.latestAt).toISOString()">{{ date }}</time>
        <span v-if="thread.hasAttachments" class="clip" title="Has attachments"><NavIcon name="attach" /><span class="sr-only">Has attachments</span></span>
      </span>
    </router-link>
    <!-- Same order as the list toolbar. Touch screens swipe instead. -->
    <div v-if="actions && !touch" class="quick">
      <button v-if="actions.archive" type="button" class="quiet icon-btn" data-quick="archive" :aria-label="`Archive ${thread.subject || '(no subject)'}`" title="Archive" @click="actions.run('archive')"><NavIcon name="archive" /></button>
      <span v-else class="icon-btn" aria-hidden="true"></span>
      <button v-if="!actions.trashed" type="button" class="quiet icon-btn" data-quick="trash" :aria-label="`Trash ${thread.subject || '(no subject)'}`" title="Trash" @click="actions.run('trash')"><NavIcon name="trash" /></button>
      <button v-else type="button" class="quiet icon-btn" data-quick="restore" :aria-label="`Restore ${thread.subject || '(no subject)'}`" title="Restore" @click="actions.run('restore')"><NavIcon name="restore" /></button>
      <button v-if="unread" type="button" class="quiet icon-btn" data-quick="read" :aria-label="`Mark read ${thread.subject || '(no subject)'}`" title="Mark read" @click="actions.run('read')"><NavIcon name="read" /></button>
      <button v-else type="button" class="quiet icon-btn" data-quick="unread" :aria-label="`Mark unread ${thread.subject || '(no subject)'}`" title="Mark unread" @click="actions.run('unread')"><NavIcon name="unread" /></button>
    </div>
  </div>
  <div v-if="touch && swipeLeft" class="gap trash" aria-hidden="true"><NavIcon name="trash" /></div>
  </div>
</template>

<style scoped>
.track.swipeable { display: grid; grid-auto-flow: column; grid-auto-columns: 100%; overflow: auto hidden; overscroll-behavior-x: none; scroll-snap-type: x mandatory; scrollbar-width: none; }
.swipeable > * { scroll-snap-align: start; }
.swipeable > .row { scroll-initial-target: nearest; }
/* The icon hugs the row's edge, so it shows as soon as the swipe starts. */
.gap { display: flex; align-items: center; padding-inline: 1.25rem; color: var(--on-accent); }
.gap.archive { justify-content: flex-end; background: var(--accent-2); }
.gap.trash { justify-content: flex-start; background: var(--danger); }
.gap .nav-icon { inline-size: 1.5rem; block-size: 1.5rem; }
.row { position: relative; }
.swipeable > .row { background-color: var(--bg); }
/* Hover buttons over the top right corner; also shown while one has keyboard focus. */
.quick { position: absolute; inset-block-start: 0.25rem; inset-inline-end: 0.5rem; display: flex; border: 2px solid var(--border); background: var(--surface); opacity: 0; pointer-events: none; }
.quick .icon-btn { min-block-size: 2rem; min-inline-size: 2rem; }
.row:hover .quick, .quick:focus-within { opacity: 1; pointer-events: auto; }
.row { display: flex; align-items: flex-start; gap: 0.25rem; padding: 0.3rem 0.75rem 0.3rem 0.25rem; border-block-end: 1px solid var(--border); }
/* The thread open in the reader beside the list. */
.row:has(.link.router-link-active) { background: var(--surface-2); box-shadow: inset 3px 0 0 var(--accent-2); }
.face { align-self: center; margin-inline-end: 0.5rem; }
/* Search results have no checkbox, so the avatar sets the left inset. */
.face:first-child { margin-inline-start: 0.5rem; }
.pick { flex: none; align-self: center; justify-content: center; min-inline-size: var(--target-size); }
.link { flex: 1; min-inline-size: 0; display: grid; gap: 0 0.75rem; color: inherit; text-decoration: none; grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "who when" "subject subject"; }
/* The date, with a paperclip under it for mail with attachments (the subject makes room for it). */
.link.attach { grid-template-areas: "who when" "subject when"; }
.when { grid-area: when; display: flex; flex-direction: column; align-items: flex-end; color: var(--text-muted); font-size: 0.85rem; white-space: nowrap; }
.clip { display: inline-flex; margin-block-start: 0.15rem; }
.clip .nav-icon { inline-size: 1em; block-size: 1em; }
.who { grid-area: who; }
.subject { grid-area: subject; }
.unread .who, .unread .subject { font-weight: 700; }
/* Unread: a magenta pixel before the sender. */
.unread .who::before { content: ""; display: inline-block; inline-size: 0.45rem; block-size: 0.45rem; margin-inline-end: 0.4rem; vertical-align: 0.1em; background: var(--accent); }
.who, .subject { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* A wide list (single-column layout on tablets and desktops) puts sender, subject and date on one line. */
@container messages (inline-size > 44rem) {
  .link, .link.attach { grid-template-columns: minmax(8rem, 14rem) minmax(0, 1fr) auto; grid-template-areas: "who subject when"; column-gap: 1rem; }
  /* One line here, so the paperclip sits just before the date instead of under it. */
  .when { justify-self: end; flex-direction: row-reverse; align-items: center; gap: 0.35rem; }
  .clip { margin-block-start: 0; }
}
</style>
