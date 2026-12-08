-- Spam filter (Clef): per-message verdict, sender stats, allowlist, and the Spam view index.
ALTER TABLE messages ADD COLUMN spam INTEGER NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN spam_score REAL;
ALTER TABLE messages ADD COLUMN spam_check TEXT;
-- When the message was filed as spam (ingest, or marked by hand). The 30-day spam purge counts from here, not from received_at.
ALTER TABLE messages ADD COLUMN spam_at INTEGER;

CREATE TABLE spam_allow (address TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
CREATE TABLE spam_senders (
  address TEXT PRIMARY KEY,
  received INTEGER NOT NULL DEFAULT 0,
  marked_spam INTEGER NOT NULL DEFAULT 0,
  marked_not_spam INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE sent_recipients (address TEXT PRIMARY KEY);

INSERT OR IGNORE INTO meta (key, value) VALUES ('spam_enabled', '1');
INSERT OR IGNORE INTO meta (key, value) VALUES ('spam_threshold', '0.8');

-- The spam view scans this index; the spam purge scans messages_spam_purge.
CREATE INDEX messages_v_spam ON messages(received_at, id) WHERE spam = 1 AND trashed_at IS NULL;
CREATE INDEX messages_spam_purge ON messages(spam_at) WHERE spam = 1 AND trashed_at IS NULL;

-- The address view must exclude spam, the view predicate repeats this WHERE literally (see viewWhere).
DROP INDEX messages_v_address;
CREATE INDEX messages_v_address ON messages(recipient_local, received_at, id) WHERE trashed_at IS NULL AND spam = 0;

INSERT OR IGNORE INTO sent_recipients (address)
  SELECT DISTINCT lower(j.value) FROM messages m, json_each(m.to_addrs) j WHERE m.direction = 'out';
INSERT OR IGNORE INTO sent_recipients (address)
  SELECT DISTINCT lower(j.value) FROM messages m, json_each(m.cc_addrs) j WHERE m.direction = 'out';
