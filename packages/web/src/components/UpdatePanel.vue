<script setup lang="ts">
import { computed, onMounted } from "vue";
import { APP_VERSION, applyUpdate, PROGRESS_LABELS, refreshUpdate, reloadForNewVersion, update } from "../update/state";

const props = defineProps<{ serverVersion?: string }>();

const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

onMounted(() => {
  void refreshUpdate();
});

const s = computed(() => update.status);
const installed = computed(() => s.value?.current ?? (props.serverVersion || APP_VERSION));
const canApply = computed(() => Boolean(s.value?.canApply && !s.value.needsCli));
const busy = computed(() => update.checking || Boolean(update.step));
const progress = computed(() => (update.step ? `${PROGRESS_LABELS[update.step]}…` : ""));
</script>

<template>
  <section id="updates" aria-labelledby="s-up">
    <h2 id="s-up">Updates</h2>
    <p class="meta">
      Version {{ installed }}<template v-if="installed !== APP_VERSION"> · this page {{ APP_VERSION }}</template>
    </p>
    <template v-if="s">
      <p v-if="s.updateAvailable"><strong>Version {{ s.latest }} is available.</strong></p>
      <p v-else-if="s.latest">You're up to date.</p>
      <p v-if="s.checkedAt" class="meta">Last checked {{ fmt.format(new Date(s.checkedAt)) }}</p>
      <p v-if="s.checkError" class="error">Couldn't check for updates: {{ s.checkError }}</p>

      <template v-if="s.updateAvailable">
        <template v-if="canApply">
          <button type="button" :disabled="busy" @click="applyUpdate()">Update to {{ s.latest }}</button>
          <p v-if="progress" role="status">{{ progress }}</p>
          <p v-else class="meta">Your mail keeps arriving while slopmail updates. This page reloads when it's done.</p>
        </template>
        <template v-else>
          <p v-if="s.needsCli">This release changes how slopmail is set up, so it has to be installed from the command line.</p>
          <p>On a computer with Node.js 20 or later, run:</p>
          <pre><code>{{ s.cliCommand }}</code></pre>
          <p v-if="!s.canApply" class="meta">You only need to do this once: afterwards slopmail updates itself from here.</p>
        </template>
      </template>
      <p v-if="update.installed" role="status">
        Installed. <button type="button" @click="reloadForNewVersion()">Reload</button>
      </p>
      <p v-if="update.error" role="alert" class="error">{{ update.error }}</p>
    </template>
    <button type="button" :disabled="busy" @click="refreshUpdate(true)">{{ update.checking ? "Checking…" : "Check for updates" }}</button>
  </section>
</template>

<style scoped>
.meta { color: var(--text-muted); font-size: 0.85rem; }
.error { color: var(--danger); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: 0.5rem; background: var(--surface); border: 1px solid var(--border); }
</style>
