-- Grambox v1: @yielded/auth stateful sessions + Passkeys + OAuth 2.1 MCP server,
-- Telegram supergroup/topic archive, R2 media mirror index, FTS5 search, and idempotent notify hub.

-- 1. @yielded/auth subjects & managed tables
CREATE TABLE IF NOT EXISTS auth_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  security_revision TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_codes_lookup ON auth_codes(email, code_hash, expires_at);

CREATE TABLE IF NOT EXISTS auth_attempts (
  bucket TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS grambox_auth_identifiers (
  namespace TEXT NOT NULL,
  value TEXT NOT NULL,
  module_id TEXT,
  credential_id TEXT,
  subject_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  verified_at INTEGER,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS grambox_auth_identifiers_key_0 ON grambox_auth_identifiers(namespace, value);
CREATE INDEX IF NOT EXISTS grambox_auth_identifiers_index_0 ON grambox_auth_identifiers(subject_id, namespace, value);

CREATE TABLE IF NOT EXISTS grambox_auth_credentials (
  credential_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS grambox_auth_credentials_key_0 ON grambox_auth_credentials(credential_id);
CREATE INDEX IF NOT EXISTS grambox_auth_credentials_index_0 ON grambox_auth_credentials(subject_id, active, credential_id);

CREATE TABLE IF NOT EXISTS grambox_auth_sessions (
  session_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  security_revision TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  absolute_expires_at INTEGER NOT NULL,
  record TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS grambox_auth_sessions_key_0 ON grambox_auth_sessions(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS grambox_auth_sessions_key_1 ON grambox_auth_sessions(digest);
CREATE INDEX IF NOT EXISTS grambox_auth_sessions_index_0 ON grambox_auth_sessions(subject_id, security_revision, session_id);

CREATE TABLE IF NOT EXISTS grambox_auth_pending (
  module_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  digest TEXT NOT NULL,
  version TEXT NOT NULL,
  flow_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  binding_digest TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempt_limit INTEGER NOT NULL,
  failed_attempts INTEGER NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS grambox_auth_pending_key_0 ON grambox_auth_pending(digest);
CREATE INDEX IF NOT EXISTS grambox_auth_pending_index_0 ON grambox_auth_pending(module_id, expires_at, digest);

CREATE TABLE IF NOT EXISTS grambox_auth_passkeyCredentials (
  credential_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  protocol_credential_id TEXT NOT NULL,
  credential_key TEXT NOT NULL,
  user_handle TEXT NOT NULL,
  public_key TEXT NOT NULL,
  algorithm INTEGER NOT NULL,
  profile TEXT NOT NULL,
  credential_revision TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  primary_sign_in INTEGER NOT NULL DEFAULT 1,
  enrollment_user_verified INTEGER NOT NULL DEFAULT 1,
  backup_eligible INTEGER NOT NULL DEFAULT 0,
  backup_state INTEGER NOT NULL DEFAULT 0,
  counter INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS grambox_auth_passkeyCredentials_key_0 ON grambox_auth_passkeyCredentials(credential_id);
CREATE UNIQUE INDEX IF NOT EXISTS grambox_auth_passkeyCredentials_key_1 ON grambox_auth_passkeyCredentials(credential_key);

CREATE TABLE IF NOT EXISTS grambox_auth_passkeyFlows (
  module_id TEXT NOT NULL,
  flow_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  request_binding_verifier TEXT NOT NULL,
  request_binding_expires_at INTEGER NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS grambox_auth_passkeyFlows_key_0 ON grambox_auth_passkeyFlows(module_id, flow_id);

-- 2. @yielded/auth OAuth 2.1 Authorization Server tables (per-scope + per-topic grants)
CREATE TABLE IF NOT EXISTS oauth_grants (
  namespace TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  record TEXT NOT NULL,
  subject_id TEXT,
  client_id TEXT NOT NULL DEFAULT '',
  client_name TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (namespace, id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_version ON oauth_grants(version);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_subject ON oauth_grants(subject_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL,
  application_type TEXT NOT NULL DEFAULT 'native',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_assertions (
  namespace TEXT NOT NULL,
  receipt TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (namespace, receipt)
);

CREATE TABLE IF NOT EXISTS oauth_grant_policies (
  grant_id TEXT PRIMARY KEY,
  scopes_json TEXT NOT NULL,
  allowed_topics_json TEXT NOT NULL,
  client_name TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- 3. Telegram chats, forum topics, and members
CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  is_forum INTEGER NOT NULL DEFAULT 1,
  is_primary INTEGER NOT NULL DEFAULT 0,
  allowed_user_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS topics (
  chat_id TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  icon_color INTEGER,
  closed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, thread_id),
  UNIQUE (chat_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_topics_slug ON topics(slug);

CREATE TABLE IF NOT EXISTS members (
  telegram_user_id TEXT PRIMARY KEY,
  username TEXT NOT NULL DEFAULT '',
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  is_bot INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- 4. Archived Telegram messages (inbound + outbound) & FTS5 search
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL DEFAULT 0,
  topic_slug TEXT NOT NULL DEFAULT 'general',
  reply_to_message_id INTEGER,
  sender_user_id TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  kind TEXT NOT NULL DEFAULT 'text',
  text TEXT NOT NULL DEFAULT '',
  caption TEXT NOT NULL DEFAULT '',
  entities_json TEXT NOT NULL DEFAULT '[]',
  meta_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'addressed')),
  status_note TEXT NOT NULL DEFAULT '',
  edited_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (chat_id, telegram_message_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_topic_time ON messages(chat_id, topic_slug, created_at DESC, telegram_message_id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_status_time ON messages(status, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  topic_slug,
  sender_name,
  text,
  caption,
  meta_json,
  status_note,
  content='messages',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, topic_slug, sender_name, text, caption, meta_json, status_note)
  VALUES (new.rowid, new.topic_slug, new.sender_name, new.text, new.caption, new.meta_json, new.status_note);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, topic_slug, sender_name, text, caption, meta_json, status_note)
  VALUES ('delete', old.rowid, old.topic_slug, old.sender_name, old.text, old.caption, old.meta_json, old.status_note);
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, topic_slug, sender_name, text, caption, meta_json, status_note)
  VALUES ('delete', old.rowid, old.topic_slug, old.sender_name, old.text, old.caption, old.meta_json, old.status_note);
  INSERT INTO messages_fts(rowid, topic_slug, sender_name, text, caption, meta_json, status_note)
  VALUES (new.rowid, new.topic_slug, new.sender_name, new.text, new.caption, new.meta_json, new.status_note);
END;

-- 5. R2-mirrored attachments (deduped by file_unique_id)
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  file_unique_id TEXT NOT NULL,
  telegram_file_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('voice', 'audio', 'photo', 'video', 'video_note', 'document', 'sticker')),
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  file_name TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  duration_sec INTEGER,
  width INTEGER,
  height INTEGER,
  blob_sha256 TEXT,
  mirror_status TEXT NOT NULL DEFAULT 'pending' CHECK (mirror_status IN ('pending', 'ready', 'too_large', 'failed')),
  mirror_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
CREATE INDEX IF NOT EXISTS idx_attachments_unique ON attachments(file_unique_id, mirror_status);
CREATE INDEX IF NOT EXISTS idx_attachments_pending ON attachments(mirror_status, updated_at);

-- 6. Scoped Bearer tokens for POST /api/notify & idempotent send ledger
CREATE TABLE IF NOT EXISTS notify_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  allowed_topics_json TEXT NOT NULL DEFAULT '["*"]',
  created_by TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS send_ledger (
  operation_id TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('notify', 'mcp', 'ui')),
  status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
  chat_id TEXT NOT NULL,
  thread_id INTEGER NOT NULL DEFAULT 0,
  telegram_message_id INTEGER,
  message_id TEXT,
  error_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_send_ledger_time ON send_ledger(created_at DESC);
