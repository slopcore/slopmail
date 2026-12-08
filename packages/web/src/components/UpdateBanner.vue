<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { getMe } from "../session";
import {
  applyUpdate,
  autoReload,
  bundleIsStale,
  dismiss,
  ensureUpdateStatus,
  isDismissed,
  PROGRESS_LABELS,
  reloadForNewVersion,
  repairInstall,
  update,
} from "../update/state";

const stale = ref(false);
const reloading = ref(false);
const hidden = ref(false);

onMounted(() => {
  void ensureUpdateStatus();
  getMe().then(
    (m) => {
      stale.value = bundleIsStale(m.version);
      if (stale.value) reloading.value = autoReload(m.version);
    },
    () => {},
  );
});

const latest = computed(() => update.status?.latest ?? "");
const canApply = computed(() => Boolean(update.status?.canApply && !update.status.needsCli));
const show = computed(
  () =>
    Boolean(update.step || update.installed) ||
    Boolean(update.error && update.status?.repair) ||
    Boolean(update.status?.updateAvailable && !hidden.value && !isDismissed(latest.value)),
);
const progress = computed(() => (update.step ? PROGRESS_LABELS[update.step] : ""));

function later() {
  dismiss(latest.value);
  hidden.value = true;
}
</script>

<template>
  <p v-if="reloading" role="status" class="update">Finishing the update…</p>
  <p v-else-if="stale" role="status" class="update">
    A new version of slopmail is installed.
    <button type="button" @click="reloadForNewVersion()">Reload</button>
  </p>
  <div v-else-if="show" class="update" role="status" aria-live="polite">
    <template v-if="update.step">
      <span v-if="update.repairing">Finishing the update: {{ progress }}…</span>
      <span v-else>Updating to {{ latest }}: {{ progress }}…</span>
    </template>
    <template v-else-if="update.installed">
      <span v-if="!update.status?.updateAvailable">The update is finished.</span>
      <span v-else>slopmail {{ latest }} is installed.</span>
      <button type="button" @click="reloadForNewVersion()">Reload</button>
    </template>
    <template v-else-if="update.error && update.status?.repair && !update.status.updateAvailable">
      <span role="alert" class="error">Couldn't finish the last update: {{ update.error }}</span>
      <button type="button" @click="repairInstall()">Try again</button>
    </template>
    <template v-else>
      <span>slopmail {{ latest }} is available<template v-if="update.status"> (you have {{ update.status.current }})</template>.</span>
      <button v-if="canApply" type="button" @click="applyUpdate()">{{ update.error ? "Try again" : "Update now" }}</button>
      <router-link v-else to="/settings#updates">How to update</router-link>
      <span v-if="update.error" role="alert" class="error">{{ update.error }}</span>
      <button type="button" class="quiet icon-btn dismiss" aria-label="Dismiss until the next version" title="Dismiss until the next version" @click="later">&times;</button>
    </template>
  </div>
</template>

<style scoped>
.update { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin: 0; padding: 0.4rem 0.75rem; padding-inline-start: max(0.75rem, var(--space)); background: var(--surface-2); border-bottom: 2px solid var(--border); box-shadow: inset 3px 0 0 var(--accent-2); font-size: 0.9rem; }
.dismiss { margin-inline-start: auto; font-size: 1rem; }
.error { color: var(--danger); }
</style>
