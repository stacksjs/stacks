-- qb:generated
-- Split-token remember-me persistence for `@stacksjs/auth` (`DatabaseRememberTokenStore`).
CREATE TABLE IF NOT EXISTS remember_tokens (
  selector VARCHAR(64) PRIMARY KEY,
  user_id INTEGER NOT NULL,
  validator_hash VARCHAR(128) NOT NULL,
  expires_at TIMESTAMP NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_remember_tokens_user_id ON remember_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_remember_tokens_expires_at ON remember_tokens(expires_at);
