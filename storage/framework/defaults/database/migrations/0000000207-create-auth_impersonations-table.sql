-- qb:generated
-- Support-view impersonation sessions and privileged access audit log for `@stacksjs/auth`.
CREATE TABLE IF NOT EXISTS auth_impersonations (
  id VARCHAR(36) PRIMARY KEY,
  credential_hash VARCHAR(64) NOT NULL UNIQUE,
  actor_id BIGINT NOT NULL,
  actor_session_id VARCHAR(255) NOT NULL,
  subject_id BIGINT NOT NULL,
  reason VARCHAR(500) NOT NULL,
  expires_at BIGINT NOT NULL,
  ended_at BIGINT
);

CREATE TABLE IF NOT EXISTS auth_privileged_audits (
  id VARCHAR(36) PRIMARY KEY,
  session_id VARCHAR(36),
  actor_id BIGINT NOT NULL,
  subject_id BIGINT,
  event VARCHAR(64) NOT NULL,
  occurred_at BIGINT NOT NULL,
  details TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_impersonations_actor_id ON auth_impersonations(actor_id);
CREATE INDEX IF NOT EXISTS idx_auth_impersonations_expires_at ON auth_impersonations(expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_privileged_audits_session_id ON auth_privileged_audits(session_id);
