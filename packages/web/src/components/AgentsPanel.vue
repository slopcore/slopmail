<script setup lang="ts">
// Settings → Agents: the connector's address, and the agents the owner let in.
import { onMounted, ref, watch } from "vue";
import { agents as fetchAgents, removeAgent } from "../api/endpoints";
import type { Agent, AgentScope } from "../api/types";
import { liveSignals } from "../mail/events";

const list = ref<Agent[]>([]);
const url = ref("");
const loaded = ref(false);
const error = ref("");
const copied = ref(false);

const SHORT: Record<AgentScope, string> = { "mail.read": "read", "mail.organize": "organize", "mail.send": "send" };
const can = (a: Agent) => {
  const words = a.scopes.map((s) => SHORT[s]);
  const text = words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}` : (words[0] ?? "");
  return `Can ${text} mail`;
};

const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const when = (ms: number | null) => (ms ? fmt.format(new Date(ms)) : "never");

async function load() {
  try {
    const r = await fetchAgents();
    list.value = r.agents;
    url.value = r.url;
    loaded.value = true;
    error.value = "";
  } catch {
    error.value = "Could not load agents.";
  }
}
onMounted(load);
// An agent was connected or removed elsewhere.
watch(liveSignals.account, load);

async function copy() {
  try {
    await navigator.clipboard.writeText(url.value);
    copied.value = true;
  } catch {
    error.value = "Could not copy the address. Select it and copy it yourself.";
  }
}

async function disconnect(a: Agent) {
  error.value = "";
  try {
    await removeAgent(a.id);
  } catch {
    error.value = `Could not disconnect ${a.name}.`;
    return;
  }
  list.value = list.value.filter((x) => x.id !== a.id);
}
</script>

<template>
  <div>
    <section aria-labelledby="s-ag">
      <h2 id="s-ag">Connect an agent</h2>
      <p>Let an AI agent such as Claude read, organize and send your mail. Add this address in the agent as a custom connector (a remote MCP server), then approve it here.</p>
      <div v-if="url" class="link-row">
        <input type="text" readonly aria-label="Connector address" :value="url" @focus="($event.target as HTMLInputElement).select()" />
        <button type="button" @click="copy">{{ copied ? "Copied" : "Copy" }}</button>
      </div>
      <p class="meta">You choose what each agent may do when you approve it. Agents can't delete mail for good or get into your account settings.</p>
    </section>

    <section aria-labelledby="s-ac-list">
      <h2 id="s-ac-list">Connected agents</h2>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <p v-if="loaded && !list.length" class="meta">No agents connected.</p>
      <ul class="list">
        <li v-for="a in list" :key="a.id">
          <span class="name">{{ a.name }} <span class="meta">({{ a.host }})</span></span>
          <span class="meta">{{ can(a) }} · Connected {{ when(a.createdAt) }} · Last used {{ when(a.lastUsedAt) }}</span>
          <button type="button" class="quiet danger" :aria-label="`Disconnect ${a.name}`" @click="disconnect(a)">Disconnect</button>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
section { padding-block: 1.25rem; }
section + section { border-block-start: 2px solid var(--border); }
h2 { margin-block: 0 0.75rem; }
.link-row { display: flex; gap: 0.5rem; align-items: center; }
.link-row input { flex: 1; min-inline-size: 0; }
.list { list-style: none; padding: 0; margin: 0; }
.list li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 0.75rem; align-items: center; padding: 0.5rem 0; justify-items: start; }
.list li + li { border-block-start: 1px solid var(--border); }
.list li > span { grid-column: 1; }
.list button { grid-column: 2; grid-row: 1 / span 2; justify-self: end; }
.name { overflow-wrap: anywhere; }
.meta { color: var(--text-muted); font-size: 0.85rem; }
.error { color: var(--danger); }
</style>
