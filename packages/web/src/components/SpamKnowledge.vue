<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { allowAddress, forgetSpamSender, removeTrusted, spamSenders, trustedRecipients } from "../api/endpoints";
import type { SpamSender } from "../api/types";
import { liveSignals } from "../mail/events";

// What the spam check goes on (packages/worker/src/spam/decide.ts), and the controls to correct it.
const emit = defineEmits<{ allowed: [] }>();

const senders = ref<SpamSender[]>([]);
const moreSenders = ref<string | null>(null);
const trusted = ref<string[]>([]);
const moreTrusted = ref<string | null>(null);
const loaded = ref(false);
const error = ref("");
const done = ref(new Set<string>());

async function run(fn: () => Promise<void>, failed: string) {
  error.value = "";
  try {
    await fn();
  } catch {
    error.value = failed;
  }
}

const loadSenders = (after?: string) =>
  run(async () => {
    const r = await spamSenders(after);
    senders.value = after ? [...senders.value, ...r.senders] : r.senders;
    moreSenders.value = r.next;
  }, "Could not load sender history.");
const loadTrusted = (after?: string) =>
  run(async () => {
    const r = await trustedRecipients(after);
    trusted.value = after ? [...trusted.value, ...r.addresses] : r.addresses;
    moreTrusted.value = r.next;
  }, "Could not load the people you've emailed.");

onMounted(async () => {
  await Promise.all([loadSenders(), loadTrusted()]);
  loaded.value = true;
});
// Marking mail as spam or not spam on any device changes what the check knows.
watch(liveSignals.spam, () => void Promise.all([loadSenders(), loadTrusted()]));

const allow = (address: string) =>
  run(async () => {
    await allowAddress(address);
    done.value = new Set(done.value).add(address);
    emit("allowed");
  }, "Could not allow that sender.");
const forget = (address: string) =>
  run(async () => {
    await forgetSpamSender(address);
    senders.value = senders.value.filter((s) => s.address !== address);
  }, "Could not forget that sender.");
const untrust = (address: string) =>
  run(async () => {
    await removeTrusted(address);
    trusted.value = trusted.value.filter((a) => a !== address);
  }, "Could not remove that address.");
</script>

<template>
  <section class="knowledge" aria-labelledby="s-kn">
    <h2 id="s-kn">What the check goes on</h2>
    <p>Mail from <strong>allowed senders</strong> and <strong>people you've emailed</strong> is never checked.</p>
    <p>For everyone else, the AI is given:</p>
    <ul class="facts">
      <li>the sender's address and name, and which of your addresses they wrote to</li>
      <li>the subject, the start of the message and whether it has attachments</li>
      <li>whether the sender passed authentication checks, and whether your address is new</li>
      <li>how often this sender has written, and how often you marked them as spam or not spam</li>
    </ul>
    <p class="meta">The AI weighs all of this: your marks are hints, not rules.</p>
    <p v-if="error" role="alert" class="error">{{ error }}</p>

    <h3>Senders you've marked</h3>
    <p v-if="loaded && !senders.length" class="meta">None yet. Marking mail as spam or not spam adds the sender here.</p>
    <ul class="list" data-list="senders">
      <li v-for="s in senders" :key="s.address">
        <span class="name">{{ s.address }}</span>
        <span class="meta">Spam {{ s.markedSpam }} · Not spam {{ s.markedNotSpam }} · Received {{ s.received }}</span>
        <span class="actions">
          <span v-if="done.has(s.address)" class="meta">Allowed</span>
          <button v-else type="button" class="quiet" :aria-label="`Always allow ${s.address}`" @click="allow(s.address)">Always allow</button>
          <button type="button" class="quiet" :aria-label="`Forget marks for ${s.address}`" @click="forget(s.address)">Forget</button>
        </span>
      </li>
    </ul>
    <button v-if="moreSenders" type="button" @click="loadSenders(moreSenders)">Load more senders</button>

    <h3>People you've emailed</h3>
    <p class="meta">Removing someone means their mail is checked again, until you next email them.</p>
    <p v-if="loaded && !trusted.length" class="meta">Nobody yet.</p>
    <ul class="list" data-list="trusted">
      <li v-for="a in trusted" :key="a">
        <span class="name">{{ a }}</span>
        <span class="actions"><button type="button" class="quiet danger" :aria-label="`Stop trusting ${a}`" @click="untrust(a)">Remove</button></span>
      </li>
    </ul>
    <button v-if="moreTrusted" type="button" @click="loadTrusted(moreTrusted)">Load more people</button>
  </section>
</template>

<style scoped>
.knowledge { padding-block: 1.25rem; border-block-start: 2px solid var(--border); }
h2 { margin-block: 0 0.75rem; }
h3 { font-size: 0.9375rem; margin-block: 1.25rem 0.25rem; }
.facts { padding-inline-start: 1.25rem; }
.list { list-style: none; margin: 0; padding: 0; }
.list li { display: flex; flex-wrap: wrap; align-items: center; gap: 0 0.75rem; padding-block: 0.5rem; }
.list li + li { border-block-start: 1px solid var(--border); }
.name { flex: 1 1 100%; min-inline-size: 0; overflow-wrap: anywhere; }
.list li > .meta { flex: 1 1 auto; }
.actions { display: flex; align-items: center; gap: 0.25rem; margin-inline-start: auto; }
[data-list="trusted"] .name { flex: 1 1 10rem; }
.meta { color: var(--text-muted); font-size: 0.85rem; }
.error { color: var(--danger); }
</style>
