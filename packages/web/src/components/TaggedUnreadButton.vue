<script setup lang="ts">
// The inbox only holds untagged mail, so unread mail under a tag is easy to miss. At the top of the inbox,
// every tag with unread mail gets a button with its unread count that opens the tag.
import { computed } from "vue";
import type { Tag } from "../api/types";
import { folderCounts } from "../mail/sync";

const props = defineProps<{ tags: Tag[] }>();

const formatCount = (n: number) => (n >= 999 ? "999+" : String(n));
const tagHref = (id: string) => `/view/${encodeURIComponent("tag:" + id)}`;

/** Tags with unread mail, in the nav's order. */
const unreadTags = computed(() =>
  props.tags.map((t) => ({ ...t, unread: folderCounts.value.tags[t.id] ?? 0 })).filter((t) => t.unread > 0),
);
</script>

<template>
  <nav v-if="unreadTags.length" class="tagged-unread" aria-label="Tags with unread mail">
    <router-link
      v-for="t in unreadTags"
      :key="t.id"
      class="tag-btn"
      data-action="tagged-unread"
      :to="tagHref(t.id)"
      :aria-label="`${t.name}, ${formatCount(t.unread)} unread`"
    >
      <span class="name">{{ t.name }}</span>
      <span class="unread-count">{{ formatCount(t.unread) }}</span>
    </router-link>
  </nav>
</template>

<style scoped>
.tagged-unread { display: flex; flex-wrap: wrap; gap: 0.5rem; padding: 0.625rem 0.75rem; border-block-end: 2px solid var(--border); }
.tag-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  max-inline-size: 100%;
  min-block-size: var(--target-size);
  padding: 0.25rem 0.375rem 0.25rem 0.75rem;
  border: 2px solid var(--edge);
  border-radius: var(--radius);
  background: var(--scanlines), var(--surface);
  box-shadow: 3px 3px 0 var(--shadow);
  color: var(--text);
  text-decoration: none;
  transition:
    translate 0.08s steps(2),
    box-shadow 0.08s steps(2);
}
.tag-btn:hover { translate: -1px -1px; box-shadow: 4px 4px 0 var(--shadow); border-color: var(--accent); }
.tag-btn:active { translate: 2px 2px; box-shadow: 1px 1px 0 var(--shadow); }
/* Tag names are the user's own words: keep their case. */
.name { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.unread-count { flex: none; padding: 0.125rem 0.375rem; border-radius: var(--radius); background: var(--accent); color: var(--on-accent); font-variant-numeric: tabular-nums; }
</style>
