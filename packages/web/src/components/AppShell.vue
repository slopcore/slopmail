<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { tags as fetchTags } from "../api/endpoints";
import type { Tag } from "../api/types";
import { useEdgeSwipe } from "../composables/useEdgeSwipe";
import { useMedia } from "../composables/useMedia";
import { rowDrag, type DropTarget } from "../mail/drag";
import { tagsChanged } from "../mail/events";
import { notice } from "../mail/notice";
import { outbox, startOutbox, stopOutbox } from "../mail/outbox";
import { folderCounts, startSync, stopSync } from "../mail/sync";
import { getMe } from "../session";
import NavIcon from "./NavIcon.vue";
import ToastHost from "./ToastHost.vue";
import UpdateBanner from "./UpdateBanner.vue";
import UpdateModal from "./UpdateModal.vue";

const router = useRouter();
const route = useRoute();
// Page layout breakpoint (also used by MailboxView's split view). Below it the nav is a slide-in panel.
const wide = useMedia("(min-width: 900px)");
const nav = ref<HTMLElement | null>(null);

function closeMenu() {
  const el = nav.value;
  try {
    if (el?.matches(":popover-open")) el.hidePopover();
  } catch {
    // no popover support
  }
}

function openMenu() {
  const el = nav.value;
  try {
    if (el && !el.matches(":popover-open")) el.showPopover();
  } catch {
    // no popover support
  }
}

// On a phone, a swipe in from the left edge goes back to the folder from an open message, and opens the menu from the
// top-level screens (not a Settings section). This also stops iOS sliding the whole app back to the previous page there.
const inMessage = computed(() => !!route.params.id);
const onTopLevel = computed(
  () => (route.path.startsWith("/view/") && !route.params.id) || (route.path === "/settings" && !route.hash) || route.path === "/search" || route.path === "/outbox",
);
function backToList() {
  const list = `/view/${encodeURIComponent(String(route.params.view ?? "inbox"))}`;
  // Go back if that's where the message was opened from (a folder or a search), so history doesn't pile up.
  const from = router.options.history.state.back;
  if (typeof from === "string" && (from === list || from.startsWith("/search"))) router.back();
  else void router.push(list);
}
useEdgeSwipe(
  computed(() => !wide.value && (inMessage.value || onTopLevel.value)),
  () => (inMessage.value ? backToList() : openMenu()),
);

// A notice is shown once: the next route change after it appears clears it.
watch(
  () => route.fullPath,
  () => {
    notice.value = null;
    closeMenu();
  },
);
const q = ref("");
// The header shows this install's mail domain. The router has already loaded /api/me, so this is instant.
const domain = ref("");
void getMe().then((m) => (domain.value = m.domain)).catch(() => {});
const tagList = ref<Tag[]>([]);
const loadTags = () => void fetchTags().then((r) => (tagList.value = r.tags)).catch(() => {});

onMounted(() => {
  startSync();
  startOutbox();
  loadTags();
});
watch(tagsChanged, loadTags);

onBeforeUnmount(() => {
  stopSync();
  stopOutbox();
});

function formatCount(n: number): string {
  return n >= 999 ? "999+" : String(n);
}

function tagUnread(id: string): number {
  return folderCounts.value.tags[id] ?? 0;
}

function dismissNotice() {
  notice.value = null;
}

// A message row dragged from the list can be dropped on a folder or tag.
const over = ref<DropTarget | null>(null);
function onDragOver(e: DragEvent, target: DropTarget) {
  if (!rowDrag.value?.accepts(target)) return;
  e.preventDefault(); // allows the drop
  over.value = target;
}
function onDrop(e: DragEvent, target: DropTarget) {
  e.preventDefault();
  over.value = null;
  rowDrag.value?.drop(target);
  rowDrag.value = null;
}
watch(rowDrag, (d) => {
  if (!d) over.value = null;
});
const dropOn = (target: DropTarget) => ({
  class: { drop: over.value === target },
  onDragover: (e: DragEvent) => onDragOver(e, target),
  onDragleave: () => (over.value = over.value === target ? null : over.value),
  onDrop: (e: DragEvent) => onDrop(e, target),
});

function search() {
  const term = q.value.trim();
  if (term) void router.push({ path: "/search", query: { q: term } });
}
</script>

<template>
  <div class="shell" :class="{ wide }">
    <header class="top chrome">
      <button v-if="!wide" type="button" class="menu-button" popovertarget="app-nav" aria-controls="app-nav" aria-label="Menu">
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M3 6h18M3 12h18M3 18h18" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
      </button>
      <router-link to="/view/inbox" class="brand" :aria-label="`${domain || 'slopmail'} inbox`" :title="domain || undefined">
        <img class="logo" src="/logo.svg" alt="" width="38" height="32" />
        <span v-if="wide && domain" class="wordmark">{{ domain }}</span>
      </router-link>
      <button type="button" class="compose primary" :class="{ 'icon-btn': !wide }" aria-label="Compose" title="Compose" @click="router.push('/compose')">
        <NavIcon name="compose" /><span v-if="wide">Compose</span>
      </button>
      <form role="search" class="search" @submit.prevent="search">
        <NavIcon name="search" />
        <input v-model="q" type="search" name="q" aria-label="Search mail" placeholder="Search" enterkeyhint="search" />
      </form>
      <router-link to="/settings" class="settings-link btn-link icon-btn" aria-label="Settings" title="Settings"><NavIcon name="settings" /></router-link>
    </header>
    <nav id="app-nav" ref="nav" class="nav chrome" aria-label="Mailboxes" :popover="wide ? undefined : 'auto'">
      <router-link to="/view/inbox" v-bind="dropOn('inbox')">
        <NavIcon name="inbox" />Inbox
        <span v-if="folderCounts.inbox > 0" class="unread-count" :aria-label="`${formatCount(folderCounts.inbox)} unread`">{{ formatCount(folderCounts.inbox) }}</span>
      </router-link>
      <ul v-if="tagList.length" class="tags" aria-label="Tags">
        <li v-for="t in tagList" :key="t.id">
          <router-link :to="`/view/${encodeURIComponent('tag:' + t.id)}`" :title="t.name" v-bind="dropOn(`tag:${t.id}`)">
            <span class="tag-name">{{ t.name }}</span>
            <span v-if="tagUnread(t.id) > 0" class="unread-count" :aria-label="`${formatCount(tagUnread(t.id))} unread`">{{ formatCount(tagUnread(t.id)) }}</span>
          </router-link>
        </li>
      </ul>
      <router-link to="/view/all">
        <NavIcon name="all-mail" />All Mail
        <span v-if="folderCounts.all > 0" class="unread-count" :aria-label="`${formatCount(folderCounts.all)} unread`">{{ formatCount(folderCounts.all) }}</span>
      </router-link>
      <router-link to="/view/sent">
        <NavIcon name="sent" />Sent
        <span v-if="folderCounts.sent > 0" class="unread-count" :aria-label="`${formatCount(folderCounts.sent)} unread`">{{ formatCount(folderCounts.sent) }}</span>
      </router-link>
      <router-link v-if="outbox.length" to="/outbox">
        <NavIcon name="outbox" />Outbox
        <span class="unread-count" :aria-label="`${outbox.length} waiting to send`">{{ outbox.length }}</span>
      </router-link>
      <router-link to="/view/archive" v-bind="dropOn('archive')">
        <NavIcon name="archive" />Archive
        <span v-if="folderCounts.archive > 0" class="unread-count" :aria-label="`${formatCount(folderCounts.archive)} unread`">{{ formatCount(folderCounts.archive) }}</span>
      </router-link>
      <router-link to="/view/spam" v-bind="dropOn('spam')">
        <NavIcon name="spam" />Spam
        <span v-if="folderCounts.spam > 0" class="unread-count" :aria-label="`${formatCount(folderCounts.spam)} unread`">{{ formatCount(folderCounts.spam) }}</span>
      </router-link>
      <router-link to="/view/trash" v-bind="dropOn('trash')">
        <NavIcon name="trash" />Trash
        <span v-if="folderCounts.trash > 0" class="unread-count" :aria-label="`${formatCount(folderCounts.trash)} unread`">{{ formatCount(folderCounts.trash) }}</span>
      </router-link>
    </nav>
    <main class="main">
      <UpdateBanner />
      <p v-if="notice" role="status" class="notice">
        {{ notice }} <button type="button" aria-label="Dismiss notice" @click="dismissNotice">&times;</button>
      </p>
      <slot />
    </main>
    <UpdateModal />
    <ToastHost />
  </div>
</template>

<style scoped>
/* One screen-high app frame: the header stays put and the main area scrolls (or its panes do). */
.shell {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
  block-size: 100dvh;
  padding-inline: var(--safe-left) var(--safe-right);
}
.top {
  /* Never actually scrolls. Sticky so the installed iOS app (26+) can take its colour for the status bar;
     .status-bar-fill in base.css is what makes that reliable. */
  position: sticky;
  inset-block-start: 0;
  /* Above positioned content (message rows), which would otherwise paint over the header. */
  z-index: 2;
  display: flex;
  /* With large text, Search drops to its own line rather than shrinking to nothing (see .search). */
  flex-wrap: wrap;
  container: top-bar / inline-size;
  gap: 0.5rem 0.75rem;
  align-items: center;
  padding: max(0.5rem, var(--safe-top)) 0.75rem 0.5rem;
  border-block-end: 3px solid var(--edge);
  background-color: var(--surface);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  /* A long domain gives way to Search and ends in an ellipsis rather than pushing the cog to a new line. */
  flex: 0 1 auto;
  min-inline-size: 0;
  max-inline-size: 15rem;
  min-block-size: var(--target-size);
  color: var(--text);
  text-decoration: none;
}
.logo {
  flex: none;
  inline-size: auto;
  block-size: 2rem;
  image-rendering: pixelated;
}
.wordmark {
  min-inline-size: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  /* Room for the text shadow, which overflow: hidden would otherwise clip. */
  padding-block: 2px;
  padding-inline-end: 2px;
  font-family: var(--font-pixel);
  font-size: 0.75rem;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  text-shadow:
    2px 2px 0 var(--heading-shadow),
    -1px -1px 0 light-dark(transparent, var(--accent-2));
}

.menu-button {
  display: inline-grid;
  place-items: center;
  padding: 0;
  background: none;
  border-color: transparent;
  box-shadow: none;
}
.settings-link {
  margin-inline-start: auto;
  color: var(--text-muted);
}
.settings-link:hover,
.settings-link.router-link-active {
  color: var(--text);
  background: var(--surface-2);
}
.compose {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
}
.search {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 6rem;
  min-inline-size: 0;
}
/* When the top line can't fit Search at a usable width (a small phone, or a phone with a larger text size),
   Search takes the whole second line and Settings stays on the first, at the right. Left to flex-wrap alone,
   the Settings cog would be the item that wraps, on a line by itself. The line needs about
   3 x 44px of buttons + 11.4rem (logo, gaps, 6rem of Search), so 19.75rem is enough from a 16px root up. */
@container top-bar (width < 19.75rem) {
  .search {
    order: 1;
    flex-basis: 100%;
  }
}
.search .nav-icon {
  position: absolute;
  inset-inline-start: 0.5rem;
  color: var(--text-muted);
  pointer-events: none;
}
.search input {
  inline-size: 100%;
  padding-inline-start: 2.25rem;
}

.nav {
  gap: 0.25rem;
  background-color: var(--surface);
}
.nav a {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  min-block-size: var(--target-size);
  padding: 0.375rem 0.5rem;
  border-radius: var(--radius);
  color: var(--text-muted);
  font-family: var(--font-pixel);
  font-size: var(--pixel-size);
  line-height: 1.6;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  text-decoration: none;
  overflow-wrap: anywhere;
}
.nav a:hover {
  color: var(--text);
}
.nav a.drop {
  color: var(--text);
  background: var(--surface-2);
  outline: 2px dashed var(--accent);
  outline-offset: -2px;
}
.nav a.router-link-active {
  color: var(--text);
  background: var(--surface-2);
  box-shadow: inset 3px 0 0 var(--accent);
}
.unread-count {
  margin-inline-start: auto;
  padding: 0.125rem 0.375rem;
  border-radius: var(--radius);
  background: var(--surface-2);
  color: var(--text);
  font-variant-numeric: tabular-nums;
  font-size: 0.75em;
  line-height: 1.2;
  flex-shrink: 0;
}
.nav a.router-link-active .unread-count {
  background: var(--accent);
  color: var(--on-accent);
}
/* Tag names are the user's own words: keep their case. */
.tags a {
  text-transform: none;
}
.tag-name {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tags {
  list-style: none;
  /* Tag names line up with the link text above, past the icon. */
  padding: 0 0 0 2rem;
  margin: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.25rem;
}

/* Narrow: the nav is a popover sliding in from the start edge. */
.nav[popover] {
  position: fixed;
  inset: 0 auto 0 0;
  margin: 0;
  /* As wide as the longest label needs. */
  inline-size: max-content;
  min-inline-size: 11rem;
  max-inline-size: min(20rem, 85dvw);
  block-size: 100dvh;
  max-block-size: none;
  padding: max(1rem, var(--safe-top)) 0.75rem max(1rem, var(--safe-bottom)) max(0.75rem, var(--safe-left));
  border: 0;
  border-inline-end: 3px solid var(--edge);
  box-shadow: 6px 0 0 var(--shadow);
  color: var(--text);
  overflow-y: auto;
  overscroll-behavior: none;
}
.nav[popover]:popover-open {
  display: flex;
  flex-direction: column;
}
/* Items sit at the bottom, within thumb reach. Not justify-content: that would cut off the top of a long list. */
.nav[popover] > :first-child {
  margin-block-start: auto;
}
.nav[popover]::backdrop {
  background: rgb(0 0 0 / 0.35);
}
@media (prefers-reduced-motion: no-preference) {
  .nav[popover] {
    transition: translate 0.2s ease-out, display 0.2s, overlay 0.2s;
    transition-behavior: allow-discrete;
    translate: -100% 0;
  }
  .nav[popover]:popover-open {
    translate: 0 0;
  }
  @starting-style {
    .nav[popover]:popover-open {
      translate: -100% 0;
    }
  }
}

/* Pages scroll here; MailboxView instead fills the rest (flex: 1) and scrolls its own panes. */
.main {
  min-block-size: 0;
  overflow-y: auto;
  overscroll-behavior: none;
  scrollbar-gutter: stable;
  display: flex;
  flex-direction: column;
  padding-block-end: var(--safe-bottom);
}
/* An open message scrolls inside itself (ThreadView), down to the bottom edge of the screen. */
.shell:not(.wide) .main:has(.thread) {
  scrollbar-gutter: auto;
  padding-block-end: 0;
}
.notice {
  margin: 0;
  padding: 0.5rem 0.75rem;
  background: var(--surface);
  border-block-end: 1px solid var(--border);
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.notice button {
  margin-inline-start: auto;
  padding: 0;
  background: none;
  border-color: transparent;
  box-shadow: none;
}

/* Wide: header across the top, nav as a sidebar, panes scroll on their own. */
.shell.wide {
  grid-template-columns: 13rem minmax(0, 1fr);
}
.wide .top {
  grid-column: 1 / -1;
}
.wide .nav {
  display: flex;
  flex-direction: column;
  padding: 0.5rem;
  border-inline-end: 2px solid var(--border);
  overflow-y: auto;
}
</style>
