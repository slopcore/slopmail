-- Tags applied to new mail by sender address ("always tag mail from this sender"), lowercased.
CREATE TABLE sender_tags (
  address TEXT NOT NULL,
  tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (address, tag_id)
);
