-- App icon badge: count unread inbox mail by reading only unread rows (see unreadCount in src/api/badge.ts).
CREATE INDEX messages_unread_inbox ON messages(received_at) WHERE read = 0 AND direction = 'in' AND in_inbox = 1 AND archived = 0 AND trashed_at IS NULL;
