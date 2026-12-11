/**
 * The Inbox holds inbound mail with no tags. `messages.in_inbox` is kept in step with that rule, so the inbox view, its
 * partial indexes and its unread counts stay plain column predicates: a message that gains a tag leaves the inbox, and
 * one that loses its last tag comes back unless it is archived (see restoreOrphans in routes/mailbox.ts).
 */

/** True for a `messages` row with no tags. Use inside a statement over `messages` (not aliased). */
export const HAS_NO_TAGS = "NOT EXISTS (SELECT 1 FROM message_tags ut WHERE ut.message_id = messages.id)";

/** UPDATE that takes tagged mail matching `cond` out of the inbox. Run after the message_tags inserts. */
export const leaveInboxIfTagged = (cond: string): string =>
  `UPDATE messages SET in_inbox = 0 WHERE ${cond} AND in_inbox = 1
   AND EXISTS (SELECT 1 FROM message_tags lt WHERE lt.message_id = messages.id)`;
