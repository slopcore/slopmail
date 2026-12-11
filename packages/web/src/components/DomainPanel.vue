<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { domainChecks } from "../api/endpoints";
import type { CheckStatus, DomainCheck, DomainReport, RecordFix } from "../api/types";

const report = ref<DomainReport | null>(null);
const error = ref("");
const loading = ref(false);
const copied = ref("");

const dateTimeFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const STATUS: Record<CheckStatus, { label: string; mark: string }> = {
  pass: { label: "Pass", mark: "✓" },
  warn: { label: "Warning", mark: "!" },
  fail: { label: "Fail", mark: "✕" },
  info: { label: "Optional", mark: "i" },
};

const counts = computed(() => {
  const c = { pass: 0, warn: 0, fail: 0, info: 0 };
  for (const x of report.value?.checks ?? []) c[x.status]++;
  return c;
});

const headline = computed(() => {
  const { fail, warn } = counts.value;
  if (!report.value) return "";
  if (!fail && !warn) return "Everything that matters is set up.";
  const parts = [fail && `${fail} ${fail === 1 ? "problem" : "problems"} to fix`, warn && `${warn} ${warn === 1 ? "warning" : "warnings"}`].filter(Boolean);
  return `${parts.join(" and ")}.`;
});

// Open the guidance straight away where something needs doing.
const openByDefault = (c: DomainCheck) => c.status === "fail" || c.status === "warn";

async function load() {
  loading.value = true;
  error.value = "";
  try {
    report.value = await domainChecks();
  } catch {
    error.value = "Could not check the domain.";
  } finally {
    loading.value = false;
  }
}

async function copy(text: string, key: string) {
  try {
    await navigator.clipboard.writeText(text);
    copied.value = key;
    setTimeout(() => {
      if (copied.value === key) copied.value = "";
    }, 2000);
  } catch {
    error.value = "Could not copy. Select the text and copy it yourself.";
  }
}

const recordKey = (c: DomainCheck, i: number, field: string) => `${c.id}-${i}-${field}`;
const fields = (r: RecordFix) =>
  [
    { id: "type", label: "Type", value: r.type, copy: false },
    { id: "name", label: "Name", value: r.name, copy: true },
    ...(r.priority !== undefined ? [{ id: "priority", label: "Priority", value: String(r.priority), copy: false }] : []),
    { id: "value", label: r.type === "MX" ? "Mail server" : "Content", value: r.value, copy: true },
  ] as const;

onMounted(() => void load());
</script>

<template>
  <section aria-labelledby="s-dm">
    <h2 id="s-dm">Domain</h2>
    <p class="meta">
      Checks the DNS records<template v-if="report"> for <strong>{{ report.domain }}</strong></template> that decide whether your mail arrives and
      whether what you send lands in the inbox. DNS changes can take a few minutes to show here.
    </p>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <p v-if="report" class="headline" :class="{ bad: counts.fail, warn: !counts.fail && counts.warn }" role="status">{{ headline }}</p>

    <ul v-if="report" class="checks">
      <li v-for="c in report.checks" :key="c.id" :data-check="c.id" :data-status="c.status">
        <div class="head">
          <span class="badge" :class="c.status"><span aria-hidden="true">{{ STATUS[c.status].mark }}</span> {{ STATUS[c.status].label }}</span>
          <h3>{{ c.label }}</h3>
        </div>
        <p class="about meta">{{ c.about }}</p>
        <p class="summary">{{ c.summary }}</p>

        <details v-if="c.fix" class="fix" :open="openByDefault(c)">
          <summary>{{ c.status === "info" ? "How to set it up" : "How to fix" }}</summary>
          <ol>
            <li v-for="(s, i) in c.fix.steps" :key="i">
              <template v-if="typeof s === 'string'">{{ s }}</template>
              <div v-else class="code">
                <pre><code>{{ s.code }}</code></pre>
                <button type="button" class="quiet" @click="copy(s.code, `${c.id}-code-${i}`)">{{ copied === `${c.id}-code-${i}` ? "Copied" : "Copy" }}</button>
              </div>
            </li>
          </ol>
          <div v-for="(r, i) in c.fix.records" :key="i" class="record" :aria-label="`${r.type} record for ${r.name}`" role="group">
            <p v-if="r.replaces" class="meta replaces">Replaces <code>{{ r.replaces }}</code></p>
            <dl>
              <template v-for="f in fields(r)" :key="f.id">
                <dt>{{ f.label }}</dt>
                <dd>
                  <code>{{ f.value }}</code>
                  <button
                    v-if="f.copy"
                    type="button"
                    class="quiet copy"
                    :aria-label="`Copy ${f.label.toLowerCase()}`"
                    @click="copy(f.value, recordKey(c, i, f.id))"
                  >{{ copied === recordKey(c, i, f.id) ? "Copied" : "Copy" }}</button>
                </dd>
              </template>
            </dl>
          </div>
        </details>

        <details v-if="c.found.length" class="found">
          <summary>Records found</summary>
          <ul>
            <li v-for="(f, i) in c.found" :key="i"><code>{{ f }}</code></li>
          </ul>
        </details>
      </li>
    </ul>

    <p v-if="report" class="meta">Checked {{ dateTimeFmt.format(new Date(report.checkedAt)) }}.</p>
    <button type="button" :disabled="loading" @click="load">{{ loading ? "Checking…" : "Check again" }}</button>
  </section>
</template>

<style scoped>
.meta { color: var(--text-muted); font-size: 0.85rem; }
.error { color: var(--danger); }
.headline { font-weight: 600; color: var(--ok); }
.headline.warn { color: var(--warn); }
.headline.bad { color: var(--danger); }
.checks { list-style: none; padding: 0; margin: 0 0 1rem; }
.checks > li { padding-block: 0.875rem; min-inline-size: 0; }
.checks > li + li { border-block-start: 1px solid var(--border); }
.head { display: flex; align-items: center; gap: 0.625rem; flex-wrap: wrap; }
h3 { margin: 0; font-size: 1rem; }
.badge {
  display: inline-flex;
  align-items: center;
  gap: 0.3em;
  padding: 0.1rem 0.45rem;
  border: 2px solid currentColor;
  font-size: 0.8rem;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
}
.badge.pass { color: var(--ok); }
.badge.warn { color: var(--warn); }
.badge.fail { color: var(--danger); }
.badge.info { color: var(--text-muted); }
.about { margin-block: 0.25rem 0; }
.summary { margin-block: 0.375rem 0; overflow-wrap: anywhere; }
details { margin-block-start: 0.5rem; }
summary { cursor: pointer; min-block-size: var(--target-size, 2.75rem); display: flex; align-items: center; font-weight: 600; color: var(--accent-2); }
summary::-webkit-details-marker { display: none; }
summary::before { content: "▸"; margin-inline-end: 0.4em; }
details[open] > summary::before { content: "▾"; }
ol { margin: 0 0 0.75rem; padding-inline-start: 1.25rem; display: grid; gap: 0.375rem; }
ol li { overflow-wrap: anywhere; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85em; overflow-wrap: anywhere; word-break: break-all; }
pre { margin: 0.375rem 0; padding: 0.5rem; white-space: pre-wrap; background: var(--surface); border: 1px solid var(--border); }
.code { display: grid; justify-items: start; }
.record { margin-block-start: 0.5rem; padding: 0.5rem 0.625rem; background: var(--surface); border: 1px solid var(--border); }
.replaces { margin: 0 0 0.375rem; overflow-wrap: anywhere; }
dl { margin: 0; display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0.25rem 0.75rem; align-items: start; }
dt { color: var(--text-muted); font-size: 0.85rem; padding-block-start: 0.15rem; }
dd { margin: 0; display: flex; align-items: flex-start; gap: 0.5rem; min-inline-size: 0; }
dd code { flex: 1; min-inline-size: 0; padding-block-start: 0.15rem; }
.copy { flex: none; }
.found ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 0.25rem; }
</style>
