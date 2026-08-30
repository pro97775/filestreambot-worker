-- FileStreamBot D1 schema
-- Apply with:
--   npx wrangler d1 execute filestreambot --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY,
  join_date  INTEGER NOT NULL,
  links      INTEGER NOT NULL DEFAULT 0,
  banned     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS files (
  -- Public short id used in /dl/<id> and /watch/<id>
  id             TEXT    PRIMARY KEY,
  -- Telegram file_id, valid only for the bot that received it
  file_id        TEXT    NOT NULL,
  -- Stable across re-uploads; used for per-user de-duplication
  file_unique_id TEXT    NOT NULL,
  file_name      TEXT    NOT NULL,
  file_size      INTEGER NOT NULL,
  mime_type      TEXT    NOT NULL,
  user_id        INTEGER NOT NULL,
  chat_id        INTEGER NOT NULL,
  message_id     INTEGER NOT NULL,
  created_at     INTEGER NOT NULL
);

-- One public link per (user, file) pair instead of a new id on every re-send.
CREATE UNIQUE INDEX IF NOT EXISTS idx_files_user_unique
  ON files (user_id, file_unique_id);

CREATE INDEX IF NOT EXISTS idx_files_created_at ON files (created_at);
