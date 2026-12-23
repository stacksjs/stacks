# Migration Corpus, Numbering, Alignment, and Built-in Families

Deep reference for `stacks-migrations`. Load when repairing a drifted database, reconciling migration ledgers, understanding ordinal numbering, aligning SQLite columns, or inspecting built-in framework tables.

## Table of Contents

- [How generated files are numbered](#how-generated-files-are-numbered)
- [Drifted databases and `migrate:align`](#drifted-databases-and-migratealign)
- [SQLite missing-column alignment](#sqlite-missing-column-alignment)
- [Model discovery and feature-gated tables](#model-discovery-and-feature-gated-tables)
- [Built-in migration families](#built-in-migration-families)

## How generated files are numbered

The `migrations` ledger keys strictly on filename (no checksum), and `migrate` skips any recorded name. Reusing a retired filename means that migration silently never runs on existing databases.

- `generate:migrations` numbers past three sources: files on disk, the connected database's `migrations` ledger, and retired filenames dropped in git history (`retiredMigrationNames`, renames included).
- Timestamp ordinals (`make:migration`, >= 1e9) are skipped without raising the sequential floor; package band files are ignored. Expect intentional gaps after regeneration.
- Never rename a generated file to close a gap or renumber a file already applied anywhere. `buddy migrate --strict` rejects duplicate ordinals (such as two git branches generating the same number); renumber the unapplied file past the highest ordinal.

## Drifted databases and `migrate:align`

Every generated migration carries `-- qb:generated`. `buddy migrate:status` flags unmarked files and `--strict` fails on them (allow intentional reference-data files in `database.safety.allowHandWrittenMigrations`).

To bring a hand-written database under model-driven management:

1. `buddy migrate:regenerate <dialect> --replace-unmarked --force` (replaces obsolete enum/index/update files; preserves INSERT/COPY data files - ALWAYS diff carefully before accepting).
2. `buddy migrate:align --apply` (Postgres: renames legacy indexes, adds missing indexes, FKs after orphan check, missing columns, lossless widenings; reports destructive differences without applying).
3. `buddy migrate:align --relax-constraints` plans lossless removal of legacy `NOT NULL` where the model now allows null, polymorphic FKs with no single-table parent, and conflicting duplicate parent FKs. Inspect before adding `--apply`.
4. `buddy migrate:status --reconcile`, then `buddy migrate`.

- Ledger rows from an older corpus or renamed/regenerated files are classified as `audit.history` (not drift) and never pruned by `--reconcile`.
- A pending migration exits 0 in `migrate:status`; use `buddy migrate:status --require-applied` after `migrate` in deploy pipelines so any unrecorded, ungated file fails the deploy.

## SQLite missing-column alignment

Use `buddy migrate:align` or `alignSchema()` for safe missing columns in an existing local SQLite file (see `core/database/tests/schema-align-sqlite.test.ts` for transaction/rollback/preserved-object contracts). Keep a backup and inspect the plan before `--apply`.

## Model discovery and feature-gated tables

- When `app/Models/` defines models, generation uses the app's models and excludes framework demo tables unless `database.models.includeFrameworkDefaults` is set. App models override matching defaults.
- Default routes whose framework model table does not exist are skipped with a boot warning rather than 500ing (`buddy publish:model <Name>` adopts the model into the app).
- Newsletter signup (`POST /api/email/subscribe`): if `subscribers` and `subscriber_emails` exist without `email_lists` / `email_list_subscribers`, `buddy migrate` creates and backfills the list tables atomically (rolling back on failure).
- **Internal API rule:** `resolveModelSources()` stages and wipes a flat temp directory and may ONLY be called by migration generation. Read-only callers (dashboard, search, `generate:erd`, `generate:vschema`) must call `listModelSources()` (enforced by `tests/unit/dashboard-model-sources.test.ts`).
- Safe schema helpers in `core/database/src/{migrations,model-sources,migration-ledger,safe-migrations,schema-drift,fk-audit,unique-audit}.ts`: `auditSchemaDrift`, `auditForeignKeys`, `auditUniqueIndexes`, `addColumnSafely`, `renameColumnSafely`, `backfillInBatches`.

## Built-in migration families

- **Core / Auth:** `users`, `personal_access_tokens`, `passkeys`, `password_resets`
- **Content / CMS:** `posts`, `pages`, `categories`, `tags`, `comments`, `authors`
- **Commerce:** `products`, `product_variants`, `product_units`, `orders`, `order_items`, `carts`, `cart_items`, `coupons`, `gift_cards`, `reviews`, `customers`, `manufacturers`
- **Payments:** `payments`, `payment_methods`, `payment_products`, `payment_transactions`, `subscriptions`, `transactions`
- **Shipping:** `shipping_methods`, `shipping_rates`, `shipping_zones`, `delivery_routes`, `drivers`
- **System:** `jobs`, `failed_jobs`, `errors`, `logs`, `notifications`, `activities`, `requests`, `websockets`
- **Key unique indexes:** `users.email`, `subscribers.email`, `coupons.code`, `gift_cards.code`, `payments.transaction_id`, `subscriptions.provider_id`.
