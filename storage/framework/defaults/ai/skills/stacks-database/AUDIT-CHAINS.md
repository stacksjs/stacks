# Audit hash chains

`model_audits` (`useAudit`), `auth_privileged_audits` (support access via
`recordPrivilegedAccess`) and `security_events` (the auth security log,
written by `@stacksjs/auth`) are hash chains. Each row carries `chain_seq` and
`chain_hash`. The SHA-256 hash covers
the previous hash, chain, position and stored row values. `audit_chains` holds
each chain's head and its anchor after pruning. The implementation lives in
`storage/framework/core/database/src/audit-chain.ts`.

- Write audit rows through `appendToAuditChain(table, values)`. It locks the
  head, inserts, reads the row back, hashes it and moves the head inside the
  caller's transaction, using a savepoint when nested. Verification reports
  direct inserts as rows outside the chain.
- `migrateAuditChains()` creates `audit_chains`, adds the columns and chains
  existing rows oldest first. `buddy migrate`, `migrate:fresh`, `deploy` and
  test database setup call it after the trait tables.
- `verifyAuditChain(table)` and `verifyAuditChains()` report `ok`, `broken`,
  `absent`, `unchained` or `starting`, the first break (`missing`, `edited`,
  `head`) and rows `outside` the chain.
- `exportAuditChain(table, { from, to })` yields `{ chain, seq, prev, hash, row }`
  lines. `verifyAuditChainExport(lines)` checks the export without a database.
- `pruneAuditChains({ retentionDays })` verifies and deletes from the start of
  each chain, stops before the first failed verification, and moves the anchor.
  Set `retentionDays` to `0` to disable pruning.

Scope the chain to the three audit tables. GDPR erasure can anonymize `activities`.

Use `buddy audit-log:verify [--file]`, `buddy audit-log:export`, and
`buddy audit-log:prune` from the CLI. The framework guide lives in
`docs/compliance/audit-logging.md`.
