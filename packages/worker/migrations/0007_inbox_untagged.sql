-- The inbox now holds only untagged mail; tagged mail shows under its tags and in the new All Mail view.
-- in_inbox is kept in step with that (see src/api/inbox.ts), so existing tagged mail leaves the inbox here.
UPDATE messages SET in_inbox = 0
WHERE in_inbox = 1 AND EXISTS (SELECT 1 FROM message_tags t WHERE t.message_id = messages.id);

-- All Mail: inbound, not spam, not archived, not trashed (matches viewWhere("all") in src/api/threads.ts literally).
CREATE INDEX messages_v_all ON messages(received_at, id) WHERE direction = 'in' AND spam = 0 AND archived = 0 AND trashed_at IS NULL;
CREATE INDEX messages_unread_all ON messages(thread_id) WHERE read = 0 AND direction = 'in' AND spam = 0 AND archived = 0 AND trashed_at IS NULL;
