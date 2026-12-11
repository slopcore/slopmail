<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ApiError } from "../api/client";
import { createTag } from "../api/endpoints";
import type { Tag } from "../api/types";
import { notifyTagsChanged } from "../mail/events";
import { alwaysTagSender, hasSenderTag, loadSenderTags, stopTaggingSender } from "../mail/senderTags";

// Tags for one conversation. Ticking a box applies straight away; the parent owns the tag state.
// With a `sender`, ticking a tag also offers to tag that sender's new mail the same way (and unticking, to stop).
const props = defineProps<{ tags: Tag[]; selected: Set<string>; failed: boolean; sender?: string | null }>();
const emit = defineEmits<{ add: [id: string]; remove: [id: string]; close: [] }>();

const dlg = ref<HTMLDialogElement>();
const name = ref("");
const error = ref("");
const busy = ref(false);

onMounted(() => {
  const d = dlg.value;
  if (d && !d.open) d.showModal?.();
  if (props.sender) loadSenderTags().catch(() => {});
});

// The offer for the tag ticked (or unticked) last. "done" once answered, so it says what will happen.
const offer = ref<{ tagId: string; kind: "always" | "stop"; state: "ask" | "busy" | "done" | "failed" } | null>(null);
const offerTag = computed(() => props.tags.find((t) => t.id === offer.value?.tagId)?.name ?? "");

function offerFor(tagId: string, added: boolean) {
  const s = props.sender;
  if (!s) return;
  const ruled = hasSenderTag(s, tagId);
  offer.value = added && !ruled ? { tagId, kind: "always", state: "ask" } : !added && ruled ? { tagId, kind: "stop", state: "ask" } : null;
}

async function answerOffer() {
  const o = offer.value;
  const s = props.sender;
  if (!o || !s || o.state === "busy") return;
  o.state = "busy";
  try {
    await (o.kind === "always" ? alwaysTagSender(s, o.tagId) : stopTaggingSender(s.toLowerCase(), o.tagId));
    o.state = "done";
  } catch {
    o.state = "failed";
  }
}

function toggle(id: string, e: Event) {
  const on = (e.target as HTMLInputElement).checked;
  if (on) emit("add", id);
  else emit("remove", id);
  offerFor(id, on);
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
    offerFor(tag.id, true);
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
    <p v-if="offer && sender && offerTag" class="offer" role="status" data-offer="sender-tag">
      <template v-if="offer.state === 'done'">
        {{ offer.kind === "always" ? `New mail from ${sender} will be tagged ${offerTag}.` : `Mail from ${sender} won't be tagged ${offerTag} any more.` }}
      </template>
      <template v-else>
        <span>{{ offer.kind === "always" ? `Always tag mail from ${sender} as ${offerTag}?` : `Stop tagging mail from ${sender} as ${offerTag}?` }}</span>
        <button type="button" :disabled="offer.state === 'busy'" data-action="sender-tag" @click="answerOffer">{{ offer.kind === "always" ? "Always" : "Stop" }}</button>
        <span v-if="offer.state === 'failed'" class="error">That didn't work. Try again.</span>
      </template>
    </p>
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
.offer { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin-block: 0.75rem 0; overflow-wrap: anywhere; }
.offer span { flex: 1 1 12rem; min-inline-size: 0; }
.error { color: var(--danger); }
</style>
