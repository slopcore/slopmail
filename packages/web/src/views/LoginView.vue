<script setup lang="ts">
import { ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { loginWithPasskey, passkeyMessage } from "../auth/passkey";
import { clearSession } from "../session";

const route = useRoute();
const router = useRouter();
const busy = ref(false);
const error = ref("");

/** Same-origin paths only: "/x" is fine; "//host" and "/\host" are not. */
function safeNext(next: unknown): string {
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return "/";
  return next;
}

async function signIn() {
  busy.value = true;
  error.value = "";
  const r = await loginWithPasskey();
  busy.value = false;
  if (r.ok) {
    clearSession();
    await router.replace(safeNext(route.query.next));
  } else {
    error.value = passkeyMessage(r.reason);
  }
}
</script>

<template>
  <main class="auth">
    <img class="logo" src="/logo.svg" alt="" width="76" height="64" />
    <h1>slopmail</h1>
    <button type="button" class="primary" :disabled="busy" @click="signIn">Sign in with passkey</button>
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
