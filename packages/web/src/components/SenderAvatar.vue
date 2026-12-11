<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useOnScreen } from "../composables/useOnScreen";
import { lookFor } from "../facehash";

const props = defineProps<{ name?: string | null; address: string; avatar?: string | null }>();

const initial = computed(() => {
  const text = props.name || props.address;
  return (/[\p{L}\p{N}]/u.exec(text)?.[0] ?? "?").toUpperCase();
});
// Without a logo, a facehash face: the same address always gets the same colour, eyes, tilt and blink.
const look = computed(() => lookFor(props.address));
const vars = computed(() => {
  const l = look.value;
  return {
    "--avatar": `var(--avatar-${l.colour})`,
    "--tilt-x": l.tiltX,
    "--tilt-y": l.tiltY,
    "--blink-delay": `${l.blinkDelay}s`,
    "--blink-duration": `${l.blinkDuration}s`,
  };
});
// Blinking only runs while the avatar is on screen, so a long mail list doesn't animate hundreds of faces.
const root = ref<HTMLElement | null>(null);
const onScreen = useOnScreen(root);

// The picture (a logo or a Gravatar) covers the initial once it has loaded; a missing one leaves the initial showing.
// One retry, because mail that has only just arrived can be on screen before the Worker has finished fetching it.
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
  () => props.avatar,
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
  <span ref="root" class="avatar" :class="{ logo: loaded, live: onScreen }" :style="vars" aria-hidden="true">
    <span class="sheen"></span>
    <span class="mug">
      <svg class="eyes" :viewBox="look.face.viewBox" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
        <g class="eye"><component :is="s.tag" v-for="(s, i) in look.face.left" :key="i" v-bind="s.attrs" /></g>
        <g class="eye"><component :is="s.tag" v-for="(s, i) in look.face.right" :key="i" v-bind="s.attrs" /></g>
      </svg>
      <span class="initial">{{ initial }}</span>
    </span>
    <img v-if="avatar?.startsWith('/api/avatars/') && !failed" :key="avatar" :src="avatar" alt="" loading="lazy" draggable="false" @load="loaded = true" @error="onError" />
  </span>
</template>

<style scoped>
.avatar { position: relative; flex: none; display: inline-grid; place-items: center; overflow: hidden; inline-size: 2.25rem; block-size: 2.25rem; border-radius: 50%; background: var(--avatar); color: var(--on-accent); font-weight: 700; line-height: 1; container-type: size; perspective: 300px; }
img { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; object-fit: contain; opacity: 0; }
.logo { background: var(--logo-bg); color: transparent; box-shadow: inset 0 0 0 1px var(--border); }
.logo img { opacity: 1; }
.logo .sheen, .logo .mug { visibility: hidden; }

/* The face (after facehash): eyes over the initial, leaning one way in 3D and straightening on hover. */
.sheen { position: absolute; inset: 0; pointer-events: none; background: radial-gradient(ellipse 100% 100% at 50% 50%, var(--avatar-sheen) 0%, transparent 60%); }
.mug { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; transform-style: preserve-3d; transform: rotateX(calc(var(--tilt-x) * 15deg)) rotateY(calc(var(--tilt-y) * 15deg)) translateZ(12px); transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1); }
.avatar:hover .mug { transform: translateZ(12px); }
.eyes { inline-size: 60%; block-size: auto; max-inline-size: 90%; max-block-size: 40%; overflow: visible; }
.initial { margin-block-start: 8%; font-size: 26cqw; }
.eye { transform-box: fill-box; transform-origin: center; animation: blink var(--blink-duration) ease-in-out var(--blink-delay) infinite paused; }
.live .eye { animation-play-state: running; }
.logo .eye { animation: none; }
@keyframes blink {
  0%, 92%, 100% { transform: scaleY(1); }
  96% { transform: scaleY(0.05); }
}
@media (prefers-reduced-motion: reduce) {
  .eye { animation: none; }
  .mug { transition: none; }
}
</style>
