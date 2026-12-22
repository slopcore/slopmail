<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { ApiError } from "../api/client";
import { addresses as fetchAddresses, reviewAddress, setAddressRule, tags as fetchTags } from "../api/endpoints";
import type { AddressRow, Tag } from "../api/types";
import RuleDialog from "../components/RuleDialog.vue";
import { liveSignals, tagsChanged } from "../mail/events";

const rows = ref<AddressRow[]>([]);
const tagList = ref<Tag[]>([]);
const next = ref<string | null>(null);
const unreviewed = ref(false);
const loading = ref(false);
const loaded = ref(false);
const error = ref("");
const menu = ref<string | null>(null);
const dialog = ref<{ row: AddressRow; action: "tag" | "delete" } | null>(null);
let seq = 0;

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

async function load(more: boolean) {
  const mine = ++seq;
  loading.value = true;
  error.value = "";
  try {
    const page = await fetchAddresses({ cursor: more ? (next.value ?? undefined) : undefined, unreviewed: unreviewed.value });
    if (mine !== seq) return;
    rows.value = more ? [...rows.value, ...page.addresses] : page.addresses;
    next.value = page.nextCursor;
  } catch (e) {
    if (mine !== seq) return;
    error.value = e instanceof ApiError ? `Could not load addresses (${e.code}).` : "Could not load addresses.";
  } finally {
    if (mine === seq) {
      loading.value = false;
      loaded.value = true;
    }
  }
}

const loadTags = () => void fetchTags().then((r) => (tagList.value = r.tags)).catch(() => {});
onMounted(() => {
  void load(false);
  loadTags();
});
watch(tagsChanged, loadTags);
// Rules changed on another device (or a tag they used was deleted).
watch(liveSignals.addresses, () => void load(false));
watch(unreviewed, () => {
  next.value = null;
  void load(false);
});

function ruleText(a: AddressRow): string {
  if (a.action === "delete") return "Auto-delete";
  if (a.action === "tag") {
    const t = tagList.value.find((x) => x.id === a.tagId);
    return `Tag: ${t?.name ?? "unknown"}${a.skipInbox ? " (skip inbox)" : ""}`;
  }
  return "Inbox";
}

function choose(row: AddressRow, action: "tag" | "delete") {
  menu.value = null;
  dialog.value = { row, action };
}
async function toInbox(row: AddressRow) {
  menu.value = null;
  try {
    await setAddressRule(row.localPart, { action: "inbox", applyToExisting: false });
    await load(false);
  } catch {
    error.value = "Could not save the rule.";
  }
}
async function markReviewed(row: AddressRow) {
  try {
    await reviewAddress(row.localPart);
    if (unreviewed.value) rows.value = rows.value.filter((r) => r.localPart !== row.localPart);
    else row.reviewed = true;
  } catch {
    error.value = "Could not mark as reviewed.";
  }
}
async function ruleDone() {
  dialog.value = null;
  await load(false);
}
</script>

<template>
  <div class="addresses-view">
    <h2>Addresses</h2>
    <label class="check"><input v-model="unreviewed" type="checkbox" /> Unreviewed only</label>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <p v-if="loaded && !rows.length && !error" class="hint">No addresses.</p>
    <ul class="list">
      <li v-for="a in rows" :key="a.localPart">
        <div class="main">
          <strong>{{ a.localPart }}@</strong>
          <span class="rule">{{ ruleText(a) }}</span>
        </div>
        <div class="stats">
          <span>First seen <time :datetime="new Date(a.firstSeen).toISOString()">{{ dateFmt.format(new Date(a.firstSeen)) }}</time></span>
          <span>{{ a.messageCount }} messages</span>
          <span>{{ a.droppedCount }} auto-deleted</span>
        </div>
        <!-- Rules stays rightmost, so it doesn't move when there's nothing to review. -->
        <div class="actions">
          <button v-if="!a.reviewed" type="button" class="quiet" :aria-label="`Mark ${a.localPart} reviewed`" @click="markReviewed(a)">Mark reviewed</button>
          <button type="button" class="quiet" :aria-expanded="menu === a.localPart" :aria-label="`Rules for ${a.localPart}`" @click="menu = menu === a.localPart ? null : a.localPart">Rules</button>
        </div>
        <div v-if="menu === a.localPart" class="menu" role="group" :aria-label="`Rule options for ${a.localPart}`">
          <button type="button" @click="toInbox(a)">Deliver to inbox</button>
          <button type="button" @click="choose(a, 'tag')">Tag…</button>
          <button type="button" @click="choose(a, 'delete')">Auto-delete…</button>
        </div>
      </li>
    </ul>
    <p v-if="loading" role="status">Loading…</p>
    <button v-if="next && !loading" type="button" @click="load(true)">Load more</button>
    <RuleDialog
      v-if="dialog"
      :local="dialog.row.localPart"
      :action="dialog.action"
      :tags="tagList"
      :existing-count="dialog.row.messageCount"
      @done="ruleDone"
      @close="dialog = null"
    />
  </div>
</template>

<style scoped>
.addresses-view { padding-block: 1.25rem; }
h2 { margin-block: 0 0.75rem; }
.list { list-style: none; padding: 0; }
.list li { padding: 0.5rem 0; border-block-end: 1px solid var(--border); display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0.25rem 0.75rem; align-items: center; }
.main, .stats { grid-column: 1; }
.menu { grid-column: 1 / -1; justify-content: flex-end; }
.main { display: flex; flex-wrap: wrap; gap: 0.25rem 0.75rem; align-items: baseline; min-inline-size: 0; }
.main strong { overflow-wrap: anywhere; min-inline-size: 0; }
.stats { display: flex; gap: 0.25rem 1rem; color: var(--text-muted); font-size: 0.85rem; flex-wrap: wrap; }
.actions, .menu { display: flex; gap: 0.5rem; flex-wrap: wrap; }
.actions { grid-column: 2; grid-row: 1 / span 2; justify-content: flex-end; color: var(--accent-2); }
/* Narrow: "Mark reviewed" sits above Rules so the address keeps its room. */
@media (max-width: 30rem) { .actions { flex-direction: column; align-items: flex-end; gap: 0; } }
.error { color: var(--danger); }
.hint, .rule { color: var(--text-muted); }
</style>
