<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { search } from "../api/endpoints";
import type { ThreadSummary } from "../api/types";
import ThreadRow from "../components/ThreadRow.vue";
import { threading } from "../session";

const route = useRoute();
const router = useRouter();
const routeQ = () => (typeof route.query.q === "string" ? route.query.q : "");
const input = ref(routeQ());
const results = ref<ThreadSummary[]>([]);
const loading = ref(false);
const error = ref("");
const searched = ref("");
let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

async function run(q: string) {
  const mine = ++seq;
  const term = q.trim();
  if (!term) {
    results.value = [];
    searched.value = "";
    loading.value = false;
    error.value = "";
    return;
  }
  loading.value = true;
  error.value = "";
  try {
    const r = await search(term);
    if (mine !== seq) return;
    results.value = r.threads;
    searched.value = term;
  } catch {
    if (mine !== seq) return;
    results.value = [];
    error.value = "Search failed. Try again.";
  } finally {
    if (mine === seq) loading.value = false;
  }
}

watch(
  routeQ,
  (q) => {
    if (q !== input.value.trim()) {
      clearTimeout(timer);
      input.value = q;
    }
    void run(q);
  },
  { immediate: true },
);

function commit() {
  clearTimeout(timer);
  const q = input.value.trim();
  if (q !== routeQ()) void router.replace({ path: "/search", query: q ? { q } : {} });
}
function typed() {
  clearTimeout(timer);
  timer = setTimeout(commit, 250);
}
onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <main class="search-view">
    <h1>Search</h1>
    <form role="search" @submit.prevent="commit">
      <input v-model="input" type="search" name="q" aria-label="Search mail" placeholder="Search" @input="typed" />
    </form>
    <p v-if="!input.trim() && !routeQ()" class="hint">Type something to search your mail.</p>
    <p v-else-if="error" role="alert" class="error">{{ error }}</p>
    <p v-else-if="loading" role="status">Searching…</p>
    <p v-else-if="searched && !results.length" class="hint">No results for “{{ searched }}”.</p>
    <ul v-else class="results">
      <li v-for="t in results" :key="threading ? t.threadId : t.latestId">
        <ThreadRow :thread="t" :selected="false" :selectable="false" :threaded="threading" />
      </li>
    </ul>
  </main>
</template>

<style scoped>
.search-view { padding: 0.75rem var(--space); max-inline-size: 50rem; inline-size: 100%; container: messages / inline-size; }
.search-view input[type="search"] { inline-size: 100%; }
.results { list-style: none; padding: 0; margin: 1rem 0; }
.hint { color: var(--text-muted); }
.error { color: var(--danger); }
</style>
