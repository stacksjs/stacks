-- qb:generated
-- Transactional outbox table for `@stacksjs/database/runtime` (`Outbox`).
CREATE TABLE IF NOT EXISTS outbox_messages (
  id VARCHAR(64) PRIMARY KEY,
  topic VARCHAR(255) NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key VARCHAR(255) UNIQUE,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  available_at VARCHAR(64) NOT NULL,
  published_at VARCHAR(64),
  last_error TEXT,
  created_at VARCHAR(64) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_messages_status_available ON outbox_messages(status, available_at);
CREATE INDEX IF NOT EXISTS idx_outbox_messages_topic_status ON outbox_messages(topic, status);
