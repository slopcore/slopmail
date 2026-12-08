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

/** Bumped when a tag is created outside the Tags page, so tag lists already on screen reload. */
export const tagsChanged = ref(0);
export function notifyTagsChanged(): void {
  tagsChanged.value++;
}
