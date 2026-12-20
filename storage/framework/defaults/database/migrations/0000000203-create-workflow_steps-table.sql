-- qb:generated
-- Durable workflow step memoization for `@stacksjs/queue` (`DatabaseWorkflowStore`).
CREATE TABLE IF NOT EXISTS workflow_steps (
  workflow_id VARCHAR(128) NOT NULL,
  step_name VARCHAR(255) NOT NULL,
  status VARCHAR(32) NOT NULL,
  output TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  wake_at BIGINT,
  waiting_for_signal VARCHAR(255),
  started_at BIGINT NOT NULL,
  completed_at BIGINT,
  PRIMARY KEY (workflow_id, step_name)
);

CREATE INDEX IF NOT EXISTS idx_workflow_steps_workflow_id ON workflow_steps(workflow_id);
