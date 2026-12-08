import { shallowRef } from "vue";

/** Where a dragged message row can be dropped in the sidebar. */
export type DropTarget = "inbox" | "archive" | "trash" | "spam" | `tag:${string}`;

/** Set by the mailbox list while a row is being dragged; read by the sidebar. */
export const rowDrag = shallowRef<{ accepts: (t: DropTarget) => boolean; drop: (t: DropTarget) => void } | null>(null);
