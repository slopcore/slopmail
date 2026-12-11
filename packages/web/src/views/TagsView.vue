<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { ApiError } from "../api/client";
import NavIcon from "../components/NavIcon.vue";
import { createTag, deleteTag, renameTag, tags as fetchTags } from "../api/endpoints";
import type { Tag } from "../api/types";
import { notifyTagsChanged, tagsChanged } from "../mail/events";
import { loadSenderTags, senderTags, stopTaggingSender } from "../mail/senderTags";

const list = ref<Tag[]>([]);
const error = ref("");
const loaded = ref(false);
const newName = ref("");
const newColor = ref("");
const editing = ref<string | null>(null);
const editName = ref("");
const editColor = ref("");
const pendingDelete = ref<Tag | null>(null);
const dlg = ref<HTMLDialogElement>();

const sort = () => list.value.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
const fail = (e: unknown) => {
  error.value =
    e instanceof ApiError && e.status === 409 ? "A tag with that name already exists" : "Something went wrong. Try again.";
};

onMounted(async () => {
  try {
    list.value = (await fetchTags()).tags;
  } catch {
    error.value = "Could not load tags.";
  }
  loaded.value = true;
});

// Senders whose new mail is tagged automatically ("Always" in the tags dialog).
const rulesError = ref("");
const rulesLoaded = ref(false);
onMounted(async () => {
  try {
    await loadSenderTags();
  } catch {
    rulesError.value = "Could not load sender rules.";
  }
  rulesLoaded.value = true;
});
const tagName = (id: string) => list.value.find((t) => t.id === id)?.name;
const senderRules = computed(() => senderTags.value.filter((r) => tagName(r.tagId) !== undefined));
async function stopRule(address: string, tagId: string) {
  rulesError.value = "";
  try {
    await stopTaggingSender(address, tagId);
  } catch {
    rulesError.value = "Could not remove the rule.";
  }
}

// Bumped by each edit made here, so a reload asked for before it can't undo it.
let edits = 0;
/** Tells other tag lists on screen; this one already shows the change. */
function changed() {
  edits++;
  notifyTagsChanged();
  ownBump = tagsChanged.value;
}
let ownBump = -1;

// Tags changed on another device. A rename in progress stays open unless its tag is gone.
watch(tagsChanged, async (v) => {
  if (v === ownBump) return;
  const before = edits;
  let fresh: Tag[];
  try {
    fresh = (await fetchTags()).tags;
  } catch {
    return;
  }
  if (before !== edits) return;
  list.value = fresh;
  if (editing.value && !list.value.some((t) => t.id === editing.value)) editing.value = null;
});

async function add() {
  const name = newName.value.trim();
  if (!name) return;
  error.value = "";
  try {
    const { tag } = await createTag(name, newColor.value || null);
    list.value.push(tag);
    sort();
    newName.value = "";
    newColor.value = "";
    changed();
  } catch (e) {
    fail(e);
  }
}

function startEdit(t: Tag) {
  editing.value = t.id;
  editName.value = t.name;
  editColor.value = t.color ?? "";
}

async function saveEdit(t: Tag) {
  const name = editName.value.trim();
  if (!name) return;
  error.value = "";
  try {
    const { tag } = await renameTag(t.id, name, editColor.value || null);
    list.value = list.value.map((x) => (x.id === tag.id ? tag : x));
    sort();
    editing.value = null;
    changed();
  } catch (e) {
    fail(e);
  }
}

async function askDelete(t: Tag) {
  pendingDelete.value = t;
  await nextTick();
  dlg.value?.showModal?.();
}
function closeDelete() {
  if (dlg.value?.open) dlg.value.close();
  pendingDelete.value = null;
}
async function confirmDelete() {
  const t = pendingDelete.value;
  if (!t) return;
  error.value = "";
  try {
    await deleteTag(t.id);
    list.value = list.value.filter((x) => x.id !== t.id);
    changed();
  } catch (e) {
    fail(e);
  }
  closeDelete();
}
</script>

<template>
  <div class="tags-view">
    <h2>Tags</h2>
    <form class="add" @submit.prevent="add">
      <label>New tag <input v-model="newName" name="name" required /></label>
      <label>Colour <input v-model="newColor" type="color" name="color" /></label>
      <button type="submit">Add tag</button>
    </form>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <p v-if="loaded && !list.length && !error" class="hint">No tags yet.</p>
    <ul class="list">
      <li v-for="t in list" :key="t.id">
        <form v-if="editing === t.id" @submit.prevent="saveEdit(t)">
          <input v-model="editName" :aria-label="`Name for ${t.name}`" required />
          <input v-model="editColor" type="color" :aria-label="`Colour for ${t.name}`" />
          <button type="submit">Save</button>
          <button type="button" @click="editing = null">Cancel</button>
        </form>
        <template v-else>
          <span class="swatch" :style="t.color ? { background: t.color } : undefined" aria-hidden="true"></span>
          <span class="name">{{ t.name }}</span>
          <button type="button" class="quiet icon-btn" :aria-label="`Rename ${t.name}`" title="Rename" @click="startEdit(t)"><NavIcon name="compose" /></button>
          <button type="button" class="quiet danger icon-btn" :aria-label="`Delete ${t.name}`" title="Delete" @click="askDelete(t)"><NavIcon name="trash" /></button>
        </template>
      </li>
    </ul>
    <section class="senders" aria-labelledby="sender-rules-h">
      <h3 id="sender-rules-h">Tagged by sender</h3>
      <p class="hint">New mail from these senders gets the tag. Add one with “Always” after tagging a message.</p>
      <p v-if="rulesError" role="alert" class="error">{{ rulesError }}</p>
      <p v-else-if="rulesLoaded && !senderRules.length" class="hint">No senders yet.</p>
      <ul class="list">
        <li v-for="r in senderRules" :key="`${r.address} ${r.tagId}`">
          <span class="name">{{ r.address }}</span>
          <span class="rule-tag">{{ tagName(r.tagId) }}</span>
          <button type="button" class="quiet" :aria-label="`Stop tagging mail from ${r.address} as ${tagName(r.tagId)}`" @click="stopRule(r.address, r.tagId)">Remove</button>
        </li>
      </ul>
    </section>
    <dialog v-if="pendingDelete" ref="dlg" aria-labelledby="del-h" @close="pendingDelete = null">
      <h2 id="del-h">Delete “{{ pendingDelete.name }}”?</h2>
      <p>Messages keep their other tags; untagged ones return to the inbox</p>
      <div class="actions">
        <button type="button" @click="closeDelete">Cancel</button>
        <button type="button" class="danger" @click="confirmDelete">Delete tag</button>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
.tags-view { padding-block: 1.25rem; }
.tags-view > h2 { margin-block: 0 0.75rem; }
.add { display: flex; gap: 0.75rem; align-items: end; flex-wrap: wrap; }
.add label { display: grid; gap: 0.25rem; }
.add label:first-child { flex: 1 1 12rem; }
.add input[name="name"] { inline-size: 100%; }
input[type="color"] { inline-size: 3rem; min-block-size: var(--target-size); padding: 0.15rem; border: 2px solid var(--border); background: var(--bg); }
.list { list-style: none; padding: 0; }
.list li { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; padding: 0.5rem 0; border-block-end: 1px solid var(--border); }
.list form { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; inline-size: 100%; }
.list form input:not([type="color"]) { flex: 1 1 10rem; min-inline-size: 0; }
.name { flex: 1 1 8rem; min-inline-size: 0; overflow-wrap: anywhere; }
.swatch { flex: none; width: 0.75rem; height: 0.75rem; background: var(--edge); }
.error { color: var(--danger); }
.hint { color: var(--text-muted); }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; justify-content: flex-end; }
.danger { color: var(--danger); }
.senders { margin-block-start: 1.5rem; }
.senders h3 { margin-block: 0 0.25rem; }
.rule-tag { color: var(--text-muted); overflow-wrap: anywhere; }
</style>
