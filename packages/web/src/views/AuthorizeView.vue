<script setup lang="ts">
// Where an agent sends the owner to ask for access (the connector's OAuth authorization page).
import { computed, onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { ApiError } from "../api/client";
import { agentRequest, approveAgent } from "../api/endpoints";
import type { AgentRequest, AgentScope } from "../api/types";
import { assertPasskey } from "../auth/passkey";

const props = withDefaults(defineProps<{ go?: (url: string) => void }>(), { go: (url: string) => window.location.assign(url) });

const LABELS: Record<AgentScope, { title: string; hint: string }> = {
  "mail.read": { title: "Read", hint: "See and search all your mail, including password resets and login codes." },
  "mail.organize": { title: "Organize", hint: "Mark read, tag, archive, mark as spam and move to trash. It can't delete for good." },
  "mail.send": { title: "Send", hint: "Send email as you, from any address at your domain." },
};

const route = useRoute();
// The query exactly as the agent sent it: the server reads it again on approval.
const query = computed(() => route.fullPath.split("?").slice(1).join("?").split("#")[0]!);
const req = ref<AgentRequest | null>(null);
const picked = ref<AgentScope[]>([]);
const error = ref("");
const busy = ref(false);
const done = ref(false);
const risky = computed(() => picked.value.includes("mail.read") && picked.value.includes("mail.send"));

const reason = (e: unknown, fallback: string) => (e instanceof ApiError && e.code === "bad_agent_request" && e.detail ? e.detail : fallback);

onMounted(async () => {
  try {
    req.value = await agentRequest(query.value);
    picked.value = [...req.value.scopes];
  } catch (e) {
    error.value = reason(e, "Could not load this request. Reload the page to try again.");
  }
});

function leave(url: string) {
  // An app's own address may open the app and leave this page on screen.
  done.value = true;
  props.go(url);
}

async function approve() {
  error.value = "";
  busy.value = true;
  try {
    // Asked straight from the click: the browser needs the user's gesture.
    const confirmed = await assertPasskey();
    if (!confirmed.ok) {
      error.value = confirmed.reason === "cancelled" ? "Connecting an agent needs a passkey to confirm it." : "Could not check your passkey.";
      return;
    }
    leave((await approveAgent(query.value, picked.value, confirmed.proof)).redirect);
  } catch (e) {
    error.value = reason(e, "Could not connect the agent. Try again.");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <main class="authorize">
    <img class="logo" src="/logo.svg" alt="" width="76" height="64" />
    <template v-if="done">
      <h1>All set</h1>
      <p>You can close this page and go back to {{ req?.name }}.</p>
    </template>
    <template v-else-if="req">
      <h1>Connect {{ req.name }}?</h1>
      <p>
        It wants access to your mail. Approving sends you back to <strong class="host">{{ req.host === "this computer" ? "the app on this computer" : req.host }}</strong>.
      </p>
      <p v-if="req.host === 'this computer'" class="meta">The request comes from an app on the computer you're using. Only continue if you just started this yourself.</p>
      <p v-else-if="!req.verifiedHost" class="meta">The agent chose the name “{{ req.name }}” itself. Only continue if you just started this yourself and know {{ req.host }}.</p>
      <p v-else class="meta">Identified by {{ req.verifiedHost }}. Only continue if you just started this yourself.</p>

      <fieldset>
        <legend>Allow it to</legend>
        <label v-for="s in req.scopes" :key="s">
          <input v-model="picked" type="checkbox" :value="s" />
          <span>
            <strong>{{ LABELS[s].title }}</strong>
            <span class="meta">{{ LABELS[s].hint }}<template v-if="s === 'mail.send' && !req.sendingEnabled"> Sending isn't set up yet, so this starts working once it is.</template></span>
          </span>
        </label>
      </fieldset>
      <p v-if="risky" class="warn">An email can contain text meant to trick an agent. One that can both read and send could be talked into forwarding your mail, so have it ask you before it sends.</p>

      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <div class="actions">
        <button type="button" class="primary" :disabled="busy || !picked.length" @click="approve">Approve with passkey</button>
        <button type="button" :disabled="busy" @click="leave(req.declineUrl)">Cancel</button>
      </div>
      <p class="meta">You can disconnect it any time in Settings → Agents.</p>
    </template>
    <template v-else-if="error">
      <h1>Can't connect</h1>
      <p role="alert" class="error">{{ error }}</p>
      <p><router-link to="/">Go to your mail</router-link></p>
    </template>
  </main>
</template>

<style scoped>
.authorize {
  max-inline-size: 30rem;
  margin: clamp(1rem, 6dvh, 4rem) auto 2rem;
  padding: max(1rem, var(--safe-top)) max(1rem, var(--safe-right)) max(1rem, var(--safe-bottom)) max(1rem, var(--safe-left));
  display: flex;
  flex-direction: column;
  gap: 1rem;
}
.authorize > p { margin: 0; }
.logo { align-self: center; inline-size: 6rem; block-size: auto; image-rendering: pixelated; }
h1 { margin: 0; overflow-wrap: anywhere; }
.host { overflow-wrap: anywhere; }
fieldset { margin: 0; padding: 0.25rem 0.75rem; border: 2px solid var(--border); }
fieldset label { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0.75rem; align-items: start; padding-block: 0.625rem; }
fieldset label + label { border-block-start: 1px solid var(--border); }
fieldset label > span { display: grid; gap: 0.125rem; }
.meta { color: var(--text-muted); font-size: 0.85rem; }
.warn { padding: 0.625rem 0.75rem; border: 2px solid var(--border); background: var(--surface-2); font-size: 0.9rem; }
.actions { display: flex; flex-wrap: wrap; gap: 0.75rem; }
.actions button { min-block-size: max(var(--target-size), 2.75rem); }
.error { color: var(--danger); }
</style>
