---
name: stacks-migrations
description: Use for database migrations - generating from models, running, fresh/seed, status gates, and 265 built-in migration files. Covers database/migrations/.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, SQLite >= 3.47.2
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Database Migrations

Schema change management via migration files.

## Key Paths
- Migration files: `database/migrations/`
- Database config: `config/database.ts`
- Model snapshot: `storage/framework/database/model-snapshot.<dialect>.json`

## CLI Commands

```bash
buddy migrate                       # run pending migrations (and generate new ones from the models, in an interactive terminal only)
buddy migrate --generate            # generate from the models even when not interactive
buddy migrate --no-generate         # apply committed migrations only, even in a terminal
buddy migrate --diff                # show SQL without running
buddy migrate --auth                # include auth tables
buddy migrate:fresh                 # drop ALL tables and re-migrate
buddy migrate:fresh --seed          # drop, migrate, then seed
buddy make:migration <name>         # create new migration file (honors database.migrationsFormat)
buddy make:migration <name> --ts    # create a Laravel-style TypeScript Schema migration (no up()/down() wrapper)
buddy make:migration <name> --sql   # create a raw SQL migration file
buddy seed                          # seed database
buddy generate:migrations           # generate migrations from model diffs
buddy generate:migrations --dialect postgres  # into another dialect's corpus, no Postgres needed
buddy generate:migrations --dialect all       # the connected dialect and every other corpus
buddy generate:db-types --dialect postgres    # generate committed raw-row types for an explicit target
buddy migrate:regenerate <dialect>  # rebuild the whole corpus from the models
buddy migrate:status                # corpus vs ledger vs live schema; lists hand-written files
buddy migrate:status --require-applied  # deploy gate: also fail when the next migrate would run anything
buddy migrate:align                 # plan repairs of a database that drifted from the models
buddy migrate:align --relax-constraints # also plan lossless removal of obsolete constraints
buddy migrate:align --apply         # rename legacy indexes, add missing indexes/FKs/columns, widen losslessly
```

`generate:db-types` types each table from its model and replays the corpus for
the rest: a table no model owns is typed from the migrations alone, and a
column a hand-written migration adds to a model's table (`ALTER TABLE ... ADD
COLUMN`) is typed as SQLite stores it. Where both declare a column, the model's
type wins, so an enum stays a union.

An app that develops on one dialect and deploys on another keeps a corpus per
dialect (`database/migrations/<dialect>/`, each with its own snapshot). A plain
`generate:migrations` moves only the connected dialect and then warns, naming
any other corpus the models have left behind; `--dialect <name>` or `--dialect
all` brings it up to date from the models and that dialect's snapshot, without a
database of that dialect (#2949).

`buddy migrate` never writes the committed migration files. What it adapts for
the connected database (idempotent ALTERs on Postgres, statements SQLite cannot
run, gated features) happens to a copy of the corpus made for that run, so a
SQLite app's migrations stay SQLite after a migrate against Postgres (#2929).

A non-interactive `buddy migrate` (CI, a deploy step) generates nothing unless
given `--generate` (#2948). Generating there authored a migration nobody
reviewed and applied it in the same run, and on a deploy box the file then
vanished with the release directory. Generate locally, commit the files, and let
the deploy apply them; add `--strict` in CI to fail when the models have drifted
from the committed migrations.

## Creating a Schema Migration

Stacks supports two ways to author schema changes:

1. **Model-driven SQL migrations** (default): define or update a model under `app/Models/`, then run `buddy generate:migrations`.
2. **Laravel-style TypeScript Schema migrations** (`--ts` / `--schema`, or set `migrationsFormat: 'ts'` in `config/database.ts` / `DB_MIGRATIONS_FORMAT=ts`): author dialect-agnostic `.ts` migrations using `Schema` (`Schema.create`, `Schema.table`, `Schema.dropIfExists`, `Schema.rename`, `Schema.hasTable`, `Schema.hasColumn`, `Blueprint`). Neither `up()` nor `down()` boilerplate is needed.

```bash
# Option 1: Model-driven SQL
buddy generate:migrations

# Option 2: Laravel-style TypeScript Schema migration (no up() or down() needed)
buddy make:migration create_invoices_table --ts
buddy make:migration add_status_to_invoices_table --ts
```

Example TypeScript migration (`database/migrations/1789486699000-create-invoices-table.ts`):

```ts
import { Schema } from '@stacksjs/database'

export default async () => {
  await Schema.create('invoices', (table) => {
    table.id()
    table.foreignId('user_id').constrained().cascadeOnDelete()
    table.string('number').unique()
    table.integer('amount_cents')
    table.string('currency', 3).default('USD')
    table.enum('status', ['draft', 'open', 'paid', 'void']).default('draft')
    table.json('metadata').nullable()
    table.timestamp('paid_at').nullable()
    table.timestamps()
    table.softDeletes()

    table.index(['user_id', 'status'])
  })
}
```

Top-level `await Schema.create(...)` (zero wrapper at all) and `export default defineMigration(async () => { ... }, { transaction: false })` are also supported. `.ts` migrations live in `database/migrations/` beside `.sql` migrations, run in exact filename order during `buddy migrate`, compile to dialect-specific DDL for SQLite, PostgreSQL, and MySQL, record in the `migrations` ledger with the same batch semantics, and work with `buddy migrate:status`, `buddy generate:db-types`, `DB.pretend()`, destructive-command guards, and `buddy schema:dump --prune`.

For model-driven tables, define or update the model first, then let the generator write the SQL in `database/migrations/` rather than hand-writing raw SQL to compensate for a missing model declaration.

## Migration Generation from Models

When you define or modify a model, generate migrations automatically:

```bash
buddy generate:migrations
```

This recursively discovers the application and framework model roots:

- `storage/framework/defaults/app/Models/`
- `app/Models/`

Framework defaults are a fallback when the application has no models of its own.
When `app/Models/` contributes models, the generator uses that application's
schema and excludes framework demo tables. Set
`database.models.includeFrameworkDefaults` only when the application deliberately
wants the merged registry; application models override matching framework names.
Discovered package model roots also contribute their declared models.

The framework's default routes follow the same exclusion. At boot, a default
route whose framework action uses an excluded model is not registered when the
database has no table for that model, and one warning names each such route
(#2943). Before this, those routes answered 500. If the table exists (for
example, the app created it before the exclusion), the route registers as usual.
Publish the model (`buddy publish model <Name>`) to serve the route from the
app's own schema.

One route gets its tables from migrate instead: the newsletter signup. An app that
serves `POST /api/email/subscribe` on its own `subscribers` and
`subscriber_emails` tables also needs `email_lists` and
`email_list_subscribers`, since signups join a list. Whenever the first two
exist and the other two do not, `buddy migrate` creates them
(`migrateNewsletterTables`, #3543). In the run that creates
`email_list_subscribers`, every existing subscriber joins the default list as
they stand, and an address unsubscribed or bounced under any spelling stays
that way. On PostgreSQL it also converts integer `is_public` / `double_opt_in`
columns to boolean. A backfill that fails takes the new table back out and
fails the migrate, so the deploy stops and the next migrate retries it.

The generator diffs the resolved registry against the committed dialect snapshot.
An application does not need an `app/Models/` directory for fallback framework
model migrations to be discovered. Inspect the resolved scope with verbose output
when a framework table is unexpectedly absent; do not hand-write a duplicate model
migration or enable every demo table to add a single infrastructure table.

The snapshot is part of the schema history and must be committed with the
generated migration. It lives under `storage/framework/database/`, not `.qb/`.
Run the generator a second time before committing. A stable change reports
`Nothing to migrate` and `Model snapshot unchanged`.

Generation also makes ignored, generator-marked SQL visible to Git using
intent-to-add, including on a no-op rerun. This handles global `*.sql` ignores
without changing application ignore rules or staging SQL contents. Review and
stage migrations with their models and snapshot normally; do not add per-file
`.gitignore` exceptions. Dry-run previews never change the Git index.

## How generated files are numbered

The `migrations` ledger keys on the filename and stores nothing else (no
checksum), and `migrate` skips every file whose name it lists. A new file that
reuses a recorded name is therefore never applied, silently. That happens after
`migrate:regenerate` restarts the corpus at 1 while older databases still hold
the old corpus's rows.

So `generate:migrations` numbers past three sources, not just the files on
disk: the ledger of the configured database (when it can be read; a missing
SQLite file is not created), and every filename the migrations directory has
dropped in git history (`retiredMigrationNames`, renames included), which
stands in for production ledgers this machine cannot see. Numbering continues
after the highest sequential ordinal among them and skips any ordinal they use.
Timestamp ordinals (`make:migration` names, >= 1e9) found only in the ledger or
history are skipped but do not raise the floor; package band files are ignored.
Expect a gap after a regeneration; it is intended. In a shallow clone with no
database the guard falls back to the files on disk, so generate locally.

Do not rename a generated file to close a gap or reuse a number, and do not
renumber a file that any database has run. `buddy migrate` warns when two
generated files share a number (two branches each generated it), and
`buddy migrate --strict` refuses any duplicated number before running anything.
Renumber the unapplied file past the highest number.

## Built-in migration families

The framework includes migrations for all built-in models:

### Core Tables
- `users` - id, name, email (unique), password, timestamps
- `personal_access_tokens` - auth tokens
- `passkeys` - WebAuthn credentials
- `password_resets` - password reset tokens

### Content
- `posts` - title, content, excerpt, views, status, published_at, author_id
- `pages`, `categories`, `tags`, `comments`
- `authors` - linked to users

### Commerce (20+ tables)
- `products`, `product_variants`, `product_units`
- `orders`, `order_items`
- `carts`, `cart_items`
- `coupons`, `gift_cards`, `reviews`
- `customers`, `manufacturers`

### Payments
- `payments`, `payment_methods`, `payment_products`, `payment_transactions`
- `subscriptions`, `transactions`

### Shipping
- `shipping_methods`, `shipping_rates`, `shipping_zones`
- `delivery_routes`, `drivers`

### System
- `jobs`, `failed_jobs` - queue tables
- `errors`, `logs`, `notifications`
- `activities`, `requests`, `websockets`

### Indexes
- `users.email` (unique), `users(email, name)` (composite)
- `subscribers.email` (unique)
- `coupons.code` (unique), `gift_cards.code` (unique)
- `payments.transaction_id` (unique)
- `subscriptions.provider_id` (unique)

## Workflow

1. Define/modify the app model under `app/Models/`; edit defaults only when working on the framework
2. Run `buddy generate:migrations` to generate SQL diffs
3. Review generated migration files
4. Run `buddy generate:migrations` again and confirm there is no remaining diff
5. Run `buddy migrate` to apply
6. Review models, generated SQL, and `storage/framework/database/model-snapshot.<dialect>.json` together; commit when authorized

## Native migration and schema tooling

Models, named pivot schemas, indexes, foreign-key actions, auth/queue/notification
support tables, and optional feature selection contribute to schema management.
The model diff uses the dialect snapshot; live schema inspection is a separate
drift check. A stable no-op generation is not proof that an independently edited
production database matches the declaration.

Inspect native schema, FK and unique-index audits through the database package:
`auditSchemaDrift`, `auditForeignKeys`, `auditUniqueIndexes`, and their associated
CLI commands. Read `buddy list` and each command's help for the current flags.
Safe schema helpers include `addColumnSafely`, `renameColumnSafely`, and
`backfillInBatches`; they have dialect-specific preconditions and are not a
universal zero-downtime guarantee.

The runner tracks applied migrations, locks concurrent runs, selects the active
dialect corpus, and preserves application-owned tables when optional bundles
are excluded. Removing a feature from generation is not permission to drop its
live data. MySQL/PostgreSQL/Vitess/Turso require their own SQL and evidence
checks; never run SQLite SQL on a different provider because its filename exists.

Two functions answer "which models are in this app's schema", by the same
rules. `resolveModelSources()` is the generator's: it also stages the models
into one flat directory, deleting and rebuilding it on every call when the
framework defaults are merged in. Only generating migrations may call it.
Anything that just needs the list (a dashboard request, search indexing,
`generate:erd`, `generate:vschema`, starting the dev dashboard) calls
`listModelSources()`, which reads directory listings and writes nothing.
`tests/unit/dashboard-model-sources.test.ts` fails if another package calls
the generator's.

Source: `core/database/src/{migrations,model-sources,migration-ledger,
safe-migrations,schema-drift,fk-audit,unique-audit}.ts`, `config/query-builder.ts`,
and their retained database tests.

## Drifted databases and hand-written migrations

Every migration should carry the generator's `-- qb:generated` marker.
`migrate:status` lists files without it and `--strict` fails on them; allow
reference-data files in `database.safety.allowHandWrittenMigrations`.

To bring a database built from hand-written history under the models:
`migrate:regenerate <dialect> --replace-unmarked --force` (replaces obsolete enum
type files, index drops and DELETE/UPDATE-only data fixes; never INSERT/COPY
files), then `migrate:align --apply` (Postgres: renames legacy-named indexes,
adds missing indexes, foreign keys after an orphan check, missing columns, and
lossless widenings; reports everything destructive), then
`migrate:status --reconcile` and `migrate`.

A database that moved onto a corpus of its own (Postgres beside a SQLite
`database/migrations`) keeps a row for every file it ran from the old corpus.
`migrate:status` lists those as history, not drift, and reconcile never
repoints, prunes or deletes them: the files are still in the other corpus, and
the rows stop them running twice. Reconcile names every ledger row it changes.
A row whose name several files share (`auto-misc`) is ambiguous, never a
duplicate.

Rows for migrations renamed or regenerated long ago are history too
(`audit.history`, not in `orphans`, never drift): a row with no file of its
logical name, or an ambiguous row whose every same-named file is recorded under
its own name. An ambiguous row that some unrecorded file could be the record of
stays drift, because the next migrate would run that file again. A pending
migration is not drift either, so `migrate:status` exits 0 for it;
`--require-applied` fails whenever `audit.behind` is true (any unrecorded,
ungated file, including data migrations) or the dialect is unaudited. Use it
after `migrate` in a deploy (#3594).

## Gotchas
- `migrate:fresh` drops ALL tables - only use in development
- Migrations run in filename order; two files with one number run alphabetically, which `--strict` refuses
- Never reuse a migration filename: the ledger keys on the name only, so a reused name is skipped, not run
- Never edit a migration that's been run in production - create a new one
- Keep the committed model snapshot in sync with every generated migration
- Do not commit a second snapshot under `.qb/`; that indicates a missing `snapshotDir` configuration
- If a generated SQLite migration rebuilds tables, test it against a copy of the current database and run `PRAGMA integrity_check` plus `PRAGMA foreign_key_check`
- `--seed` flag after `migrate:fresh` seeds the database with factory data
- 265 migration files exist by default for all framework models
- SQLite >= 3.47.2 is required (system requirement)
- For the database API (queries, connections), see the `stacks-database` skill

`migrate:align --relax-constraints` also plans removal of legacy NOT NULL
constraints where the current model allows null, and foreign keys on polymorphic
id/type pairs where the model declares no single-table reference. It also removes
a conflicting parent reference when the model's correct foreign key is already
enforced. If that key is missing, the first pass adds it after an orphan check;
a later pass can remove the obsolete key. It never makes
nullable data required or relaxes primary keys. Inspect the plan, then add `--apply`
to run it. The default continues to report these differences without changing them.

## SQLite missing-column alignment

Use `migrate:align` or `alignSchema()` for safe missing columns in an existing
local SQLite file. The [migration guide](https://stacksjs.com/docs/guide/buddy/migrate#align-missing-columns-in-an-existing-sqlite-file)
owns the eligibility, transaction and preservation contract. Broader drift stays
reported. Keep a backup and inspect the plan before applying it; do not weaken a
required relation or skip a seeder to hide drift. Verify a disposable real
database through `core/database/tests/schema-align-sqlite.test.ts`, including
rollback, preserved custom objects and a no-op second apply.
