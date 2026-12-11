import { ref } from "vue";
import type { ThreadSummary } from "../api/types";

/** Bumped when the mailbox list may be stale (a thread was archived/trashed from the reader). */
export const mailboxChanged = ref(0);

/** Latest local row patch from the reader (mark-read, tag changes); MailboxView applies it without refetching. */
export const threadPatched = ref<{ seq: number; threadId: string; patch: Partial<ThreadSummary> } | null>(null);
let seq = 0;

export function notifyMailboxChanged(): void {
  mailboxChanged.value++;
}
export function notifyThreadPatched(threadId: string, patch: Partial<ThreadSummary>): void {
  threadPatched.value = { seq: ++seq, threadId, patch };
}

/**
 * Latest tag change made outside the reader (a row dropped on a tag in the sidebar, or its undo). The reader applies
 * it to the messages it has open, so their chips update without a reload.
 */
export const messagesTagged = ref<{ seq: number; ids: string[]; add: string[]; remove: string[] } | null>(null);
export function notifyMessagesTagged(ids: string[], add: string[] = [], remove: string[] = []): void {
  messagesTagged.value = { seq: ++seq, ids, add, remove };
}

/** Bumped when tags change (here, or on another device), so tag lists already on screen reload. */
export const tagsChanged = ref(0);
export function notifyTagsChanged(): void {
  tagsChanged.value++;
}

/**
 * Non-mail state that another device can change. The server keeps a revision per topic and sync.ts bumps the matching
 * signal when one moves, so whatever shows that state reloads without a refresh. Topics the server adds later and this
 * build doesn't know are ignored.
 */
export const liveSignals = {
  tags: tagsChanged,
  /** Address rules (filters) and which addresses are reviewed. */
  addresses: ref(0),
  /** Senders whose images always load. */
  images: ref(0),
  /** Spam settings, allowed senders and what the spam check knows. */
  spam: ref(0),
  /** Passkeys and signed-in sessions. */
  account: ref(0),
};
export type LiveTopic = keyof typeof liveSignals;

export function notifyLive(topic: string): void {
  if (Object.prototype.hasOwnProperty.call(liveSignals, topic)) liveSignals[topic as LiveTopic].value++;
}
