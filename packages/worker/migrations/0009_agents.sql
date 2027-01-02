-- Agents (Claude and other MCP clients) the owner let into the mailbox. See src/agents/.
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,                    -- as the client calls itself
  client_id TEXT NOT NULL,
  host TEXT NOT NULL,                    -- where approval sent the owner back to, e.g. claude.ai
  scopes TEXT NOT NULL,                  -- space-separated
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
-- One-time authorization codes, swapped for tokens within minutes.
CREATE TABLE agent_codes (
  code_hash TEXT PRIMARY KEY,
  name TEXT NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL, scopes TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE agent_tokens (
  token_hash TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('access','refresh')),
  expires_at INTEGER NOT NULL,
  used_at INTEGER                        -- refresh tokens only: when it was swapped for a new pair
);
CREATE INDEX agent_tokens_agent ON agent_tokens(agent_id);
CREATE INDEX agent_tokens_expiry ON agent_tokens(expires_at);
