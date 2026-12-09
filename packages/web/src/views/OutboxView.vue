<script setup lang="ts">
import { onMounted } from "vue";
import { useRouter } from "vue-router";
import NavIcon from "../components/NavIcon.vue";
import { flushing, outbox, refreshOutbox, removeFromOutbox, retryNow, type OutboxEntry } from "../mail/outbox";

const router = useRouter();
onMounted(() => void refreshOutbox());

const recipients = (e: OutboxEntry) => [...e.draft.to, ...e.draft.cc, ...e.draft.bcc].join(", ");
const attachments = (e: OutboxEntry) => e.draft.uploads.length + e.files.length;

async function remove(e: OutboxEntry) {
  if (!confirm(`Delete "${e.draft.subject || "(no subject)"}"? It won't be sent.`)) return;
  await removeFromOutbox(e.clientId);
}
</script>

<template>
  <section class="outbox" aria-labelledby="outbox-h">
    <h1 id="outbox-h">Outbox</h1>
    <p class="hint">Messages sent while offline wait here and go out when you're back online.</p>
    <p v-if="!outbox.length">The Outbox is empty.</p>
    <ul v-else>
      <li v-for="e in outbox" :key="e.clientId" :class="{ failed: e.state === 'failed' }">
        <div class="what">
          <strong>{{ e.draft.subject || "(no subject)" }}</strong>
          <span class="to">To {{ recipients(e) }}</span>
          <span v-if="attachments(e)" class="hint">{{ attachments(e) }} attachment{{ attachments(e) === 1 ? "" : "s" }}</span>
          <span v-if="e.error" :role="e.state === 'failed' ? 'alert' : undefined" class="err">{{ e.error }}</span>
          <span v-else class="hint">{{ flushing ? "Sending…" : "Waiting for a connection" }}</span>
        </div>
        <div class="actions">
          <button v-if="e.state === 'failed'" type="button" @click="router.push({ path: '/compose', query: { outbox: e.clientId } })">
            <NavIcon name="compose" />Edit
          </button>
          <button v-else type="button" :disabled="flushing" @click="retryNow(e.clientId)"><NavIcon name="sent" />Send now</button>
          <button type="button" :aria-label="`Delete ${e.draft.subject || 'message'}`" @click="remove(e)"><NavIcon name="trash" />Delete</button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.outbox { padding: 0.75rem var(--space); max-inline-size: 50rem; inline-size: 100%; }
h1 { margin-block: 0.5rem; }
ul { list-style: none; padding: 0; margin: 1rem 0 0; display: grid; gap: 0.5rem; }
li { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; justify-content: space-between; align-items: center; padding: 0.75rem; border: 1px solid var(--border); border-radius: var(--radius); }
li.failed { border-color: var(--danger, red); }
.what { display: grid; gap: 0.125rem; min-inline-size: 0; }
.to { overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.actions button { display: inline-flex; align-items: center; gap: 0.5rem; }
.hint { color: var(--text-muted); }
.err { color: var(--danger, red); }
</style>
