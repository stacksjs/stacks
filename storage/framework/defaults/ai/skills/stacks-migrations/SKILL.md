---
name: stacks-migrations
description: Use for migrations - model diffs, running, fresh/seed, status/align, 274 built-in migration files. Covers database/migrations/.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, SQLite >= 3.47.2
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Database Migrations

Schema changes are derived from `app/Models/` (or authored as dialect-agnostic TypeScript `Schema` migrations).

For corpus numbering rules, `migrate:align`, drifted-database recovery, feature-gated tables, and built-in table families, read [references/corpus-and-alignment.md](references/corpus-and-alignment.md).

## Key Paths

- Migration files: `database/migrations/` (274 migration files exist by default for framework models; per-dialect corpora live under `database/migrations/<dialect>/`)
- Model snapshot (differ baseline): `storage/framework/database/model-snapshot.<dialect>.json`
- Database config: `config/database.ts`

## CLI Commands

```bash
buddy generate:migrations                       # diff models vs snapshot, emit SQL
buddy generate:migrations --dialect postgres    # generate another dialect's corpus (no Postgres needed)
buddy generate:migrations --dialect all         # update connected + every other dialect corpus
buddy migrate                                   # apply pending migrations (interactive terminal also generates)
buddy migrate --no-generate                     # apply committed migrations only
buddy migrate --generate                        # generate even in non-interactive shells
buddy migrate --diff                            # preview SQL without applying
buddy migrate --auth                            # include auth tables
buddy migrate:fresh --seed                      # dev only: drop all tables, re-migrate, seed
buddy make:migration <name> [--ts|--sql]        # create hand-written migration (.ts Schema or .sql)
buddy migrate:status [--require-applied]        # corpus vs ledger vs live schema (deploy gate)
buddy migrate:align [--relax-constraints] [--apply]  # repair drifted schema safely
buddy generate:db-types [--dialect postgres]    # regenerate committed raw-row types
buddy seed                                      # seed database
```

## Two Authoring Modes

1. **Model-driven SQL (default):** edit `app/Models/<Model>.ts`, run `buddy generate:migrations`, review the emitted SQL, re-run `buddy generate:migrations` to confirm `Nothing to migrate` and `Model snapshot unchanged`, then run `buddy migrate`.
2. **TypeScript `Schema` migrations (`--ts` or `DB_MIGRATIONS_FORMAT=ts`):** dialect-agnostic `.ts` migrations with no `up()`/`down()` boilerplate, running in filename order alongside `.sql` files across SQLite, PostgreSQL, and MySQL:

```ts
import { Schema } from '@stacksjs/database'

export default async () => {
  await Schema.create('invoices', (table) => {
    table.id()
    table.foreignId('user_id').constrained().cascadeOnDelete()
    table.string('number').unique()
    table.integer('amount_cents')
    table.enum('status', ['draft', 'open', 'paid', 'void']).default('draft')
    table.timestamps()
    table.softDeletes()
    table.index(['user_id', 'status'])
  })
}
```

Top-level `await Schema.create(...)` and `export default defineMigration(async () => { ... }, { transaction: false })` also work.

## Key Runtime Contracts

- **Non-interactive `buddy migrate` generates nothing** unless `--generate` is passed; always generate and commit migrations locally so CI/deploy only applies reviewed files (add `--strict` in CI to catch model drift).
- **`buddy migrate` never mutates committed migration files:** dialect adaptations run on an in-memory/temp copy so SQLite migrations remain clean after migrating against Postgres.
- **`generate:db-types`:** types model-owned tables from models (preserving enum unions) and replays migrations for hand-written tables/columns.
- **Multi-dialect apps:** if you develop on SQLite and deploy on Postgres, run `buddy generate:migrations --dialect all` so every dialect corpus and snapshot stays in sync.

## Gotchas

- **Never hand-write SQL migrations for model-owned tables:** update `app/Models/` and let `buddy generate:migrations` emit the diff.
- **Always commit `storage/framework/database/model-snapshot.<dialect>.json` with your migration:** `buddy migrate` diffs against this snapshot, not the live DB. Reverting a noisy snapshot diff leaves a stale baseline that blocks every subsequent deploy with `[destructive]` drift. Verify with `./buddy migrate --diff` (`No pending schema changes`).
- **Query the snapshot, never print it.** It is about 400 KB. One table: `jq '.plan.tables[] | select(.table == "users") | .columns[] | {name, type, isNullable}' storage/framework/database/model-snapshot.sqlite.json`.
- **Never run `buddy migrate:regenerate` casually:** it wipes and renumbers the corpus and can drop or reorder custom/preserved tables; always diff every file before accepting.
- **SQLite `ADD COLUMN ... NOT NULL` without a default** succeeds in CI (empty tables) and FAILS in production (populated tables). Always supply a default or make it nullable first.
- **SQLite `ALTER TABLE ... RENAME TO`** rewrites other tables' `REFERENCES` clauses ONLY while `PRAGMA foreign_keys=ON`; with foreign keys off, it leaves dangling references silently.
- **SQLite `-wal` / `-shm` sidecars:** copying a `.sqlite` file without deleting its `-wal`/`-shm` sidecars replays old state over your copy.
- **Global `*.sql` gitignore trap:** a user's `~/.gitignore_global` ignoring `*.sql` can hide untracked migrations from `git status`; run `git status --ignored database/migrations` after generating (the generator uses intent-to-add for marked files, but verify before committing).
- **Never reuse or edit a migration filename** that has run in production; the ledger keys only on filename, so a reused name is silently skipped.
- **Do not commit a second snapshot under `.qb/`:** that signals a missing `snapshotDir` config.
- **Verify scratch migration on drift suspicion:** `DB_DATABASE_PATH=/tmp/check.sqlite buddy migrate` + `PRAGMA integrity_check` + `PRAGMA foreign_key_check` catches corpus drift invisible on an already-migrated dev DB.
- **SQLite >= 3.47.2** is required. For query/connection APIs, see `stacks-database`.
