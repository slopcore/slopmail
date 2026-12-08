<script setup lang="ts">
import { onMounted, ref } from "vue";
import { ApiError } from "../api/client";
import { createTag } from "../api/endpoints";
import type { Tag } from "../api/types";
import { notifyTagsChanged } from "../mail/events";

// Tags for one conversation. Ticking a box applies straight away; the parent owns the tag state.
const props = defineProps<{ tags: Tag[]; selected: Set<string>; failed: boolean }>();
const emit = defineEmits<{ add: [id: string]; remove: [id: string]; close: [] }>();

const dlg = ref<HTMLDialogElement>();
const name = ref("");
const error = ref("");
const busy = ref(false);

onMounted(() => {
  const d = dlg.value;
  if (d && !d.open) d.showModal?.();
});

function toggle(id: string, e: Event) {
  if ((e.target as HTMLInputElement).checked) emit("add", id);
  else emit("remove", id);
}

async function create() {
  const wanted = name.value.trim();
  if (!wanted || busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    const { tag } = await createTag(wanted, null);
    name.value = "";
    notifyTagsChanged();
    emit("add", tag.id);
  } catch (e) {
    error.value = e instanceof ApiError && e.status === 409 ? "A tag with that name already exists" : "Could not add the tag.";
  } finally {
    busy.value = false;
  }
}

// Light dismiss where `closedby` isn't supported (Safari): a click on the backdrop targets the dialog itself.
function onClick(e: MouseEvent) {
  const d = dlg.value;
  if (!d || e.target !== d || "closedBy" in HTMLDialogElement.prototype) return;
  const r = d.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) emit("close");
}
</script>

<template>
  <dialog ref="dlg" class="tag-dialog" closedby="any" aria-labelledby="tag-h" @click="onClick" @close="emit('close')" @cancel="emit('close')">
    <h2 id="tag-h">Tags</h2>
    <ul v-if="props.tags.length">
      <li v-for="t in props.tags" :key="t.id">
        <label>
          <input type="checkbox" :value="t.id" :checked="props.selected.has(t.id)" @change="toggle(t.id, $event)" />
          {{ t.name }}
        </label>
      </li>
    </ul>
    <p v-else class="hint">No tags yet.</p>
    <form @submit.prevent="create">
      <input v-model="name" name="newTag" aria-label="New tag" placeholder="New tag" autocomplete="off" />
      <button type="submit" :disabled="busy">Add</button>
    </form>
    <p v-if="error || props.failed" role="alert" class="error">{{ error || "That didn't work. Try again." }}</p>
    <div class="actions">
      <router-link to="/settings#tags">Rename or delete tags</router-link>
      <button type="button" class="primary" data-action="tags-done" @click="emit('close')">Done</button>
    </div>
  </dialog>
</template>

<style scoped>
.tag-dialog { inline-size: min(24rem, 100% - 2rem); }
h2 { margin-block-start: 0; }
ul { list-style: none; margin: 0 0 0.75rem; padding: 0; }
label { display: flex; min-inline-size: 0; overflow-wrap: anywhere; }
label input { flex: none; }
form { display: flex; gap: 0.5rem; }
form input { flex: 1; min-inline-size: 0; }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; justify-content: space-between; margin-block-start: 1rem; }
.hint { color: var(--text-muted); }
.error { color: var(--danger); }
</style>
