<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { allowSenders, markSpam, message as fetchMessage, notSpam, patchMessages, tagMessages, tags as fetchTags, thread as fetchThread, undoNotSpam } from "../api/endpoints";
import type { MessageMeta, MessageSet, Tag } from "../api/types";
import MessageCard from "../components/MessageCard.vue";
import NavIcon from "../components/NavIcon.vue";
import TagDialog from "../components/TagDialog.vue";
import { messagesTagged, notifyMailboxChanged, notifyThreadPatched, tagsChanged } from "../mail/events";
import { loadMessage, type LoadedMessage } from "../mail/rawCache";
import { allowUndo, showToast, undoFor, type Toast } from "../mail/toast";
import { threading } from "../session";
import { closeNotificationsFor } from "../push/badge";

const route = useRoute();
const router = useRouter();

const id = computed(() => String(route.params.id));
const singleMessage = computed(() => route.path.includes("/message/"));
// Nested under a mailbox (/view/:view/thread/:id) the list stays visible; /thread/:id is a deep link.
const viewParam = computed(() => (route.params.view ? String(route.params.view) : null));
const listPath = computed(() => `/view/${encodeURIComponent(viewParam.value ?? "inbox")}`);

const inSpam = computed(() => viewParam.value === "spam");
// Sent mail and trash have nothing to mark; spam threads get Not spam / Always allow instead.
const canMarkSpam = computed(() => !["spam", "sent", "trash"].includes(viewParam.value ?? "inbox"));

const messages = ref<MessageMeta[]>([]);
const status = ref<"loading" | "ready" | "error">("loading");
const actionError = ref(false);
const expanded = reactive(new Set<string>());
const loaded = reactive(new Map<string, LoadedMessage>());
const failed = reactive(new Set<string>());
const tagList = ref<Tag[]>([]);
const heading = ref<HTMLElement | null>(null);
let gen = 0;

const subject = computed(() => messages.value.find((m) => m.subject)?.subject || "(no subject)");
const ids = computed(() => messages.value.map((m) => m.id));
const inboundIds = computed(() => messages.value.filter((m) => m.direction === "in").map((m) => m.id));
// Whose mail "Always tag" covers: the newest message we received (not spam), as the email being tagged.
const tagSender = computed(() => [...messages.value].reverse().find((m) => m.direction === "in" && !m.spam)?.fromAddr.toLowerCase() ?? null);
const senders = computed(() => [...new Set(messages.value.filter((m) => m.direction === "in").map((m) => m.fromAddr.toLowerCase()))]);
const unchecked = computed(() => messages.value.some((m) => m.spamCheck === "failed"));
const last = computed(() => messages.value[messages.value.length - 1]);
// The toolbar's "Mark as spam" takes the newest mail we received, as the list does: older messages may be wanted.
const spamTarget = computed(() => (canMarkSpam.value ? [...messages.value].reverse().find((m) => m.direction === "in" && !m.spam) : undefined));
const threadTagIds = computed(() => new Set(messages.value.flatMap((m) => m.tagIds)));
const threadTags = computed(() => tagList.value.filter((t) => threadTagIds.value.has(t.id)));
const compose = (mode: string) =>
  `/compose?mode=${mode}&id=${encodeURIComponent(last.value?.id ?? "")}&thread=${encodeURIComponent(last.value?.threadId ?? id.value)}`;

async function ensure(m: MessageMeta) {
  if (loaded.has(m.id)) return;
  const mine = gen;
  failed.delete(m.id);
  try {
    const l = await loadMessage(m);
    if (mine === gen) loaded.set(m.id, l); // a load that outlived its thread is dropped
  } catch {
    if (mine === gen) failed.add(m.id);
  }
}

function toggle(m: MessageMeta) {
  if (expanded.has(m.id)) expanded.delete(m.id);
  else {
    expanded.add(m.id);
    void ensure(m);
  }
}

async function chunked<T>(fn: (batch: string[]) => Promise<T>, all = ids.value) {
  for (let i = 0; i < all.length; i += 500) await fn(all.slice(i, i + 500));
}

async function open() {
  const mine = ++gen;
  status.value = "loading";
  expanded.clear();
  // In split view this component is reused across threads: don't accumulate every thread's messages.
  loaded.clear();
  failed.clear();
  try {
    const r = singleMessage.value
      ? await fetchMessage(id.value)
      : await fetchThread(id.value, inSpam.value ? { spam: true } : { trash: viewParam.value === "trash" });
    if (mine !== gen) return;
    messages.value = r.messages;
    status.value = "ready";
  } catch {
    if (mine === gen) status.value = "error";
    return;
  }
  const lastMsg = last.value;
  if (lastMsg) {
    expanded.add(lastMsg.id);
    void ensure(lastMsg);
  }
  void nextTick(() => heading.value?.focus());
  void closeNotificationsFor(id.value); // seen: drop its notification (and Android's launcher dot)
  const unread = messages.value.filter((m) => m.direction === "in" && !m.read).map((m) => m.id);
  if (unread.length) {
    const tid = id.value;
    patchMessages(unread, { read: true })
      .then(() => notifyThreadPatched(tid, { unread: 0 }))
      .catch(() => {});
  }
}
watch([id, singleMessage], open, { immediate: true });
defineExpose({ loadedCount: () => loaded.size });

const tagging = ref(false);
const loadTags = () => fetchTags().then((r) => (tagList.value = r.tags)).catch(() => {});
onMounted(loadTags);
watch(tagsChanged, loadTags);
watch(id, () => (tagging.value = false));
// A row dropped on a tag in the list (or that drop undone) changes the open messages' tags: show it now.
watch(messagesTagged, (e) => {
  if (!e) return;
  const hit = new Set(e.ids);
  if (!messages.value.some((m) => hit.has(m.id))) return;
  messages.value = messages.value.map((m) =>
    hit.has(m.id) ? { ...m, tagIds: [...new Set([...m.tagIds, ...e.add])].filter((t) => !e.remove.includes(t)) } : m,
  );
});

async function act(set: MessageSet, leave: boolean) {
  actionError.value = false;
  // Archive and trash are the only callers. Undo only what this changes.
  const changed = messages.value.filter((m) => !set.archived || !m.archived).map((m) => m.id);
  const reverse: MessageSet = set.archived ? { archived: false } : { trashed: false };
  try {
    await chunked((b) => patchMessages(b, set));
    showToast(set.archived ? "Archived" : "Moved to trash", undoFor(changed, (b) => patchMessages(b, reverse)));
    if (leave) {
      notifyMailboxChanged();
      await router.push(listPath.value);
    }
  } catch {
    actionError.value = true;
  }
}

async function spamAct(fn: (batch: string[]) => Promise<unknown>, message: string, undo: (changed: string[]) => Toast["undo"]) {
  actionError.value = false;
  const changed = inboundIds.value;
  try {
    await chunked(fn, changed);
    showToast(message, undo(changed));
    notifyMailboxChanged();
    await router.push(listPath.value);
  } catch {
    actionError.value = true;
  }
}

const actNotSpam = () => spamAct(notSpam, "Marked as not spam", (changed) => undoFor(changed, (b) => undoNotSpam(b)));

// "Mark as spam" acts on one message, never the whole conversation (the rest may be mail you want).
async function markOne(m: MessageMeta) {
  actionError.value = false;
  try {
    await markSpam([m.id]);
  } catch {
    actionError.value = true;
    return;
  }
  const from = id.value;
  showToast("Moved to spam", async () => {
    await notSpam([m.id]);
    if (id.value === from) void open(); // put it back in the conversation on screen
  });
  messages.value = messages.value.filter((x) => x.id !== m.id);
  expanded.delete(m.id);
  loaded.delete(m.id);
  failed.delete(m.id);
  notifyMailboxChanged();
  if (!messages.value.length) await router.push(listPath.value);
}

// "Always allow" asks first whether the sender's other spam should come back too.
const confirming = ref(false);
const dialog = ref<HTMLDialogElement | null>(null);
function askAllow() {
  confirming.value = true;
  void nextTick(() => {
    const d = dialog.value;
    if (d && !d.open && typeof d.showModal === "function") d.showModal();
  });
}
function answerAllow(rescueOthers: boolean | null) {
  dialog.value?.close?.();
  confirming.value = false;
  if (rescueOthers === null) return;
  const allow = allowUndo(undoNotSpam);
  void spamAct(async (b) => allow.record(await allowSenders(b, rescueOthers)), "Sender allowed", allow.undo);
}

/** The × on a chip under the subject: unlike the tags dialog, it gets a toast. */
async function removeChip(tagId: string) {
  const from = id.value;
  const had = messages.value.filter((m) => m.tagIds.includes(tagId)).map((m) => m.id);
  await tag(undefined, tagId);
  if (actionError.value) return;
  const undo = undoFor(had, (b) => tagMessages(b, [tagId]));
  showToast("Tag removed", undo && (async () => {
    await undo();
    if (id.value === from) void open();
  }));
}

async function tag(add?: string, remove?: string) {
  actionError.value = false;
  try {
    await chunked((b) => tagMessages(b, add ? [add] : undefined, remove ? [remove] : undefined));
    // Update locally: reloading would collapse messages, steal focus and resend mark-read.
    messages.value = messages.value.map((m) => ({
      ...m,
      tagIds: add ? [...new Set([...m.tagIds, add])] : m.tagIds.filter((t) => t !== remove),
    }));
    notifyThreadPatched(id.value, { tagIds: [...new Set(messages.value.flatMap((m) => m.tagIds))] });
  } catch {
    actionError.value = true;
  }
}
</script>

<template>
  <section class="thread" aria-label="Conversation">
    <router-link v-if="!viewParam" class="back btn-link icon-btn" to="/view/inbox" aria-label="Back to inbox" title="Back to inbox"><NavIcon name="back" /></router-link>
    <router-link v-else class="back btn-link icon-btn narrow-only" :to="listPath" aria-label="Back to list" title="Back to list"><NavIcon name="back" /></router-link>
    <!-- Outside the part that scrolls, not sticky inside it: iPhones sometimes let sticky buttons scroll away. -->
    <div v-if="status === 'ready'" class="toolbar" role="toolbar" aria-label="Conversation actions">
      <router-link class="btn-link icon-btn primary" data-action="reply" :to="compose('reply')" aria-label="Reply" title="Reply"><NavIcon name="reply" /></router-link>
      <router-link class="btn-link icon-btn" data-action="reply-all" :to="compose('replyAll')" aria-label="Reply all" title="Reply all"><NavIcon name="reply-all" /></router-link>
      <router-link class="btn-link icon-btn" data-action="forward" :to="compose('forward')" aria-label="Forward" title="Forward"><NavIcon name="forward" /></router-link>
      <!-- Same order everywhere: an unavailable action leaves a gap, spam-only ones come last. -->
      <button v-if="!inSpam" type="button" class="quiet icon-btn" data-action="archive" aria-label="Archive" title="Archive" @click="act({ archived: true }, true)"><NavIcon name="archive" /></button>
      <span v-else class="icon-btn slot" aria-hidden="true"></span>
      <button type="button" class="quiet icon-btn" data-action="trash" aria-label="Trash" title="Trash" @click="act({ trashed: true }, true)"><NavIcon name="trash" /></button>
      <button type="button" class="quiet icon-btn" data-action="tags" aria-label="Tags" title="Tags" aria-haspopup="dialog" @click="tagging = true"><NavIcon name="tags" /></button>
      <button v-if="spamTarget" type="button" class="quiet icon-btn" data-action="mark-spam" aria-label="Mark as spam" title="Mark as spam" @click="markOne(spamTarget)"><NavIcon name="spam" /></button>
      <button v-if="inSpam" type="button" class="quiet icon-btn" data-action="not-spam" aria-label="Not spam" title="Not spam" @click="actNotSpam"><NavIcon name="not-spam" /></button>
      <button v-if="inSpam" type="button" class="quiet icon-btn" data-action="allow" aria-label="Always allow" title="Always allow" @click="askAllow"><NavIcon name="allow" /></button>
    </div>
    <div class="scroll">
      <p v-if="status === 'error'" role="alert" class="msg">
        Couldn't load this conversation. <button type="button" @click="open">Retry</button>
      </p>
      <p v-else-if="status === 'loading'" role="status" class="msg">Loading…</p>
      <template v-else>
        <h1 ref="heading" tabindex="-1">{{ subject }}</h1>
        <ul v-if="threadTags.length" class="chips" aria-label="Tags">
          <li v-for="t in threadTags" :key="t.id" class="chip">
            {{ t.name }}
            <button type="button" :aria-label="`Remove tag ${t.name}`" @click="removeChip(t.id)">&times;</button>
          </li>
        </ul>
        <p v-if="unchecked" class="msg" data-note="unchecked">Not checked for spam</p>
        <dialog v-if="confirming" ref="dialog" class="confirm" aria-labelledby="allow-q" @cancel.prevent="answerAllow(null)">
          <p id="allow-q">Also move other mail from {{ senders.join(", ") }} out of Spam?</p>
          <div class="actions">
            <button type="button" data-action="allow-yes" @click="answerAllow(true)">Yes, move it</button>
            <button type="button" data-action="allow-no" @click="answerAllow(false)">No, just this</button>
            <button type="button" data-action="allow-cancel" @click="answerAllow(null)">Cancel</button>
          </div>
        </dialog>
        <TagDialog v-if="tagging" :tags="tagList" :selected="threadTagIds" :sender="tagSender" :failed="actionError" @add="(t) => tag(t)" @remove="(t) => tag(undefined, t)" @close="tagging = false" />
        <p v-if="actionError" role="alert" class="msg">That didn't work. Try again.</p>
        <MessageCard
          v-for="m in messages"
          :key="m.id"
          :meta="m"
          :expanded="expanded.has(m.id)"
          :loaded="loaded.get(m.id) ?? null"
          :error="failed.has(m.id)"
          :collapsible="threading && !singleMessage"
          @toggle="toggle(m)"
          @retry="ensure(m)"
        />
      </template>
    </div>
  </section>
</template>

<style scoped>
/* Fills its pane. Only .scroll scrolls. */
.thread { display: flex; flex-direction: column; flex: 1 1 0; min-block-size: 0; inline-size: 100%; container: thread / inline-size; }
.scroll { flex: 1 1 0; min-block-size: 0; overflow-y: auto; overscroll-behavior: none; padding-block-end: 0.75rem; }
/* Everything is inset except the messages, which run the full width of the pane. */
.scroll > :not(.card, dialog) { margin-inline: var(--space); }
.back { flex: none; align-self: start; justify-content: start; margin: 0.75rem var(--space) 0; }
h1 { font-size: clamp(0.9rem, 0.8rem + 0.4vw, 1.15rem); line-height: 1.6; margin: 0.5rem 0 0.75rem; overflow-wrap: anywhere; }
/* The heading is focused in code when a thread opens (so screen readers announce it), never by Tab.
   Browsers still treat that as :focus-visible after a key press, so don't draw a ring on it at all. */
h1:focus, h1:focus-visible { outline: none; }
.toolbar { flex: none; display: flex; flex-wrap: wrap; gap: 0.25rem; align-items: center; padding: 0.25rem var(--space); }
.chips { display: flex; flex-wrap: wrap; gap: 0.5rem; list-style: none; margin: -0.25rem 0 0.75rem; padding: 0; }
.chip { display: inline-flex; align-items: center; gap: 0.25rem; border: 1px solid currentColor; color: var(--accent-2); padding: 0 0.25rem 0 0.5rem; }
/* Small remove button, full-size hit area. */
.chip button { position: relative; min-block-size: 1.5rem; min-inline-size: 1.5rem; padding: 0; background: none; border: 0; box-shadow: none; color: inherit; }
.chip button::after { content: ""; position: absolute; inset: calc((1.5rem - var(--target-size)) / 2); }
.confirm { max-inline-size: 28rem; }
.confirm .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.msg { color: var(--text-muted); }
@media (min-width: 900px) { .back.narrow-only { display: none; } }
/* Phone: back floats bottom left, within thumb reach, and the page ends clear of it. */
@media not (min-width: 900px) {
  .scroll { padding-block-end: calc(var(--target-size) + 1.5rem + var(--safe-bottom)); }
  .thread > .back { position: fixed; z-index: 1; inset: auto auto calc(0.75rem + var(--safe-bottom)) max(0.75rem, var(--safe-left)); margin: 0; justify-content: center; border-color: var(--edge); background: var(--surface); box-shadow: 4px 4px 0 var(--shadow); }
}
</style>
