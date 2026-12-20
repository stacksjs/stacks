-- qb:generated
-- Durable workflow executions for `@stacksjs/queue` (`DatabaseWorkflowStore`).
CREATE TABLE IF NOT EXISTS workflow_executions (
  id VARCHAR(128) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  status VARCHAR(32) NOT NULL,
  input TEXT,
  output TEXT,
  error TEXT,
  error_name VARCHAR(128),
  wake_at BIGINT,
  waiting_for_signal VARCHAR(255),
  signal_timeout_at BIGINT,
  signals TEXT,
  compensations TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  completed_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_workflow_executions_status_wake_at ON workflow_executions(status, wake_at);
CREATE INDEX IF NOT EXISTS idx_workflow_executions_name_status ON workflow_executions(name, status);
