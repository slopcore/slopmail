<script setup lang="ts">
import { onBeforeUnmount, ref, watchEffect } from "vue";
import type { ParsedAttachment } from "../mail/parse";

const props = defineProps<{ attachments: ParsedAttachment[] }>();

const urls = ref<{ a: ParsedAttachment; href: string }[]>([]);
let made: string[] = [];
function revoke() {
  for (const u of made) URL.revokeObjectURL(u);
  made = [];
}
watchEffect(() => {
  revoke();
  urls.value = props.attachments
    .filter((a) => !a.inline)
    .map((a) => {
      if (a.uploadId) return { a, href: `/api/uploads/${encodeURIComponent(a.uploadId)}` };
      const href = URL.createObjectURL(a.blob());
      made.push(href);
      return { a, href };
    });
});
onBeforeUnmount(revoke);

function size(n: number): string {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
</script>

<template>
  <ul v-if="urls.length" class="attachments" aria-label="Attachments">
    <li v-for="(u, i) in urls" :key="i">
      <a :href="u.href" :download="u.a.filename">{{ u.a.filename }}</a>
      <span class="size">{{ size(u.a.size) }}</span>
    </li>
  </ul>
</template>

<style scoped>
.attachments { list-style: none; padding: 0; margin: 0.5rem 0 0; display: flex; flex-wrap: wrap; gap: 0.5rem; }
.attachments li { display: flex; align-items: center; min-block-size: var(--target-size); max-inline-size: 100%; border: 2px solid var(--border); padding: 0.25rem 0.5rem; overflow-wrap: anywhere; }
.size { color: var(--text-muted); margin-inline-start: 0.4rem; font-size: 0.85rem; }
</style>
