<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";

const props = defineProps<{ name?: string | null; address: string; logoDomain?: string | null }>();

const initial = computed(() => {
  const text = props.name || props.address;
  return (/[\p{L}\p{N}]/u.exec(text)?.[0] ?? "?").toUpperCase();
});
// The same address always gets the same colour.
const colour = computed(() => {
  let h = 0;
  for (const c of props.address.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `var(--avatar-${(h % 6) + 1})`;
});

// The logo covers the initial once it has loaded; a missing one leaves the initial showing. One retry, because
// mail that has only just arrived can be on screen before the Worker has finished fetching its sender's logo.
const RETRY_MS = 5000;
const loaded = ref(false);
const failed = ref(false);
let retried = false;
let timer: ReturnType<typeof setTimeout> | undefined;
function onError() {
  failed.value = true;
  if (retried) return;
  retried = true;
  timer = setTimeout(() => (failed.value = false), RETRY_MS);
}
watch(
  () => props.logoDomain,
  () => {
    clearTimeout(timer);
    retried = false;
    loaded.value = false;
    failed.value = false;
  },
);
onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <span class="avatar" :class="{ logo: loaded }" :style="{ '--avatar': colour }" aria-hidden="true">
    {{ initial }}
    <img v-if="logoDomain && !failed" :key="logoDomain" :src="`/api/avatars/${encodeURIComponent(logoDomain)}`" alt="" loading="lazy" draggable="false" @load="loaded = true" @error="onError" />
  </span>
</template>

<style scoped>
.avatar { position: relative; flex: none; display: inline-grid; place-items: center; overflow: hidden; inline-size: 2.25rem; block-size: 2.25rem; border-radius: 50%; background: var(--avatar); color: var(--on-accent); font-weight: 700; line-height: 1; }
img { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; object-fit: contain; opacity: 0; }
.logo { background: var(--logo-bg); color: transparent; box-shadow: inset 0 0 0 1px var(--border); }
.logo img { opacity: 1; }
</style>
