<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import type { MessageMeta } from "../api/types";
import type { LoadedMessage } from "../mail/rawCache";
import { sanitizeEmailHtml, textToHtml } from "../mail/render";
import AttachmentList from "./AttachmentList.vue";
import EmailFrame from "./EmailFrame.vue";
import NavIcon from "./NavIcon.vue";
import SenderAvatar from "./SenderAvatar.vue";

const props = defineProps<{
  meta: MessageMeta;
  expanded: boolean;
  loaded: LoadedMessage | null;
  error: boolean;
  /** Offer to fold this message away: only in a conversation. */
  collapsible?: boolean;
}>();
const emit = defineEmits<{ toggle: []; retry: [] }>();

const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const date = computed(() => fmt.format(new Date(props.meta.receivedAt)));
const from = computed(() =>
  props.meta.fromName ? `${props.meta.fromName} <${props.meta.fromAddr}>` : props.meta.fromAddr,
);
const authFailed = computed(() => {
  const a = props.meta.auth;
  return !!a && (a.spf === "fail" || a.dkim === "fail" || a.dmarc === "fail");
});

// "Always load images" is only for mail that really is from that address: a From line is easy to forge.
const trustedSender = computed(() => {
  const m = props.meta;
  return m.direction === "in" && !m.spam && m.auth?.dmarc === "pass" ? m.fromAddr.toLowerCase() : null;
});

const body = computed(() => {
  const l = props.loaded;
  if (!l || !l.parsed.ok) return null;
  if (l.parsed.html) return sanitizeEmailHtml(l.parsed.html, l.inline);
  return { html: textToHtml(l.parsed.text ?? ""), remoteCount: 0 };
});

const emlUrl = ref<string | null>(null);
function revokeEml() {
  if (emlUrl.value) URL.revokeObjectURL(emlUrl.value);
  emlUrl.value = null;
}
watch(
  () => props.loaded,
  (l) => {
    revokeEml();
    if (l && !l.parsed.ok && l.raw) emlUrl.value = URL.createObjectURL(new Blob([l.raw], { type: "application/octet-stream" }) /* never rendered, only downloaded */);
  },
  { immediate: true },
);
onBeforeUnmount(revokeEml);
</script>

<template>
  <article class="card" :data-expanded="expanded">
    <button v-if="!expanded" type="button" class="summary" @click="emit('toggle')">
      <SenderAvatar :name="meta.fromName" :address="meta.fromAddr" :logo-domain="meta.logoDomain" />
      <span class="who">{{ meta.fromName || meta.fromAddr }}</span>
      <time class="when" :datetime="new Date(meta.receivedAt).toISOString()">{{ date }}</time>
    </button>
    <template v-else>
      <header class="head">
        <SenderAvatar class="face" :name="meta.fromName" :address="meta.fromAddr" :logo-domain="meta.logoDomain" />
        <dl>
          <div><dt>From</dt><dd>{{ from }}</dd></div>
          <div><dt>To</dt><dd>{{ meta.to.join(", ") }}</dd></div>
          <div v-if="meta.cc.length"><dt>Cc</dt><dd>{{ meta.cc.join(", ") }}</dd></div>
          <div><dt>Date</dt><dd><time :datetime="new Date(meta.receivedAt).toISOString()">{{ date }}</time></dd></div>
        </dl>
        <button v-if="collapsible" type="button" class="collapse icon-btn" title="Collapse" :aria-label="`Collapse message from ${meta.fromName || meta.fromAddr}`" @click="emit('toggle')"><NavIcon name="collapse" /></button>
      </header>
      <p v-if="authFailed" role="alert" class="auth">This sender failed authentication checks — it may be forged</p>
      <p v-if="error" role="alert" class="msg">Couldn't load this message. <button type="button" @click="emit('retry')">Retry</button></p>
      <p v-else-if="!loaded" role="status" class="msg">Loading…</p>
      <template v-else-if="!loaded.parsed.ok">
        <p class="msg">This message couldn't be displayed. Showing the raw source.</p>
        <pre class="raw">{{ loaded.parsed.rawText }}</pre>
        <a v-if="emlUrl" :href="emlUrl" download="message.eml">Download .eml</a>
      </template>
      <template v-else-if="body">
        <EmailFrame :html="body.html" :remote-count="body.remoteCount" :sender="trustedSender" />
        <AttachmentList :attachments="loaded.parsed.attachments" />
      </template>
    </template>
  </article>
</template>

<style scoped>
.card { border-block-start: 2px solid var(--border); background: var(--surface); container: card / inline-size; }
.card:last-child { border-block-end: 2px solid var(--border); }
.summary { display: flex; flex-wrap: wrap; inline-size: 100%; gap: 0.25rem 1rem; align-items: center; background: none; border: 0; border-radius: var(--radius); box-shadow: none; padding: 0.6rem var(--space); text-align: start; font: inherit; text-transform: none; letter-spacing: normal; }
.summary:hover { translate: none; box-shadow: none; background: var(--surface-2); }
.who { flex: 1; min-inline-size: 0; overflow-wrap: anywhere; }
.when { color: var(--text-muted); }
.face { margin-block-start: 0.2rem; }
.head { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 0 0.5rem; padding: 0.4rem var(--space); border-block-end: 1px solid var(--border); }
.collapse { grid-column: 3; align-self: start; padding: 0; background: none; border-color: transparent; box-shadow: none; }
dl { margin: 0; display: grid; gap: 0.1rem; min-inline-size: 0; padding-block: 0.2rem; }
dl div { display: flex; gap: 0.5rem; }
dt { color: var(--text-muted); min-inline-size: 3rem; }
dd { margin: 0; min-inline-size: 0; overflow-wrap: anywhere; }
/* Very narrow cards: label above value. */
@container card (inline-size < 22rem) {
  dl div { flex-direction: column; gap: 0; }
  dl div + div { margin-block-start: 0.25rem; }
}
.auth { margin: 0; padding: 0.5rem var(--space); color: var(--danger); border-block-end: 1px solid var(--danger); font-weight: 600; }
.msg, .raw, .card > a { margin: 0.75rem var(--space); }
.card > :deep(.attachments) { margin: 0.75rem var(--space); }
.raw { white-space: pre-wrap; overflow-wrap: anywhere; max-block-size: 60dvh; overflow: auto; }
</style>
