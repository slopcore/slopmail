CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  fts_rowid INTEGER NOT NULL UNIQUE,      -- explicit rowid of this message's messages_fts row (set in the insert batch)
  r2_key TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  received_at INTEGER NOT NULL,          -- unix ms
  size INTEGER NOT NULL,
  from_addr TEXT NOT NULL, from_name TEXT,
  to_addrs TEXT NOT NULL,                -- JSON array of strings
  cc_addrs TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL,              -- header value without <>; synthetic if absent
  in_reply_to TEXT,
  thread_id TEXT NOT NULL,
  recipient_local TEXT,                  -- NULL for outbound
  read INTEGER NOT NULL DEFAULT 0,
  in_inbox INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0,
  trashed_at INTEGER,
  has_attachments INTEGER NOT NULL DEFAULT 0,
  auth_results TEXT                      -- JSON {spf,dkim,dmarc}: 'pass'|'fail'|'none'|...
);
CREATE UNIQUE INDEX messages_dedupe ON messages(message_id, recipient_local) WHERE direction = 'in';
CREATE INDEX messages_thread ON messages(thread_id, received_at);
CREATE INDEX messages_mid ON messages(message_id);
-- One partial index per mailbox view, matching the view predicate literally (see viewWhere in src/api/threads.ts)
-- and covering the (received_at DESC, id DESC) keyset order, so a page never scans or sorts the mailbox.
CREATE INDEX messages_v_inbox ON messages(received_at, id) WHERE direction = 'in' AND in_inbox = 1 AND archived = 0 AND trashed_at IS NULL;
CREATE INDEX messages_v_archive ON messages(received_at, id) WHERE archived = 1 AND trashed_at IS NULL;
CREATE INDEX messages_v_trash ON messages(received_at, id) WHERE trashed_at IS NOT NULL;
CREATE INDEX messages_purge ON messages(trashed_at) WHERE trashed_at IS NOT NULL;
CREATE INDEX messages_v_sent ON messages(received_at, id) WHERE direction = 'out' AND trashed_at IS NULL;
CREATE INDEX messages_v_address ON messages(recipient_local, received_at, id) WHERE trashed_at IS NULL;

CREATE VIRTUAL TABLE messages_fts USING fts5(
  message_id UNINDEXED, from_text, to_text, subject, body, tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE tags (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, color TEXT);
CREATE TABLE message_tags (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  received_at INTEGER NOT NULL,          -- denormalised messages.received_at, drives the tag view order
  PRIMARY KEY (message_id, tag_id)
);
CREATE INDEX message_tags_view ON message_tags(tag_id, received_at, message_id);

CREATE TABLE addresses (
  local_part TEXT PRIMARY KEY,           -- lowercased
  first_seen INTEGER NOT NULL,
  reviewed INTEGER NOT NULL DEFAULT 0,
  action TEXT NOT NULL DEFAULT 'inbox' CHECK (action IN ('inbox','tag','delete')),
  tag_id TEXT REFERENCES tags(id) ON DELETE SET NULL,
  skip_inbox INTEGER NOT NULL DEFAULT 0,
  dropped_count INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0  -- stored messages for this local part: +1 on ingest, -n on purge
);
CREATE INDEX addresses_seen ON addresses(first_seen DESC, local_part);
CREATE INDEX addresses_unreviewed ON addresses(first_seen DESC, local_part) WHERE reviewed = 0;

CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,                   -- credential id, base64url
  public_key BLOB NOT NULL, counter INTEGER NOT NULL,
  transports TEXT, name TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY, passkey_id TEXT, user_agent TEXT,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE enroll_tokens (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL);

CREATE TABLE uploads (
  id TEXT PRIMARY KEY, filename TEXT NOT NULL, content_type TEXT NOT NULL,
  size INTEGER NOT NULL, created_at INTEGER NOT NULL, message_id TEXT
);
CREATE INDEX uploads_message ON uploads(message_id);
CREATE TABLE push_subscriptions (
  endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE schedule (
  task TEXT PRIMARY KEY,
  interval_ms INTEGER NOT NULL,
  last_run_at INTEGER,
  locked_until INTEGER,
  last_error TEXT
);
INSERT INTO schedule (task, interval_ms) VALUES ('purge', 3600000);
