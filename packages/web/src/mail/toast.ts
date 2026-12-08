import { shallowRef } from "vue";
import { notifyMailboxChanged } from "./events";

export interface Toast {
  message: string;
  undo?: () => Promise<unknown>;
}

/** The one toast on screen (shown by ToastHost). A newer action replaces it, and its undo with it. */
export const toast = shallowRef<Toast | null>(null);

/** Every action's toast can be undone. If there is nothing to undo, the action changed nothing: show none. */
export function showToast(message: string, undo: Toast["undo"]): void {
  if (undo) toast.value = { message, undo };
}

/** Undo for a bulk action: `fn` over the ids the action changed, 500 at a time. Nothing changed, no undo. */
export function undoFor(ids: string[], fn: (batch: string[]) => Promise<unknown>): Toast["undo"] {
  if (!ids.length) return undefined;
  return async () => {
    for (let i = 0; i < ids.length; i += 500) await fn(ids.slice(i, i + 500));
  };
}

/** Collects what "Always allow" changed across its calls, for one undo of all of it. */
export function allowUndo(undo: (ids: string[], disallow: string[]) => Promise<unknown>) {
  const moved: string[] = [];
  const added: string[] = [];
  return {
    record(r: { moved: string[]; added: string[] }) {
      moved.push(...r.moved);
      added.push(...r.added);
    },
    undo(): Toast["undo"] {
      if (!moved.length && !added.length) return undefined;
      return async () => {
        // Runs once even with no messages, so the allow entries still go.
        for (let i = 0; i === 0 || i < Math.max(moved.length, added.length); i += 500) {
          await undo(moved.slice(i, i + 500), added.slice(i, i + 500));
        }
      };
    },
  };
}

export async function runUndo(t: Toast): Promise<void> {
  toast.value = null;
  try {
    await t.undo?.();
  } catch {
    toast.value = { message: "Couldn't undo. Try again from the folder." };
  }
  // Even after a failure some batches may have gone through.
  notifyMailboxChanged();
}
