# Database backups

`buddy db:backup` dumps the default connection (SQLite `VACUUM INTO`,
`pg_dump`, `mysqldump`; none for Vitess, DynamoDB or Turso). The code is in
`storage/framework/core/buddy/src/`, not the database package: `database-backup.ts` (targets, dump and
restore commands, retention, destination, `resolveBackupPolicy`),
`backup-encryption.ts`, `backup-manifest.ts` and `restore-test.ts`
(stacksjs/stacks#3617). Docs: `docs/guide/buddy/db.md` and
`docs/compliance/backups.md`.

- Directory: `--out`, then `DB_BACKUP_DIR`, then `backups.dir`, then
  `storage/backups/database`. `buddy deploy` sets `DB_BACKUP_DIR` to
  `/var/www/<slug>-shared/backups` on every site that does not set its own.
- Key: `DB_BACKUP_KEY`, then `backups.key`, written `base64:` plus 32 bytes
  (`buddy db:backup-key`). With one, dumps are AES-256-GCM in authenticated
  64 KiB frames and end in `.enc`; the header carries a key id, so a wrong key
  names both ids. Never log the key, only `key.id`.
- Offsite: `DB_BACKUP_DESTINATION` or `backups.destination`, `s3://bucket/prefix`
  or `disk://name/prefix`; a local path is refused. The dump is uploaded, then
  its manifest; receipts go under `receipts/`.
- TLS: `backupTarget()` sets `ssl` from `resolveDatabaseTls()`, the app
  connection's rule (`DB_SSL`, or a deployed profile; see [TLS](TLS.md)), and
  `clientTls()` makes the tools require it: `PGSSLMODE=require` for `pg_dump`
  and `psql`, `--ssl-mode=REQUIRED` for the MySQL tools. Without it they would
  try TLS and fall back to plaintext (stacksjs/stacks#3616).
- Manifest: `<dump>.json` with `engine`, `database`, `createdAt`, `bytes`,
  `sha256` of the stored file, `encrypted`, `keyId` and per-table row counts.
  Server dumps are counted by reading them back (`DumpRowCounter`: COPY lines
  for Postgres, INSERT tuples for MySQL), so a dump that does not decrypt or
  inflate fails the backup.
- `db:restore-test` restores the newest dump with a manifest into
  `backups.restoreTestDatabase` or `<db>_restore_test` (a SQLite file in the
  backups directory), compares counts, drops it in `finally`, and writes
  `receipts/<testedAt>.json`. It exits 1 on a failed test. The scratch name
  can never be the live database, and the manifest's Postgres table names are
  checked by `isPostgresTableName` before they reach SQL.
- Policy: `backups.encrypt`, `requireDestination` (production only),
  `schedule` and `restoreTest`, each defaulting through `complianceDefault()`.
  `backupPolicyProblems` fails the dump before it is written, and
  `deployBackupProblems` refuses the release before upload.
- Tests: `storage/framework/core/buddy/tests/{backup-encryption,backup-manifest,restore-test,database-backup}.test.ts`.
  The Postgres and MySQL cases run against `STACKS_TEST_POSTGRES_URL` and
  `STACKS_TEST_MYSQL_URL`. Give a local MySQL 8 URL `?ssl=true`, as CI does:
  without TLS, `caching_sha2_password` refuses Bun.SQL. `database-backup.test.ts`
  also runs under the oldest supported Bun, which rejects `preload = []`.
