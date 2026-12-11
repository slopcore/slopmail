/** "Always tag mail from this sender" rules. Shared, so the tag dialog, the list and Settings stay in step. */
import { ref, watch } from "vue";
import { addSenderTag, removeSenderTag, senderTagList } from "../api/endpoints";
import type { SenderTag } from "../api/types";
import { liveSignals, tagsChanged } from "./events";

export const senderTags = ref<SenderTag[]>([]);

let pending: Promise<void> | null = null;
let everLoaded = false;
// Bumped by every change, so a list requested before it can't undo it.
let edits = 0;

/** Refetches (another device may have changed the list). Rejects if it can't. */
export function loadSenderTags(): Promise<void> {
  const before = edits;
  everLoaded = true;
  pending ??= (async () => {
    const { rules } = await senderTagList();
    if (before === edits) senderTags.value = rules;
  })().finally(() => (pending = null));
  return pending;
}

export function hasSenderTag(address: string, tagId: string): boolean {
  const a = address.toLowerCase();
  return senderTags.value.some((r) => r.address === a && r.tagId === tagId);
}

export async function alwaysTagSender(address: string, tagId: string): Promise<void> {
  const a = address.toLowerCase();
  await addSenderTag(a, tagId);
  edits++;
  if (!hasSenderTag(a, tagId)) senderTags.value = [{ address: a, tagId, createdAt: Date.now() }, ...senderTags.value];
}

export async function stopTaggingSender(address: string, tagId: string): Promise<void> {
  await removeSenderTag(address, tagId);
  edits++;
  senderTags.value = senderTags.value.filter((r) => !(r.address === address && r.tagId === tagId));
}

// Another device changed the rules, or a tag was deleted (its rules go with it): reload if this one has the list.
watch([liveSignals.addresses, tagsChanged], () => {
  if (everLoaded) loadSenderTags().catch(() => {});
});
