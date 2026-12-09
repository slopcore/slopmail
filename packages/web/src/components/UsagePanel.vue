<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { refreshUsage, usage } from "../api/endpoints";
import type { UsageItem, UsageReport } from "../api/types";

const report = ref<UsageReport | null>(null);
const error = ref("");
const loading = ref(false);

const num = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const timeFmt = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dateTimeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function bytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

const amount = (i: UsageItem, n: number) => (i.unit === "bytes" ? bytes(n) : num.format(n));
const pct = (i: UsageItem) => (i.limit > 0 ? (i.used / i.limit) * 100 : 0);
const pctLabel = (i: UsageItem) => {
  const p = pct(i);
  return p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`;
};
const periodLabel = (i: UsageItem) => (i.period === "day" ? "today" : i.period === "month" ? "this month" : "stored");
const scopeLabel = (i: UsageItem) => (i.scope === "account" ? "whole Cloudflare account" : "this domain only");

const meters = computed(() => report.value?.items.filter((i) => i.id !== "spam_checks") ?? []);
const spamChecks = computed(() => report.value?.items.find((i) => i.id === "spam_checks"));
const resets = computed(() => (report.value ? timeFmt.format(new Date(report.value.dayResetsAt)) : ""));

async function load(force = false) {
  loading.value = true;
  error.value = "";
  try {
    report.value = await (force ? refreshUsage() : usage());
  } catch {
    error.value = "Could not load usage.";
  } finally {
    loading.value = false;
  }
}

onMounted(() => void load());
</script>

<template>
  <section id="usage" aria-labelledby="s-us">
    <h2 id="s-us">Usage</h2>
    <p class="meta">How much of Cloudflare's free plan is used. Daily allowances start again at {{ resets || "midnight UTC" }} (midnight UTC).</p>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <template v-if="report">
      <ul class="meters">
        <li v-for="i in meters" :key="i.id" :data-usage="i.id">
          <div class="row">
            <span class="name">{{ i.label }}<template v-if="i.note"> <span class="meta">({{ i.note }})</span></template></span>
            <span class="pct" :class="{ high: pct(i) >= 90 }">{{ pctLabel(i) }}</span>
          </div>
          <div
            class="bar"
            role="meter"
            :aria-label="i.label"
            :aria-valuenow="Math.min(i.used, i.limit)"
            aria-valuemin="0"
            :aria-valuemax="i.limit"
            :aria-valuetext="`${amount(i, i.used)} of ${amount(i, i.limit)}`"
          >
            <span :class="{ high: pct(i) >= 90 }" :style="{ inlineSize: `${Math.min(100, pct(i))}%` }" />
          </div>
          <span class="meta">
            <template v-if="i.estimate">About </template>{{ amount(i, i.used) }} of {{ amount(i, i.limit) }} {{ periodLabel(i) }} · {{ scopeLabel(i) }}
          </span>
        </li>
      </ul>
      <p v-if="spamChecks" class="meta">
        Spam checks today on this domain: {{ num.format(spamChecks.used) }} ({{ spamChecks.note }}).
      </p>

      <template v-if="report.account === 'no_token' || report.account === 'no_permission'">
        <p>
          These are this domain's own numbers<template v-if="report.items.some((i) => i.estimate)">, and Workers AI is an estimate</template>.
          Workers AI's 10,000 neurons a day are shared by every domain and Worker on your Cloudflare account. To see
          the whole account's usage, run this once on a computer with Node.js 20 or later:
        </p>
        <pre><code>{{ report.cliCommand }}</code></pre>
      </template>
      <p v-else-if="report.account === 'error'" class="error">Couldn't read Cloudflare's numbers: {{ report.accountError }}</p>
      <p v-else-if="report.accountError" class="meta">Some numbers are missing: {{ report.accountError }}</p>
      <p class="meta">Updated {{ dateTimeFmt.format(new Date(report.fetchedAt)) }}. Cloudflare's numbers can lag a few minutes. Monthly allowances renew on your plan's billing date; here "this month" counts from the 1st.</p>
    </template>
    <button type="button" :disabled="loading" @click="load(true)">{{ loading ? "Loading…" : "Refresh" }}</button>
  </section>
</template>

<style scoped>
.meta { color: var(--text-muted); font-size: 0.85rem; }
.error { color: var(--danger); }
.meters { list-style: none; padding: 0; margin: 0 0 1rem; display: grid; gap: 0.875rem; }
.meters li { display: grid; gap: 0.25rem; }
.row { display: flex; justify-content: space-between; gap: 0.75rem; align-items: baseline; }
.name { overflow-wrap: anywhere; }
.name .meta { margin-inline-start: 0.4em; }
.pct { font-variant-numeric: tabular-nums; }
.pct.high { color: var(--danger); font-weight: 600; }
.bar { block-size: 0.5rem; background: var(--surface-2); border: 1px solid var(--border); overflow: hidden; }
.bar > span { display: block; block-size: 100%; background: var(--accent-2); }
.bar > span.high { background: var(--danger); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: 0.5rem; background: var(--surface); border: 1px solid var(--border); }
</style>
