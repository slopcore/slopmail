<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from "vue-router";
import { ApiError } from "../api/client";
import { thread as fetchThread, upload } from "../api/endpoints";
import type { Me } from "../api/types";
import NavIcon from "../components/NavIcon.vue";
import RecipientInput from "../components/RecipientInput.vue";
import {
  MAX_TOTAL_BYTES,
  MAX_UPLOADS,
  createDraft,
  htmlToPlain,
  newClientId,
  oneLine,
  replyDraft,
  sendDraft,
  totalUploadBytes,
  validateDraft,
  type Draft,
} from "../mail/compose";
import { notice } from "../mail/notice";
import { enqueue, getOutboxEntry, removeFromOutbox, type PendingFile } from "../mail/outbox";
import { loadMessage } from "../mail/rawCache";
import { getMe } from "../session";

const route = useRoute();
const router = useRouter();

const me = ref<Me | null>(null);
const status = ref<"loading" | "ready" | "error">("loading");
const draft = reactive<Draft>(createDraft({ fromLocal: "me" }));
const forwarding = ref(false);
const error = ref("");
const retryable = ref(false);
const busy = ref(false);
const sent = ref(false);
// `file`: picked (or failed to upload) while offline; uploaded from the Outbox when the connection returns.
const pending = reactive<{ key: number; name: string; loaded: number; total: number; error?: string; file?: PendingFile }[]>([]);
let pendingKey = 0;
let snapshot = "";
const refs = { to: ref<InstanceType<typeof RecipientInput>>(), cc: ref<InstanceType<typeof RecipientInput>>(), bcc: ref<InstanceType<typeof RecipientInput>>() };
const showCc = ref(false);
const leaveDlg = ref<HTMLDialogElement>();
const online = ref(navigator.onLine);
const onOnline = () => (online.value = navigator.onLine);
/** The Outbox entry being edited: replaced by this draft once it is sent or queued. */
let fromOutbox: string | null = null;
let leaveResolve: ((ok: boolean) => void) | null = null;

const disabled = computed(() => me.value?.sendingEnabled === false);
// Locked while sending and after a retryable failure so a retry can never carry edits the server may not see.
const locked = computed(() => disabled.value || busy.value || retryable.value);
const domain = computed(() => me.value?.domain ?? "");
watch(() => draft.subject, (v) => { if (/[\r\n]/.test(v)) draft.subject = oneLine(v); });
watch(() => draft.fromName, (v) => { if (/[\r\n]/.test(v)) draft.fromName = oneLine(v); });
const snap = () =>
  JSON.stringify([draft.fromLocal, draft.fromName, draft.to, draft.cc, draft.bcc, draft.subject, draft.text, draft.uploads.map((u) => u.id), pending.map((p) => p.key)]);
const deferred = () => pending.filter((p) => p.file);
const deferredBytes = () => deferred().reduce((n, p) => n + p.total, 0);
const dirty = computed(() => !sent.value && (snap() !== snapshot || pending.length > 0));

let initGen = 0;
async function init() {
  const mine = ++initGen;
  status.value = "loading";
  Object.assign(draft, createDraft({ fromLocal: "me" }), { replyToMessageId: undefined });
  pending.splice(0);
  error.value = "";
  retryable.value = false;
  sent.value = false;
  forwarding.value = false;
  fromOutbox = null;
  try {
    me.value = await getMe();
    const mode = String(route.query.mode ?? "");
    const id = String(route.query.id ?? "");
    const tid = String(route.query.thread ?? "");
    const ob = String(route.query.outbox ?? "");
    if (ob) {
      const e = await getOutboxEntry(ob);
      if (!e) throw new Error("not in the Outbox");
      if (mine !== initGen) return;
      // A new clientId: the edited message is a new send (the old one was refused, so never went out).
      Object.assign(draft, createDraft({ ...e.draft }));
      for (const f of e.files) pending.push({ key: ++pendingKey, name: f.name, loaded: 0, total: f.blob.size, file: f });
      fromOutbox = ob;
    } else if ((mode === "reply" || mode === "replyAll" || mode === "forward") && id && tid) {
      const r = await fetchThread(tid);
      const meta = r.messages.find((m) => m.id === id);
      if (!meta) throw new Error("original not found");
      const l = await loadMessage(meta);
      const text = l.parsed.text ?? (l.parsed.html ? htmlToPlain(l.parsed.html) : l.parsed.rawText ?? null);
      if (mine !== initGen) return;
      Object.assign(draft, replyDraft({ ...meta, text }, mode, me.value.domain));
      forwarding.value = mode === "forward";
    }
    if (mine !== initGen) return;
    snapshot = snap();
    status.value = "ready";
  } catch {
    if (mine === initGen) status.value = "error";
  }
}
onMounted(() => {
  void init();
  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOnline);
});
onBeforeUnmount(() => {
  window.removeEventListener("beforeunload", onBeforeUnload);
  window.removeEventListener("online", onOnline);
  window.removeEventListener("offline", onOnline);
});

function onBeforeUnload(e: BeforeUnloadEvent) {
  if (dirty.value) e.preventDefault();
}
watch(
  () => [route.path, route.query.mode, route.query.id, route.query.thread, route.query.outbox],
  () => {
    if (route.path === "/compose") void init();
  },
);
const confirmLeave = () => {
  if (!dirty.value) return true;
  return new Promise<boolean>((resolve) => {
    leaveResolve = resolve;
    const d = leaveDlg.value;
    if (d?.showModal) d.showModal();
    else if (d) d.setAttribute("open", "");
  });
};
onBeforeRouteLeave(confirmLeave);
onBeforeRouteUpdate(confirmLeave);
function answerLeave(ok: boolean) {
  leaveDlg.value?.close?.();
  leaveDlg.value?.removeAttribute("open");
  leaveResolve?.(ok);
  leaveResolve = null;
}

async function onFiles(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  error.value = "";
  for (const f of files) {
    const inflight = pending.filter((p) => !p.error).length; // uploading or waiting for the connection
    if (draft.uploads.length + inflight >= MAX_UPLOADS) {
      error.value = `Too many attachments (limit ${MAX_UPLOADS}).`;
      break;
    }
    if (totalUploadBytes(draft) + deferredBytes() + f.size > MAX_TOTAL_BYTES) {
      error.value = `${f.name} would exceed the total attachment limit of about 29 MB.`;
      continue;
    }
    const p = reactive({ key: ++pendingKey, name: f.name, loaded: 0, total: f.size, error: undefined as string | undefined, file: undefined as PendingFile | undefined });
    pending.push(p);
    const later = () => (p.file = { name: f.name, type: f.type, blob: f });
    if (!navigator.onLine) {
      later();
      continue;
    }
    const g = initGen; // a result for a draft that has since been replaced is dropped
    upload(f, (loaded, total) => {
      p.loaded = loaded;
      p.total = total || f.size;
    })
      .then((r) => {
        if (g !== initGen) return;
        draft.uploads.push({ id: r.id, filename: r.filename, size: r.size });
        const i = pending.indexOf(p);
        if (i >= 0) pending.splice(i, 1);
      })
      .catch((e: unknown) => {
        if (g !== initGen) return;
        if (!(e instanceof ApiError) || e.status === 0) later();
        else p.error = "Upload failed";
      });
  }
}
function removeUpload(i: number) {
  draft.uploads.splice(i, 1);
}
function dismissPending(p: (typeof pending)[number]) {
  const i = pending.indexOf(p);
  if (i >= 0) pending.splice(i, 1);
}

function discardAndEdit() {
  // Explicit user choice: a fresh clientId, so the edited message is a new send.
  draft.clientId = newClientId();
  retryable.value = false;
  error.value = "";
}

async function doSend() {
  if (busy.value || disabled.value) return;
  for (const r of [refs.to, refs.cc, refs.bcc]) r.value?.commit();
  error.value = "";
  retryable.value = false;
  if (pending.some((p) => !p.error && !p.file)) {
    error.value = "Wait for attachments to finish uploading.";
    return;
  }
  const files = deferred();
  // Files still to upload count towards the attachment limits too.
  const bad = validateDraft({ ...draft, uploads: [...draft.uploads, ...files.map((p) => ({ id: "", filename: p.name, size: p.total }))] });
  if (bad) {
    error.value = bad;
    return;
  }
  busy.value = true;
  try {
    // Offline, or attachments waiting for the connection: straight to the Outbox.
    if (files.length || !navigator.onLine) return await toOutbox();
    const out = await sendDraft(draft); // same draft object => same clientId on every retry
    if (out.kind === "error" && out.offline) return await toOutbox();
    if (out.kind === "error") {
      error.value = out.message;
      retryable.value = out.retryable;
      return;
    }
    sent.value = true;
    if (fromOutbox) void removeFromOutbox(fromOutbox);
    // A thread that was never stored doesn't exist, so land on the Sent list instead.
    await router.push(out.stored ? `/view/sent/thread/${encodeURIComponent(out.threadId)}` : "/view/sent");
    // Set after navigating: AppShell clears it on the next route change.
    if (!out.stored) notice.value = "Sent, but not saved to Sent.";
  } finally {
    busy.value = false;
  }
}

/** Queues the draft (same clientId, so a send that did reach the server isn't repeated) and leaves Compose. */
async function toOutbox() {
  try {
    await enqueue(draft, deferred().map((p) => p.file!));
  } catch {
    error.value = "Couldn't save the message for sending later. Try again when you're online.";
    return;
  }
  sent.value = true;
  if (fromOutbox) void removeFromOutbox(fromOutbox);
  await router.push("/view/inbox");
  notice.value = "Saved to the Outbox. It will send when you're back online.";
}
</script>

<template>
  <section class="compose" aria-labelledby="compose-h">
    <h1 id="compose-h">{{ forwarding ? "Forward" : draft.replyToMessageId ? "Reply" : "New message" }}</h1>
    <p v-if="status === 'loading'" role="status">Loading…</p>
    <p v-else-if="status === 'error'" role="alert">
      Couldn't load this message. <button type="button" @click="init">Retry</button>
    </p>
    <form v-else @submit.prevent="doSend">
      <p v-if="disabled" role="alert" class="warn">
        Sending isn't set up for this domain — re-run <code>npx slopmail {{ domain }}</code>
      </p>
      <fieldset :disabled="locked">
        <legend class="sr">Message</legend>
        <div class="from">
          <label for="from-local">From</label>
          <span class="addr">
            <input id="from-local" v-model="draft.fromLocal" name="fromLocal" type="text" autocomplete="off" autocapitalize="off" /><span class="domain">@{{ domain }}</span>
          </span>
        </div>
        <RecipientInput :ref="refs.to" v-model="draft.to" label="To" name="to" />
        <p v-if="!showCc && !draft.cc.length && !draft.bcc.length" class="cc"><button type="button" class="quiet" @click="showCc = true">Add Cc/Bcc</button></p>
        <template v-else>
          <RecipientInput :ref="refs.cc" v-model="draft.cc" label="Cc" name="cc" />
          <RecipientInput :ref="refs.bcc" v-model="draft.bcc" label="Bcc" name="bcc" />
        </template>
        <div class="row">
          <label for="subject">Subject</label>
          <input id="subject" v-model="draft.subject" name="subject" type="text" />
        </div>
        <label class="sr" for="body">Message body</label>
        <textarea id="body" v-model="draft.text" name="text" rows="14"></textarea>
        <p v-if="forwarding" class="hint">Attachments from the original aren't forwarded.</p>
        <div class="files">
          <label class="attach icon-btn" title="Attach files">
            <NavIcon name="attach" /><span class="sr">Attach files</span>
            <input id="attach" class="sr" type="file" multiple @change="onFiles" />
          </label>
          <ul>
            <li v-for="(u, i) in draft.uploads" :key="u.id">
              {{ u.filename }} ({{ Math.ceil(u.size / 1024) }} KB)
              <button type="button" :aria-label="`Remove ${u.filename}`" @click="removeUpload(i)">&times;</button>
            </li>
            <li v-for="p in pending" :key="p.key">
              {{ p.name }}
              <template v-if="p.file">
                <span class="hint">uploads when you're online</span>
                <button type="button" :aria-label="`Remove ${p.name}`" @click="dismissPending(p)">&times;</button>
              </template>
              <template v-else-if="p.error">
                <span role="alert">{{ p.error }}</span>
                <button type="button" :aria-label="`Dismiss ${p.name}`" @click="dismissPending(p)">&times;</button>
              </template>
              <progress v-else :aria-label="`Uploading ${p.name}`" :value="p.loaded" :max="p.total || 1"></progress>
            </li>
          </ul>
        </div>
      </fieldset>
      <p v-if="!online && !disabled" role="status" class="hint">You're offline. Send puts this in the Outbox, and it goes out when you're back online.</p>
      <p v-if="error" role="alert" class="err">{{ error }}</p>
      <div class="actions">
        <button type="submit" :disabled="disabled || busy"><NavIcon name="sent" />{{ busy ? "Sending…" : "Send" }}</button>
        <button v-if="retryable" type="button" :disabled="busy" @click="doSend">Retry</button>
        <button v-if="retryable" type="button" :disabled="busy" @click="discardAndEdit">Discard and edit</button>
      </div>
    </form>
    <dialog ref="leaveDlg" aria-labelledby="leave-h" @cancel.prevent="answerLeave(false)">
      <h2 id="leave-h">Discard this message?</h2>
      <p>Drafts aren't saved. Leaving now will lose what you've written.</p>
      <button type="button" @click="answerLeave(false)">Keep editing</button>
      <button type="button" @click="answerLeave(true)">Discard</button>
    </dialog>
  </section>
</template>

<style scoped>
.compose { padding: 0.75rem var(--space) 0; max-inline-size: 50rem; inline-size: 100%; }
h1 { margin-block: 0.5rem 1rem; }
fieldset { border: 0; padding: 0; margin: 0; display: grid; gap: 0.5rem; min-inline-size: 0; }
.from, .row { display: grid; grid-template-columns: 5rem minmax(0, 1fr); gap: 0.5rem; align-items: center; }
.addr { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem; min-inline-size: 0; }
/* The domain moves under the field as a whole when it doesn't fit beside it, instead of breaking mid-word. */
.addr input { flex: 1 1 4rem; min-inline-size: 0; max-inline-size: 16rem; }
.domain { color: var(--text-muted); overflow-wrap: anywhere; min-inline-size: 0; }
.row input { inline-size: 100%; }
/* Grows with its text where supported (field-sizing), otherwise rows="14". */
textarea { inline-size: 100%; min-block-size: 12rem; field-sizing: content; resize: vertical; }
.files { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.files ul { flex-basis: 100%; list-style: none; padding: 0; margin: 0; display: grid; gap: 0.25rem; }
.files li { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.files progress { flex: 1 1 8rem; }
.cc { margin: 0; display: flex; justify-content: flex-end; }
.cc button { color: var(--accent-2); }
.attach { border: 2px solid var(--border); cursor: pointer; }
.attach:hover { background: var(--surface-2); }
.attach:focus-within { outline: 2px solid var(--focus); outline-offset: 2px; }
fieldset:disabled .attach { opacity: 0.55; cursor: default; }
.warn { border: 1px solid var(--border); padding: 0.5rem; }
.err { color: var(--danger, red); }
.hint { color: var(--text-muted); }
/* Send stays reachable above the keyboard and the home indicator. */
.actions {
  position: sticky;
  inset-block-end: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-block-start: 0.75rem;
  padding-block: 0.5rem max(0.5rem, var(--safe-bottom));
  background: var(--bg);
  border-block-start: 1px solid var(--border);
}
.actions button[type="submit"] { background: var(--accent); border-color: var(--accent); color: var(--on-accent); padding-inline: 1.25rem; display: inline-flex; align-items: center; gap: 0.5rem; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
