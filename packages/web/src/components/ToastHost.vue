<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from "vue";
import { runAction, runUndo, toast } from "../mail/toast";

const TIMEOUT_MS = 5000;
const box = ref<HTMLElement | null>(null);
let timer: ReturnType<typeof setTimeout> | undefined;
let hovered = false;
let focused = false;

function stop() {
  clearTimeout(timer);
}
// The countdown waits while the pointer or keyboard focus is on the toast, then starts over.
function start() {
  stop();
  if (toast.value && !hovered && !focused) timer = setTimeout(() => (toast.value = null), TIMEOUT_MS);
}
function hover(on: boolean) {
  hovered = on;
  start();
}
function focus(on: boolean) {
  focused = on;
  start();
}

watch(toast, async (t) => {
  hovered = focused = false;
  start();
  await nextTick();
  // A manual popover sits in the top layer without closing anything else.
  const el = box.value;
  try {
    if (t && el && !el.matches(":popover-open")) el.showPopover();
  } catch {
    // no popover support: the fixed position still shows it
  }
});
onBeforeUnmount(stop);
</script>

<template>
  <div role="region" aria-label="Notifications" class="host">
    <!-- Always in the page so screen readers hear what goes into it. -->
    <p class="sr-only" aria-live="polite" aria-atomic="true">{{ toast ? `${toast.message}${toast.action ? `. ${toast.action.label} available` : ""}${toast.undo ? ". Undo available" : ""}` : "" }}</p>
    <div v-if="toast" ref="box" class="toast" popover="manual" @pointerenter="hover(true)" @pointerleave="hover(false)" @focusin="focus(true)" @focusout="focus(false)">
      <span class="message">{{ toast.message }}</span>
      <button v-if="toast.action" type="button" data-action="toast-action" @click="runAction(toast)">{{ toast.action.label }}</button>
      <button v-if="toast.undo" type="button" data-action="undo" @click="runUndo(toast)">Undo</button>
      <button type="button" class="quiet icon-btn" aria-label="Dismiss" title="Dismiss" @click="toast = null">&times;</button>
    </div>
  </div>
</template>

<style scoped>
/* Out of the page flow: in flow, the hidden live region sat just below the screen-high shell and made the
   whole page scroll a little, so the message list could slide up under the header on phones. */
.host {
  position: fixed;
  inset: 0 auto auto 0;
}
.toast {
  position: fixed;
  inset: auto 0.75rem calc(0.75rem + var(--safe-bottom)) 0.75rem;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  inline-size: fit-content;
  max-inline-size: calc(100% - 1.5rem);
  margin: 0 auto;
  padding: 0.375rem 0.5rem 0.375rem 1rem;
  border: 2px solid var(--edge);
  background: var(--surface);
  color: var(--text);
  box-shadow: 4px 4px 0 var(--shadow);
}
.message { min-inline-size: 0; }
</style>
