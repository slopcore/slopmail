/** Senders whose remote images always load. Shared, so every open message and Settings stay in step. */
import { ref, watch } from "vue";
import { allowImages, imageAllowList, removeImageAllowed } from "../api/endpoints";
import { liveSignals } from "./events";

export const imageAllowed = ref<string[]>([]);

let pending: Promise<void> | null = null;
let everLoaded = false;
// Bumped by every change, so a list requested before it can't undo it.
let edits = 0;

/** Refetches (another device may have changed the list). Rejects if it can't. */
export function loadImageAllowed(): Promise<void> {
  const before = edits;
  everLoaded = true;
  pending ??= (async () => {
    const { addresses } = await imageAllowList();
    if (before === edits) imageAllowed.value = addresses.map((a) => a.address);
  })().finally(() => (pending = null));
  return pending;
}

export async function alwaysLoadImages(address: string): Promise<void> {
  await allowImages(address);
  edits++;
  if (!imageAllowed.value.includes(address)) imageAllowed.value = [address, ...imageAllowed.value];
}

export async function stopLoadingImages(address: string): Promise<void> {
  await removeImageAllowed(address);
  edits++;
  imageAllowed.value = imageAllowed.value.filter((a) => a !== address);
}

// Another device changed the list: reload it if this one has it (it is only fetched once something needs it).
watch(liveSignals.images, () => {
  if (everLoaded) loadImageAllowed().catch(() => {});
});
