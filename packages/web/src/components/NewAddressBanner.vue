<script setup lang="ts">
import { ref } from "vue";
import { reviewAddress } from "../api/endpoints";
import type { Tag } from "../api/types";
import RuleDialog from "./RuleDialog.vue";

const props = defineProps<{ local: string; tags: Tag[]; existingCount: number | null }>();
const emit = defineEmits<{ resolved: [] }>();

const dialog = ref<"tag" | "delete" | null>(null);
const error = ref("");

async function keep() {
  error.value = "";
  try {
    await reviewAddress(props.local);
    emit("resolved");
  } catch {
    error.value = "Could not update this address.";
  }
}
function done() {
  dialog.value = null;
  emit("resolved");
}
</script>

<template>
  <div class="banner" role="group" :aria-label="`New address ${local}@`">
    <span class="what">New address <strong>{{ local }}@</strong></span>
    <span class="actions">
      <button type="button" class="quiet" @click="keep">Keep in inbox</button>
      <button type="button" class="quiet" @click="dialog = 'tag'">Tag…</button>
      <button type="button" class="quiet" @click="dialog = 'delete'">Auto-delete</button>
    </span>
    <span v-if="error" role="alert" class="error">{{ error }}</span>
    <RuleDialog v-if="dialog" :local="local" :action="dialog" :tags="tags" :existing-count="existingCount" @done="done" @close="dialog = null" />
  </div>
</template>

<style scoped>
.banner { display: flex; flex-wrap: wrap; gap: 0 0.25rem; align-items: center; padding: 0.4rem 0.75rem; padding-inline-start: max(0.75rem, var(--space)); background: var(--surface-2); border-bottom: 2px solid var(--border); box-shadow: inset 3px 0 0 var(--accent); font-size: 0.9rem; }
.what { flex-basis: 100%; }
/* Line the labels up with the text above, on every wrapped line. */
.actions { display: flex; flex-wrap: wrap; gap: 0 0.25rem; margin-inline-start: -0.875rem; }
.banner button { color: var(--accent-2); }
.error { color: var(--danger); }
</style>
