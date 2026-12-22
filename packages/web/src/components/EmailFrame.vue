<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useMedia } from "../composables/useMedia";
import { clearFit, fitWidth } from "../mail/fitWidth";
import { EDGE } from "../composables/useEdgeSwipe";
import { useZoomed } from "../composables/useZoomed";
import { alwaysLoadImages, imageAllowed, loadImageAllowed } from "../mail/imageAllow";
import { buildSrcdoc } from "../mail/render";
import { linksOpenInSafari } from "../platform";

/** `sender` is set only when the sender can be trusted to be who they say: it allows "always". */
const props = defineProps<{ html: string; remoteCount: number; sender?: string | null }>();
const clicked = ref(false);
const failed = ref(false);
watch(
  () => props.html,
  () => {
    clicked.value = false;
    failed.value = false;
  },
);
watch(
  () => props.remoteCount > 0 && props.sender,
  (needed) => {
    // If the list can't be fetched, images simply stay blocked.
    if (needed) loadImageAllowed().catch(() => {});
  },
  { immediate: true },
);
const listed = computed(() => !!props.sender && imageAllowed.value.includes(props.sender));
const allowRemote = computed(() => clicked.value || listed.value);
// Once images are loaded by hand, still offer to remember the sender.
const offerAlways = computed(() => clicked.value && !!props.sender && props.remoteCount > 0 && !listed.value);
const safariLinks = linksOpenInSafari();
// Safari links navigate the top window, so only they need permission to.
const sandbox = "allow-same-origin allow-popups allow-popups-to-escape-sandbox" +
  (safariLinks ? " allow-top-navigation-by-user-activation" : "");
const srcdoc = computed(() => buildSrcdoc(props.html, { allowRemote: allowRemote.value, safariLinks }));

// Wide mail is shrunk to fit where it can be pinched back up. With a mouse it scrolls sideways instead, because
// there is no easy way to enlarge it again.
const touch = useMedia("(pointer: coarse)");
const zoomed = useZoomed();
watch(touch, () => fit());

// The frame is as tall as the message, so the page scrolls rather than the frame. Reading its size needs
// allow-same-origin; without allow-scripts nothing in the message can run.
const frame = ref<HTMLIFrameElement | null>(null);
let observer: ResizeObserver | undefined;
onBeforeUnmount(() => observer?.disconnect());

function naturalHeight(doc: Document): number {
  const root = doc.documentElement;
  // A sideways scrollbar, where it takes up space, must not cover the last line.
  const bar = root.scrollWidth > root.clientWidth ? (doc.defaultView?.innerHeight ?? 0) - root.clientHeight : 0;
  return Math.ceil(Math.max(root.getBoundingClientRect().height, doc.body.scrollHeight)) + bar;
}

function fit() {
  observer?.disconnect();
  const el = frame.value;
  const doc = el?.contentDocument;
  if (!el || !doc?.body || typeof ResizeObserver === "undefined") return;
  if (!touch.value) clearFit(doc);
  // Bounded: mail sized in viewport units would otherwise grow the frame for ever.
  let changes = 100;
  let last = 0;
  observer = new ResizeObserver(() => {
    const height = touch.value ? fitWidth(doc) : naturalHeight(doc);
    if (height === last || changes-- <= 0) return;
    last = height;
    el.style.height = `${height}px`;
  });
  observer.observe(doc.documentElement);
  observer.observe(doc.body);
  // An image can load wider than the frame without changing the height of the message.
  for (const img of doc.querySelectorAll("img")) observer.observe(img);
}

async function always() {
  failed.value = false;
  try {
    await alwaysLoadImages(props.sender!);
  } catch {
    failed.value = true;
  }
}
</script>

<template>
  <div class="email-frame">
    <p v-if="remoteCount > 0 && !allowRemote" class="remote">
      Remote images are blocked.
      <button type="button" @click="clicked = true">Load {{ remoteCount }} {{ remoteCount === 1 ? "image" : "images" }}</button>
      <button v-if="sender" type="button" class="quiet" :title="`Always load images from ${sender}`" @click="always">Always for this sender</button>
      <span v-if="failed" role="alert">Couldn't save that.</span>
    </p>
    <p v-else-if="offerAlways" class="remote">
      Images loaded.
      <button type="button" class="quiet" :title="`Always load images from ${sender}`" @click="always">Always load</button>
      <span v-if="failed" role="alert">Couldn't save that.</span>
    </p>
    <div class="body">
      <iframe ref="frame" :sandbox="sandbox" :srcdoc="srcdoc" title="Email content" @load="fit"></iframe>
      <!-- Touches on the iframe never reach the app, so this catches the ones useEdgeSwipe needs. It ignores them
           while zoomed in, so then the strip would only block the email's links. -->
      <div v-if="!zoomed" class="edge" data-edge-strip aria-hidden="true" :style="{ inlineSize: `calc(${EDGE}px - var(--safe-left))` }"></div>
    </div>
  </div>
</template>

<style scoped>
.remote { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; margin: 0.5rem var(--space); color: var(--text-muted); }
.body { position: relative; }
/* Phones only (the same breakpoint as AppShell), and not with a mouse, which would lose text selection there. */
.edge { display: none; position: absolute; inset-block: 0; left: 0; }
@media (pointer: coarse) and (max-width: 899.98px) { .edge { display: block; } }
iframe { display: block; inline-size: 100%; min-block-size: 4rem; border: 0; background: #fff; color-scheme: light; }
</style>
