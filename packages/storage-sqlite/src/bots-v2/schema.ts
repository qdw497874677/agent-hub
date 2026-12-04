/** Bot v2 表（ADR 0040 §2）。全部新表，不改旧 bots 行；旧路径照旧可用。 */
export const BOTS_V2_SCHEMA = `
CREATE TABLE IF NOT EXISTS bot_profiles_v2 (
  bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  doc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(team_id, handle)
);
CREATE TABLE IF NOT EXISTS bot_askers (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('user','channel')),
  subject TEXT NOT NULL,
  label TEXT NOT NULL,
  added_by TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY(bot_id, kind, subject)
);
CREATE TABLE IF NOT EXISTS bot_asker_requests (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  label TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolution TEXT CHECK(resolution IN ('approved','declined'))
);
CREATE UNIQUE INDEX IF NOT EXISTS bot_asker_requests_open ON bot_asker_requests(bot_id, user_id) WHERE resolved_at IS NULL;
CREATE TABLE IF NOT EXISTS bot_docs (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  body TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(bot_id, path)
);
CREATE TABLE IF NOT EXISTS bot_doc_history (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  body TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(bot_id, path, version)
);
CREATE TABLE IF NOT EXISTS bot_chats (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('home','chat','thread','automation','group')),
  session_id TEXT NOT NULL UNIQUE,
  asker_user_id TEXT,
  origin TEXT,
  title TEXT,
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_chats_bot ON bot_chats(bot_id, updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS bot_chats_home ON bot_chats(bot_id, asker_user_id) WHERE kind='home' AND archived_at IS NULL;
CREATE TABLE IF NOT EXISTS bot_chat_rules (
  chat_id TEXT PRIMARY KEY,
  rules_key TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_chat_receipt (
  session_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  turn INTEGER NOT NULL,
  delivery_id TEXT NOT NULL UNIQUE,
  author_user_id TEXT NOT NULL,
  PRIMARY KEY(session_id, request_id)
);
`;
