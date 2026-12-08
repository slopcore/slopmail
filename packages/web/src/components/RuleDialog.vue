<script setup lang="ts">
import { onMounted, ref, useId } from "vue";
import { ApiError } from "../api/client";
import { createTag, setAddressRule } from "../api/endpoints";
import type { Tag } from "../api/types";
import { notifyTagsChanged } from "../mail/events";

const props = defineProps<{ local: string; action: "tag" | "delete"; tags: Tag[]; existingCount: number | null }>();
const emit = defineEmits<{ done: []; close: [] }>();

const dlg = ref<HTMLDialogElement>();
// Pick an existing tag or type a new one: a name that matches (ignoring case) uses that tag.
const tagName = ref("");
const listId = useId();
let created: Tag | null = null; // kept so a retry after a failed save doesn't create it twice
const skipInbox = ref(false);
const applyToExisting = ref(false);
const busy = ref(false);
const error = ref("");

onMounted(() => {
  const d = dlg.value;
  if (d && !d.open) d.showModal?.();
});

async function submit() {
  if (busy.value) return;
  const name = tagName.value.trim();
  if (props.action === "tag" && !name) {
    error.value = "Choose or type a tag.";
    return;
  }
  busy.value = true;
  error.value = "";
  try {
    let tagId = "";
    if (props.action === "tag") {
      const same = (t: Tag | null) => t?.name.toLowerCase() === name.toLowerCase();
      let tag = props.tags.find(same) ?? (same(created) ? created : null);
      if (!tag) {
        tag = created = (await createTag(name, null)).tag;
        notifyTagsChanged();
      }
      tagId = tag.id;
    }
    await setAddressRule(
      props.local,
      props.action === "tag"
        ? { action: "tag", tagId, skipInbox: skipInbox.value, applyToExisting: applyToExisting.value }
        : { action: "delete", applyToExisting: applyToExisting.value },
    );
    emit("done");
  } catch (e) {
    error.value = e instanceof ApiError ? `Could not save the rule (${e.code}).` : "Could not save the rule.";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <dialog ref="dlg" class="rule-dialog" :aria-labelledby="`rd-${local}`" @close="emit('close')" @cancel="emit('close')">
    <form @submit.prevent="submit">
      <h2 :id="`rd-${local}`">{{ action === "tag" ? "Tag" : "Auto-delete" }} mail to {{ local }}@</h2>
      <template v-if="action === 'tag'">
        <label class="field">
          Tag
          <input v-model="tagName" name="tag" :list="listId" placeholder="Choose or type a new one" autocomplete="off" required />
          <datalist :id="listId">
            <option v-for="t in tags" :key="t.id" :value="t.name"></option>
          </datalist>
        </label>
        <label class="check"><input v-model="skipInbox" type="checkbox" name="skipInbox" /> Skip the inbox (archive on arrival)</label>
      </template>
      <p v-else>New mail to this address will go to Trash.</p>
      <label class="check">
        <input v-model="applyToExisting" type="checkbox" name="applyToExisting" />
        <span v-if="existingCount !== null">Also apply to the {{ existingCount }} existing messages?</span>
        <span v-else>Also apply to existing messages at this address?</span>
      </label>
      <p v-if="action === 'delete' && applyToExisting" class="note">Existing messages will be moved to Trash, not deleted straight away.</p>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <div class="actions">
        <button type="button" @click="emit('close')">Cancel</button>
        <button type="submit" :disabled="busy">{{ action === "tag" ? "Save rule" : "Auto-delete" }}</button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.rule-dialog h2 { margin-block-start: 0; overflow-wrap: anywhere; }
.field, .check { margin: 0.75rem 0; }
.field { display: grid; gap: 0.25rem; }
.field input { inline-size: 100%; }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; justify-content: flex-end; margin-block-start: 1rem; }
.error { color: var(--danger); }
.note { color: var(--text-muted); }
</style>
