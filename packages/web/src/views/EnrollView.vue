<script setup lang="ts">
import { ref } from "vue";
import { useRouter } from "vue-router";
import { enrollPasskey, passkeyMessage } from "../auth/passkey";
import { clearSession } from "../session";

const router = useRouter();
const busy = ref(false);
const error = ref("");
const deviceName = ref("");

// The setup token lives in the URL fragment (never sent to a server); keep it in memory only.
const raw = location.hash.slice(1);
const token = raw.startsWith("token=") ? decodeURIComponent(raw.slice(6)) : decodeURIComponent(raw);
if (raw) history.replaceState(history.state, "", location.pathname + location.search);

async function create() {
  busy.value = true;
  error.value = "";
  const r = await enrollPasskey(token, deviceName.value.trim() || undefined);
  busy.value = false;
  if (r.ok) {
    clearSession();
    await router.replace("/");
  } else {
    error.value = passkeyMessage(r.reason);
  }
}
</script>

<template>
  <main class="auth">
    <img class="logo" src="/logo.svg" alt="" width="76" height="64" />
    <h1>Set up slopmail</h1>
    <label>
      Device name
      <input v-model="deviceName" type="text" autocomplete="off" maxlength="100" placeholder="e.g. Laptop" />
    </label>
    <button type="button" class="primary" :disabled="busy" @click="create">Create passkey</button>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
  </main>
</template>

<style scoped>
.auth {
  max-inline-size: 24rem;
  margin: clamp(1.5rem, 10dvh, 6rem) auto 2rem;
  padding: max(1rem, var(--safe-top)) max(1rem, var(--safe-right)) max(1rem, var(--safe-bottom)) max(1rem, var(--safe-left));
  display: flex;
  flex-direction: column;
  gap: 1rem;
}
label {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}
input {
  padding: 0.5rem;
  background: var(--surface);
}
button {
  min-block-size: max(var(--target-size), 2.75rem);
}
.logo {
  align-self: center;
  inline-size: min(12rem, 60%);
  block-size: auto;
  image-rendering: pixelated;
  filter: drop-shadow(5px 5px 0 var(--shadow));
}
@media (prefers-reduced-motion: no-preference) {
  .logo {
    animation: bob 5s ease-in-out infinite;
  }
}
@keyframes bob {
  50% {
    translate: 0 -6px;
  }
}
h1 {
  text-align: center;
}
.error {
  color: var(--danger);
  margin: 0;
}
</style>
