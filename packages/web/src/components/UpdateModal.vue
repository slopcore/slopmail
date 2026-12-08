<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { PROGRESS_LABELS, reloadForNewVersion, UPDATE_PHASES, update, type UpdatePhase } from "../update/state";

const VISIBLE_STEPS: readonly UpdatePhase[] = ["download", "migrate", "scheduler", "deploy", "finishing"];

const dlg = ref<HTMLDialogElement | null>(null);

const open = computed(() => Boolean(update.step || update.installed));
const latest = computed(() => update.status?.latest ?? "");

const heading = computed(() => {
  if (update.installed) return "Update installed";
  if (update.repairing) return "Finishing the update";
  return latest.value ? `Updating to ${latest.value}` : "Updating slopmail";
});

const statusText = computed(() => {
  if (update.installed) {
    return update.status?.updateAvailable && latest.value
      ? `slopmail ${latest.value} is installed. Reload to finish.`
      : "The update is finished. Reload to switch to the new version.";
  }
  return update.step ? `${PROGRESS_LABELS[update.step]}…` : "";
});

const progressMax = UPDATE_PHASES.length;
const progressValue = computed(() => {
  if (update.installed) return progressMax;
  if (!update.step) return 0;
  const idx = UPDATE_PHASES.indexOf(update.step);
  return idx >= 0 ? idx + 1 : 0;
});

function stepState(phase: UpdatePhase): "done" | "active" | "pending" {
  if (update.installed || update.step === "reloading") return "done";
  if (!update.step) return "pending";
  const currentIdx = UPDATE_PHASES.indexOf(update.step);
  const idx = UPDATE_PHASES.indexOf(phase);
  if (idx < currentIdx) return "done";
  if (idx === currentIdx) return "active";
  return "pending";
}

watch(
  dlg,
  (el) => {
    if (el && !el.open) el.showModal?.();
  },
  { flush: "post" },
);
</script>

<template>
  <dialog v-if="open" ref="dlg" class="update-modal" aria-labelledby="update-modal-title" aria-modal="true" @cancel.prevent>
    <div class="card">
      <img class="logo" src="/logo.svg" alt="" width="57" height="48" />
      <h2 id="update-modal-title">{{ heading }}</h2>
      <progress class="bar" :class="{ active: Boolean(update.step) }" :value="progressValue" :max="progressMax" :aria-label="heading"></progress>
      <p class="status" role="status" aria-live="polite">{{ statusText }}</p>
      <ol class="steps" aria-label="Update progress">
        <li v-for="phase in VISIBLE_STEPS" :key="phase" :class="stepState(phase)">
          <span class="marker" aria-hidden="true">{{ stepState(phase) === "done" ? "✓" : stepState(phase) === "active" ? "▸" : "·" }}</span>
          <span>{{ PROGRESS_LABELS[phase] }}</span>
        </li>
      </ol>
      <button v-if="update.installed" type="button" class="primary reload" @click="reloadForNewVersion()">Reload</button>
      <p v-else class="note">Your mail keeps arriving while slopmail updates. This page reloads automatically when it's done.</p>
    </div>
  </dialog>
</template>

<style scoped>
.update-modal {
  position: fixed;
  inset: 0;
  inline-size: 100%;
  block-size: 100%;
  max-inline-size: none;
  max-block-size: none;
  margin: 0;
  padding: max(1.5rem, var(--safe-top)) max(1.5rem, var(--safe-right)) max(1.5rem, var(--safe-bottom)) max(1.5rem, var(--safe-left));
  border: 0;
  box-shadow: none;
  background: radial-gradient(ellipse 70% 45% at 50% 0%, var(--bloom), transparent) fixed no-repeat var(--bg);
  color: var(--text);
}
.update-modal[open] {
  display: grid;
  place-items: center;
}
.update-modal::backdrop {
  background: var(--bg);
}

.card {
  inline-size: min(26rem, 100%);
  padding: clamp(1.25rem, 1rem + 1vw, 2rem);
  background: var(--surface);
  border: 3px solid var(--edge);
  box-shadow: 6px 6px 0 var(--shadow);
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
}

.logo {
  align-self: center;
  inline-size: 4.5rem;
  block-size: auto;
  image-rendering: pixelated;
  filter: drop-shadow(3px 3px 0 var(--shadow));
}

h2 {
  margin: 0;
  text-align: center;
}

.bar {
  appearance: none;
  inline-size: 100%;
  block-size: 0.9rem;
  border: 2px solid var(--edge);
  background: var(--surface-2);
  accent-color: var(--accent);
}
.bar::-webkit-progress-bar {
  background: var(--surface-2);
}
.bar::-webkit-progress-value {
  background: var(--accent);
}
.bar::-moz-progress-bar {
  background: var(--accent);
}

@media (prefers-reduced-motion: no-preference) {
  .logo {
    animation: bob 3s ease-in-out infinite;
  }
  .bar.active::-webkit-progress-value {
    transition: width 0.25s ease-out;
  }
  .bar.active::-moz-progress-bar {
    transition: width 0.25s ease-out;
  }
  .steps .active .marker {
    animation: pulse 1.2s steps(2) infinite;
  }
}
@keyframes bob {
  50% {
    translate: 0 -4px;
  }
}
@keyframes pulse {
  50% {
    opacity: 0.35;
  }
}

.status {
  margin: 0;
  text-align: center;
  font-weight: 600;
}

.steps {
  list-style: none;
  margin: 0;
  padding: 0.75rem;
  background: var(--surface-2);
  border: 1px solid var(--border);
  display: grid;
  gap: 0.35rem;
  font-size: 0.85rem;
}
.steps li {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}
.steps .marker {
  inline-size: 1em;
  flex-shrink: 0;
  text-align: center;
}
.steps .pending {
  color: var(--text-muted);
}
.steps .active {
  color: var(--text);
  font-weight: 600;
}
.steps .active .marker {
  color: var(--accent);
}
.steps .done {
  color: var(--text-muted);
}
.steps .done .marker {
  color: var(--accent-2);
}

.reload {
  align-self: center;
  min-inline-size: 10rem;
}

.note {
  margin: 0;
  text-align: center;
  color: var(--text-muted);
  font-size: 0.82rem;
}
</style>
