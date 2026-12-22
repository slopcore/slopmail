-- Finds other replies to a message that was never received, so they share a thread (see src/ingest/thread.ts).
CREATE INDEX messages_in_reply_to ON messages(in_reply_to) WHERE in_reply_to IS NOT NULL;
