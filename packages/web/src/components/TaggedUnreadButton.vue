<script setup lang="ts">
// The inbox only holds untagged mail, so unread mail under a tag is easy to miss. When any tag has unread
// mail this shows a button at the top of the inbox with the count; it opens the tag (or a list of tags).
import { computed, ref } from "vue";
import type { Tag } from "../api/types";
import { folderCounts } from "../mail/sync";
import NavIcon from "./NavIcon.vue";

const props = defineProps<{ tags: Tag[] }>();
const open = ref(false);

const formatCount = (n: number) => (n >= 999 ? "999+" : String(n));
const tagHref = (id: string) => `/view/${encodeURIComponent("tag:" + id)}`;

/** Tags with unread mail, in the nav's order. */
const unreadTags = computed(() =>
  props.tags.map((t) => ({ ...t, unread: folderCounts.value.tags[t.id] ?? 0 })).filter((t) => t.unread > 0),
);

/**
 * Unread mail outside the inbox (All Mail minus the inbox), so a message under two tags counts once.
 * Unread tagged mail that is archived isn't in All Mail; then fall back to the busiest tag's count.
 */
const total = computed(() => {
  const c = folderCounts.value;
  const outside = c.all - c.inbox;
  return outside > 0 ? outside : Math.max(0, ...unreadTags.value.map((t) => t.unread));
});

const label = computed(() => `${formatCount(total.value)} unread in tags`);
</script>

<template>
  <div v-if="unreadTags.length" class="tagged-unread">
    <router-link v-if="unreadTags.length === 1" class="btn-link toggle" data-action="tagged-unread" :to="tagHref(unreadTags[0]!.id)" :aria-label="`${label}: open ${unreadTags[0]!.name}`">
      <NavIcon name="tags" />
      <span class="what">Unread in <span class="name">{{ unreadTags[0]!.name }}</span></span>
      <span class="unread-count">{{ formatCount(total) }}</span>
    </router-link>
    <template v-else>
      <button type="button" class="quiet toggle" data-action="tagged-unread" :aria-expanded="open" aria-controls="tagged-unread-list" :aria-label="label" @click="open = !open">
        <NavIcon name="tags" />
        <span class="what">Unread in tags</span>
        <span class="unread-count">{{ formatCount(total) }}</span>
        <span class="chevron" :class="{ open }"><NavIcon name="collapse" /></span>
      </button>
      <ul v-show="open" id="tagged-unread-list" class="tag-list" aria-label="Tags with unread mail">
        <li v-for="t in unreadTags" :key="t.id">
          <router-link :to="tagHref(t.id)" :aria-label="`${t.name}, ${formatCount(t.unread)} unread`">
            <span class="name">{{ t.name }}</span>
            <span class="unread-count">{{ formatCount(t.unread) }}</span>
          </router-link>
        </li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.tagged-unread { border-block-end: 2px solid var(--border); }
.toggle { display: flex; align-items: center; gap: 0.5rem; inline-size: 100%; padding-inline: 0.75rem; text-align: start; color: var(--text); }
.what { flex: 1 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Tag names are the user's own words: keep their case. */
.name { text-transform: none; }
.unread-count { padding: 0.125rem 0.375rem; border-radius: var(--radius); background: var(--accent); color: var(--on-accent); font-variant-numeric: tabular-nums; }
.chevron { display: inline-flex; transition: rotate 0.1s steps(2); }
.chevron.open { rotate: 180deg; }
.tag-list { list-style: none; margin: 0; padding: 0 0 0.375rem; }
.tag-list a { display: flex; align-items: center; gap: 0.5rem; min-block-size: var(--target-size); padding: 0.25rem 0.75rem 0.25rem 2.5rem; color: var(--text); text-decoration: none; }
.tag-list a:hover { background: var(--surface-2); }
.tag-list .name { flex: 1 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tag-list .unread-count { background: var(--surface-2); color: var(--text); }
</style>
