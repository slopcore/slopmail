<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useMedia } from "../composables/useMedia";
import { clearFit, fitWidth } from "../mail/fitWidth";
import { useEmailTouch } from "../composables/useEmailTouch";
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
watch(touch, () => {
  reset();
  fit();
});

// The frame is as tall as the message, so the page scrolls rather than the frame. Reading its size needs
// allow-same-origin; without allow-scripts nothing in the message can run.
const frame = ref<HTMLIFrameElement | null>(null);
const box = ref<HTMLElement | null>(null);
/** The message's height at normal size. */
const height = ref(0);
const { zoom, selecting, reset, on } = useEmailTouch(box, frame);
watch(() => props.html, reset);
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
    const now = touch.value ? fitWidth(doc) : naturalHeight(doc);
    if (now === last || changes-- <= 0) return;
    last = now;
    height.value = now;
    el.style.height = `${now}px`;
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
    <div ref="box" class="body" :data-zoomed="zoom > 1 || null">
      <div class="page" :style="zoom > 1 ? { inlineSize: `${zoom * 100}%`, blockSize: `${height * zoom}px` } : undefined">
        <iframe ref="frame" :sandbox="sandbox" :srcdoc="srcdoc" title="Email content" :style="zoom > 1 ? { transform: `scale(${zoom})` } : undefined" @load="fit"></iframe>
        <!-- Touches on the iframe never reach the app: this takes them, for useEmailTouch and useEdgeSwipe. -->
        <div v-if="touch" class="layer" :class="{ aside: selecting }" data-touch-layer aria-hidden="true" v-on="on" @contextmenu.prevent></div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.remote { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; margin: 0.5rem var(--space); color: var(--text-muted); }
/* Zoomed: .page takes the space of the enlarged email, and .body scrolls it sideways. The iframe keeps its normal
   size (cqi: that of .body) and is only drawn larger, so zooming never changes the email's layout. */
.body { container-type: inline-size; }
.body[data-zoomed] { overflow: auto hidden; overscroll-behavior-x: contain; }
.page { position: relative; }
.body[data-zoomed] iframe { inline-size: 100cqi; transform-origin: 0 0; }
/* Scrolls as usual; pinching is ours. */
.layer { position: absolute; inset: 0; touch-action: pan-x pan-y; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent; }
.layer.aside { pointer-events: none; }
iframe { display: block; inline-size: 100%; min-block-size: 4rem; border: 0; background: #fff; color-scheme: light; }
</style>
