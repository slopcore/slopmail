-- Live counts, mailbox revision counter, and threading preference.
INSERT OR IGNORE INTO meta (key, value) VALUES ('mailbox_rev', '1');
INSERT OR IGNORE INTO meta (key, value) VALUES ('threading', '1');

-- Partial indexes for bounded folder and tag unread counts (matching viewWhere predicates + read = 0).
CREATE INDEX messages_unread_inbox_t ON messages(thread_id) WHERE read = 0 AND direction = 'in' AND in_inbox = 1 AND archived = 0 AND trashed_at IS NULL;
CREATE INDEX messages_unread_sent ON messages(thread_id) WHERE read = 0 AND direction = 'out' AND trashed_at IS NULL;
CREATE INDEX messages_unread_archive ON messages(thread_id) WHERE read = 0 AND archived = 1 AND trashed_at IS NULL;
CREATE INDEX messages_unread_trash ON messages(thread_id) WHERE read = 0 AND trashed_at IS NOT NULL;
CREATE INDEX messages_unread_spam ON messages(thread_id) WHERE read = 0 AND spam = 1 AND trashed_at IS NULL;
CREATE INDEX messages_unread_active ON messages(id, thread_id) WHERE read = 0 AND trashed_at IS NULL AND spam = 0;
