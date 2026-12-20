-- qb:generated
-- Add optional team/tenant scope key column to `user_roles` for scoped RBAC grants.
ALTER TABLE user_roles ADD COLUMN scope_key VARCHAR(255) NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_user_roles_user_scope ON user_roles(user_id, scope_key);
