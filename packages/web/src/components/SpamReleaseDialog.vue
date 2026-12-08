<script setup lang="ts">
import { onMounted, ref } from "vue";

// Asked when mail is dragged out of Spam. Moving it says it isn't spam, so trusting its sender (and bringing their
// other mail out of Spam with it) starts ticked.
defineProps<{ senders: string[] }>();
const emit = defineEmits<{ confirm: [choice: { allow: boolean }]; close: [] }>();

const dlg = ref<HTMLDialogElement>();
const allow = ref(true);

onMounted(() => {
  const d = dlg.value;
  if (d && !d.open) d.showModal?.();
});
</script>

<template>
  <dialog ref="dlg" class="release" aria-labelledby="release-h" @close="emit('close')" @cancel="emit('close')">
    <form @submit.prevent="emit('confirm', { allow })">
      <h2 id="release-h">Move out of spam</h2>
      <p v-if="senders.length" class="from">From {{ senders.join(", ") }}</p>
      <label><input v-model="allow" type="checkbox" name="allow" /> Always allow {{ senders.length > 1 ? "these senders" : "this sender" }}</label>
      <p class="hint">Their other mail in Spam moves to the inbox, and future mail from them isn't checked.</p>
      <div class="actions">
        <button type="button" data-action="release-cancel" @click="emit('close')">Cancel</button>
        <button type="submit" class="primary">Move</button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.release { inline-size: min(26rem, 100% - 2rem); }
h2 { margin-block-start: 0; }
.from { overflow-wrap: anywhere; color: var(--text-muted); }
label { display: flex; margin-block: 0.5rem; }
label input { flex: none; }
.hint { margin-block: 0; color: var(--text-muted); font-size: 0.85rem; }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; justify-content: flex-end; margin-block-start: 1rem; }
</style>
