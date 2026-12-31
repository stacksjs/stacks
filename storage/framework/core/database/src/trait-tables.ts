/**
 * Polymorphic Trait Tables Migration
 *
 * Ships the tables the polymorphic model traits query but that nothing ever
 * created in a consumer app:
 *
 * - `commentables`        (`commentable` trait + the CMS commentables module)
 * - `taggables`           (`taggable` trait + the CMS taggables module)
 * - `categorizables`      (`categorizable` trait + the CMS categorizables module)
 * - `commentable_upvotes` (comment upvotes)
 *
 * None of these has a model, so bun-query-builder — which derives every
 * migration from `app/Models` — never generated them. The driver-specific
 * `generate{Mysql,Postgres}TraitMigrations()` helpers that were meant to cover
 * the gap had no caller anywhere in the codebase, had no sqlite equivalent at
 * all, and emitted `.ts` migration files that the runner cannot execute (it
 * only ever reads `.sql`). The net effect was that setting `commentable: true`
 * on a model silently did nothing and any trait call hit a missing table.
 *
 * Mirrors `rbac-tables.ts` / `notification-tables.ts`: pure cross-dialect DDL
 * builders (so the SQL is unit-testable without a server) plus a thin
 * `migrateTraitTables()` executor wired into `buddy migrate`. Every statement
 * is `IF NOT EXISTS`, so it is safe to run on every migrate and a model that
 * legitimately owns one of these table names stays authoritative.
 *
 * Schemas match the interfaces in
 * `storage/framework/core/orm/src/generated/table-traits.ts` and the columns
 * the CMS modules read and write.
 *
 * ## Timestamp columns
 *
 * `created_at` / `updated_at` use `sqlHelpers.datetime`, the same type every
 * other framework table declares — `DATETIME` on MySQL, `TIMESTAMP` elsewhere.
 *
 * These were briefly VARCHAR, because the writers send an ISO-8601 literal and
 * MySQL rejects the trailing `Z` against a datetime column. The real cause was
 * the literal, not the column: `sqlDateTime()` now emits the canonical format
 * (ISO without the `Z`), which all three engines accept, so the text column is
 * no longer needed and these line up with the rest of the framework.
 *
 * `DEFAULT ${utcNow}` is deliberately absent. The database clock
 * renders space-separated while the application writes the canonical `T` form,
 * and on SQLite — where these columns hold text — mixing the two breaks
 * ordering. Every writer sets the value explicitly, so the default was never
 * what filled these columns. Read them back with `parseSqlDateTime()`.
 */

import type { TraitTableName } from '@stacksjs/types'
import { log } from '@stacksjs/logging'
import { db } from './utils'
import { dialectCapabilities, indexSqlForDialect, isDuplicateColumnError, isDuplicateIndexError, resolvedDatabaseDriver } from './dialect'
import { sqlHelpers } from './sql-helpers'
import { SQL_IDENTIFIER, sqlStatementsOf } from './sql-statements'

export { indexSqlForDialect } from './dialect'

type SqlHelpers = ReturnType<typeof sqlHelpers>

/**
 * The timestamp columns these tables share — same type as every other
 * framework table. See the module header for why there is no default.
 */
function createdAt(sql: SqlHelpers): string {
  return `created_at ${sql.datetime}`
}

function updatedAt(sql: SqlHelpers): string {
  return `updated_at ${sql.nullableTimestamp}`
}

/**
 * The tables {@link migrateTraitTables} owns.
 *
 * The single source of truth for this set: the reset paths in
 * `drivers/defaults/traits.ts` drop exactly these, so a table added here is
 * dropped by `migrate:fresh` without a second list to remember.
 */
export function traitTableNames(): TraitTableName[] {
  return [
    'chat_messages',
    'chat_conversations',
    'commentables',
    'taggables',
    'categorizables',
    'commentable_upvotes',
    'taggable_models',
    'categorizable_models',
    'model_audits',
  ]
}

/**
 * The `taggable_id` / `categorizable_id` value that marks a catalogue row —
 * a tag or category that belongs to an owning model *type* but to no
 * individual record.
 *
 * A sentinel rather than NULL because the uniqueness rule has to hold on all
 * three engines: SQLite and MySQL treat NULLs as distinct in a UNIQUE index
 * (so two catalogue rows with the same slug would both be accepted), and
 * `NULLS NOT DISTINCT` is Postgres 15+ only. A concrete value makes
 * `UNIQUE (type, owner_id, slug)` mean the same thing everywhere.
 */
export const UNSCOPED_OWNER_ID = 0

/**
 * `commentables` — comments attached polymorphically to an owning model.
 * `commentables_id` + `commentables_type` identify the owner (e.g. 123 /
 * 'posts'). Columns match `CommentablesTable` and the writes in
 * `cms/src/commentables/store.ts` and `orm/src/traits/commentable.ts`.
 *
 * `approved_at` / `rejected_at` hold epoch milliseconds, which overflows a
 * 32-bit INTEGER on Postgres and MySQL — hence BIGINT. SQLite gives every
 * INTEGER 64 bits, so the same declaration is correct there too.
 *
 * `author_name` / `author_email` carry a guest commenter, someone who left a
 * name on a public form without an account. A signed-in commenter is
 * `user_id` instead, so both are nullable. They were missing entirely, which
 * left a public blog nowhere to record who wrote a comment.
 *
 * This is a distinct table from `comments`: `comments` is a model-backed
 * table, `commentables` is the polymorphic trait table.
 */
export function commentablesTableSql(sql: SqlHelpers): string {
  const { pkColumn, boolTrue, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS commentables (
    ${pkColumn},
    title VARCHAR(255) NOT NULL,
    body TEXT NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'pending',
    approved_at BIGINT,
    rejected_at BIGINT,
    commentables_id INTEGER NOT NULL,
    commentables_type VARCHAR(255) NOT NULL,
    user_id INTEGER,
    author_name VARCHAR(255),
    author_email VARCHAR(255),
    is_active BOOLEAN NOT NULL DEFAULT ${boolTrue},
    ${createdAt(sql)},
    ${updatedAt(sql)}
  )`
}

const modelAuditContextColumns = [
  { table: 'model_audits', column: 'ip_address', definition: 'VARCHAR(45)' },
  { table: 'model_audits', column: 'user_agent', definition: 'VARCHAR(512)' },
  { table: 'model_audits', column: 'request_id', definition: 'VARCHAR(100)' },
] as const

/**
 * `model_audits` — one row per create, update and delete of a model that
 * declares `traits: { useAudit: true }` (orm/src/traits/audit.ts).
 *
 * Polymorphic, so adding the trait to another model needs no migration:
 * `auditable_type` is the model name and `auditable_id` its key, as text so a
 * uuid or slug key fits. `old_values` / `new_values` are JSON, null on create
 * and on delete respectively. `user_id` is null for writes outside a request.
 *
 * It used to exist only as `createModelAuditsTable()`, which nothing called,
 * so every audited write failed with "no such table: model_audits" and the
 * trait reported and swallowed it: no audit row was ever stored.
 */
export function modelAuditsTableSql(sql: SqlHelpers): string {
  return `CREATE TABLE IF NOT EXISTS model_audits (
    ${sql.pkColumn},
    auditable_type VARCHAR(255) NOT NULL,
    auditable_id VARCHAR(255) NOT NULL,
    event VARCHAR(32) NOT NULL,
    old_values TEXT,
    new_values TEXT,
    user_id INTEGER,
    ${modelAuditContextColumns.map(({ column, definition }) => `${column} ${definition}`).join(',\n    ')},
    ${createdAt(sql)}
  )`
}

/**
 * `activities` - the feed `traits: { useActivityLog: true }` and
 * `logActivity()` write (orm/src/traits/activity-log.ts).
 *
 * The table is the default Activity model's, and it used to reach an app only
 * as a migration copied when the app was created. An app whose schema leaves
 * the framework's defaults out (`database.models.includeFrameworkDefaults`,
 * off since stacksjs/stacks#2220) and whose corpus was generated later - a
 * PostgreSQL corpus added for production, say - never had it: every activity
 * write was reported and dropped, and every reader of the feed failed with
 * `relation "activities" does not exist`. Guaranteed here like `model_audits`
 * (stacksjs/stacks#3591). Run after the model migrations, so an app that owns
 * an Activity model keeps its own table.
 */
export function activitiesTableSql(sql: SqlHelpers, options: { withUserFk?: boolean } = {}): string {
  const { pkColumn, datetime, nullableTimestamp, utcNow } = sql
  const userFk = options.withUserFk ? ' REFERENCES users(id) ON DELETE CASCADE' : ''
  return `CREATE TABLE IF NOT EXISTS activities (
    ${pkColumn},
    uuid VARCHAR(255),
    type VARCHAR(255) NOT NULL,
    description TEXT NOT NULL,
    subject_type VARCHAR(255),
    subject_id INTEGER,
    causer VARCHAR(255),
    properties TEXT,
    ip_address VARCHAR(255),
    user_id INTEGER${userFk},
    team_id INTEGER,
    request_id VARCHAR(100),
    changes TEXT,
    created_at ${datetime} NOT NULL DEFAULT ${utcNow},
    updated_at ${nullableTimestamp}
  )`
}

/**
 * `taggables` — the tag catalogue, scoped to an owning model type.
 *
 * The two consumers disagree about ownership: the CMS module treats a row as a
 * type-scoped tag with no single owner, while `orm/src/traits/taggable.ts`
 * writes one row per owner and filters on `taggable_id`. Both are served by
 * defaulting `taggable_id` to {@link UNSCOPED_OWNER_ID} — a CMS write lands on
 * the sentinel, an ORM write carries the real owner, and the unique index is
 * scoped by both so neither collides with the other.
 */
export function taggablesTableSql(sql: SqlHelpers): string {
  const { pkColumn, boolTrue } = sql
  return `CREATE TABLE IF NOT EXISTS taggables (
    ${pkColumn},
    name VARCHAR(255) NOT NULL,
    slug VARCHAR(255) NOT NULL,
    description TEXT,
    ${taggableOrderColumn(sql)} INTEGER NOT NULL DEFAULT 0,
    is_active BOOLEAN NOT NULL DEFAULT ${boolTrue},
    taggable_id INTEGER NOT NULL DEFAULT ${UNSCOPED_OWNER_ID},
    taggable_type VARCHAR(255) NOT NULL,
    ${createdAt(sql)},
    ${updatedAt(sql)}
  )`
}

function taggableOrderColumn(sql: SqlHelpers): string {
  return sql.isMysql ? '`order`' : '"order"'
}

/**
 * `categorizables` — the category catalogue, scoped to an owning model type.
 * The owner link lives in the model-declared `categorizable_models` pivot,
 * which `orm/src/traits/categorizable.ts` reads to resolve category ids.
 */
export function categorizablesTableSql(sql: SqlHelpers): string {
  const { pkColumn, boolTrue, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS categorizables (
    ${pkColumn},
    name VARCHAR(255) NOT NULL,
    slug VARCHAR(255) NOT NULL,
    description TEXT,
    is_active BOOLEAN NOT NULL DEFAULT ${boolTrue},
    categorizable_id INTEGER NOT NULL DEFAULT ${UNSCOPED_OWNER_ID},
    categorizable_type VARCHAR(255) NOT NULL,
    ${createdAt(sql)},
    ${updatedAt(sql)}
  )`
}

/**
 * `taggable_models` — links an owning record to a row in the tag catalogue.
 *
 * Guaranteed here because the trait needs it whenever a model sets
 * `taggable: true`. It otherwise only exists when a model *separately*
 * declares a matching `belongsToMany` pivot (as the framework's Post model
 * does), which left `taggable: true` on its own pointing at a missing table.
 */
export function taggableModelsTableSql(sql: SqlHelpers): string {
  const { bigPkColumn, bigInteger, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS taggable_models (
    ${bigPkColumn},
    tag_id ${bigInteger} NOT NULL,
    taggable_id ${bigInteger} NOT NULL,
    taggable_type VARCHAR(255) NOT NULL DEFAULT 'posts',
    created_at ${sql.datetime} NOT NULL DEFAULT ${utcNow},
    ${updatedAt(sql)}
  )`
}

/**
 * `categorizable_models` — the categorizable counterpart to
 * {@link taggableModelsTableSql}. `orm/src/traits/categorizable.ts` reads this
 * table directly to resolve the category ids an owner is filed under.
 */
export function categorizableModelsTableSql(sql: SqlHelpers): string {
  const { bigPkColumn, bigInteger, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS categorizable_models (
    ${bigPkColumn},
    category_id ${bigInteger} NOT NULL,
    categorizable_id ${bigInteger} NOT NULL,
    categorizable_type VARCHAR(255) NOT NULL DEFAULT 'posts',
    created_at ${sql.datetime} NOT NULL DEFAULT ${utcNow},
    ${updatedAt(sql)}
  )`
}

/**
 * `<table>_likes` — the per-model table the `likeable` trait reads and writes.
 *
 * Unlike every other trait table this one has no fixed name: the trait derives
 * it from the owning model (`posts` → `posts_likes`), or from
 * `likeable: { table, foreignKey }`. Nothing created it on any driver, so
 * `likeable: true` failed with "no such table" exactly the way the
 * polymorphic traits did.
 *
 * `UNIQUE (foreignKey, user_id)` is the constraint `like()` already depends on:
 * it catches the duplicate and returns the existing row instead of inserting
 * twice.
 */
export function likesTableSql(sql: SqlHelpers, table: string, foreignKey: string): string {
  const { pkColumn, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS ${table} (
    ${pkColumn},
    ${foreignKey} INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    ${createdAt(sql)},
    ${updatedAt(sql)},
    UNIQUE (${foreignKey}, user_id)
  )`
}

/**
 * `commentable_upvotes` — upvotes on a polymorphic target. Columns match
 * `CommentableUpvotesTable`.
 */
export function commentableUpvotesTableSql(sql: SqlHelpers): string {
  const { pkColumn, utcNow } = sql
  return `CREATE TABLE IF NOT EXISTS commentable_upvotes (
    ${pkColumn},
    user_id INTEGER,
    upvoteable_id INTEGER NOT NULL,
    upvoteable_type VARCHAR(255) NOT NULL,
    ${createdAt(sql)}
  )`
}

/**
 * Secondary indexes for the trait tables.
 *
 * The unique indexes are the catalogue contract the CMS `findOrCreate` paths
 * rely on: a tag/category name is unique *within* an owning model type, so
 * 'posts' and 'products' can each have a "news" tag.
 *
 * Kept separate from the CREATE TABLE statements because not every dialect
 * accepts `CREATE INDEX IF NOT EXISTS` — see
 * `DialectCapabilities.supportsCreateIndexIfNotExists`. Where it isn't
 * supported, {@link migrateTraitTables} drops the clause and tolerates the
 * duplicate-index error on replay instead.
 */
/**
 * Columns added after a table first shipped, for databases that predate them:
 * the ones the indexes below depend on, and the guest-author columns on
 * `commentables`.
 *
 * Only additive: a column that is missing gets added with a default, and one
 * that is present is left alone. Nothing here drops or retypes, so replaying
 * it against an up-to-date database is a no-op.
 */
export interface TraitTableColumnGuarantee {
  table: string
  column: string
  definition: string
  /**
   * The table is a model's, created by that model's migration, not here: an
   * app without the model has no such table and the guarantee is skipped.
   */
  ifTableExists?: boolean
}

export function traitTableColumnGuarantees(sql: SqlHelpers): TraitTableColumnGuarantee[] {
  return [
    ...modelAuditContextColumns,
    { table: 'taggables', column: taggableOrderColumn(sql), definition: 'INTEGER NOT NULL DEFAULT 0' },
    {
      // Messaging predates attachments, so a database created before them
      // has the table without the column. Nullable, so the rows already in
      // it stay valid.
      table: 'chat_messages',
      column: 'attachments',
      definition: 'TEXT',
    },
    {
      // Messaging predates editing and unsending in the same way, and for the
      // same reason these are nullable: every row already in the table was
      // neither.
      table: 'chat_messages',
      column: 'edited_at',
      definition: sql.nullableTimestamp,
    },
    {
      table: 'chat_messages',
      column: 'deleted_at',
      definition: sql.nullableTimestamp,
    },
    {
      table: 'taggables',
      column: 'taggable_id',
      definition: `INTEGER NOT NULL DEFAULT ${UNSCOPED_OWNER_ID}`,
    },
    {
      table: 'categorizables',
      column: 'categorizable_id',
      definition: `INTEGER NOT NULL DEFAULT ${UNSCOPED_OWNER_ID}`,
    },
    { table: 'commentables', column: 'author_name', definition: 'VARCHAR(255)' },
    { table: 'commentables', column: 'author_email', definition: 'VARCHAR(255)' },
    // The `useActivityLog` trait's feed. An app that owns the Activity model has
    // the table from its own migration, made before these columns existed
    // (MapsHQ #85), so they are added here; `activitiesTableSql` has them.
    { table: 'activities', column: 'team_id', definition: 'INTEGER', ifTableExists: true },
    { table: 'activities', column: 'request_id', definition: 'VARCHAR(100)', ifTableExists: true },
    { table: 'activities', column: 'changes', definition: 'TEXT', ifTableExists: true },
  ]
}

function isMissingTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /no such table|does not exist|doesn't exist/i.test(message)
}

/**
 * Indexes the trait tables' readers need on tables a model owns. A team reads
 * its activity feed newest first (`WHERE team_id = ? ORDER BY id DESC`).
 */
export function modelTableIndexSql(): string[] {
  return ['CREATE INDEX IF NOT EXISTS activities_team_feed_index ON activities (team_id, id)']
}

export function traitTableIndexSql(): string[] {
  return [
    'CREATE INDEX IF NOT EXISTS chat_messages_thread_index ON chat_messages (conversation_id, id)',
    'CREATE INDEX IF NOT EXISTS chat_conversations_first_index ON chat_conversations (scope, participant_type, first_id)',
    'CREATE INDEX IF NOT EXISTS chat_conversations_second_index ON chat_conversations (scope, participant_type, second_id)',
    `CREATE INDEX IF NOT EXISTS commentables_owner_index ON commentables (commentables_type, commentables_id)`,
    `CREATE INDEX IF NOT EXISTS commentables_status_index ON commentables (status)`,
    // Scoped by owner, not just by type. A catalogue row uses
    // UNSCOPED_OWNER_ID, so "one 'news' tag per model type" still holds, while
    // the per-owner rows `orm/src/traits/taggable.ts` writes no longer collide
    // the moment a second record is given the same tag.
    `CREATE UNIQUE INDEX IF NOT EXISTS taggables_owner_slug_unique ON taggables (taggable_type, taggable_id, slug)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS categorizables_owner_slug_unique ON categorizables (categorizable_type, categorizable_id, slug)`,
    `CREATE INDEX IF NOT EXISTS commentable_upvotes_target_index ON commentable_upvotes (upvoteable_type, upvoteable_id)`,
    // One upvote per user per target — `upvote()` relies on this to stay
    // idempotent rather than stacking duplicate rows.
    `CREATE UNIQUE INDEX IF NOT EXISTS commentable_upvotes_user_unique ON commentable_upvotes (upvoteable_type, upvoteable_id, user_id)`,
    // The names the migration corpus uses (0000000119, 0000000147, 0000000148),
    // so this guarantee and the corpus converge on ONE index instead of two
    // identical ones under different names. It also makes the guarantee the
    // only source where the corpus is gated out: `taggable_models` belongs to
    // the `cms` feature, so with cms disabled the gate strips every statement
    // against it - including this index from 0000000147 - while this function
    // still creates the table. These were `<table>_unique` through 0.75.13; a
    // database from then keeps that index as well, which is redundant, not wrong.
    `CREATE UNIQUE INDEX IF NOT EXISTS taggable_models_owner_unique ON taggable_models (tag_id, taggable_id, taggable_type)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS categorizable_models_owner_unique ON categorizable_models (category_id, categorizable_id, categorizable_type)`,
    // `Model.audits(id)`: one row's trail, newest first.
    'CREATE INDEX IF NOT EXISTS idx_model_audits_lookup ON model_audits (auditable_type, auditable_id, created_at)',
  ]
}

/**
 * The `<table>_likes` tables to create, one per model that sets `likeable`.
 *
 * Model discovery mirrors the reset paths (`dropSqliteTables`, …): userland
 * models first, then the framework defaults. The imports stay lazy because
 * this module is a leaf that the drivers barrel imports, and `./drivers/helpers`
 * below would re-enter that barrel at load time.
 */
export async function likeableTargets(): Promise<Array<{ table: string, foreignKey: string }>> {
  const { path } = await import('@stacksjs/path')
  const { globSync } = await import('@stacksjs/storage/glob')
  const { getTableName } = await import('@stacksjs/model-meta')
  const { getLikeableForeignKey, getUpvoteTableName } = await import('./drivers/helpers')

  const modelFiles = globSync(
    [path.userModelsPath('*.ts'), path.defaultsPath('app/Models/**/*.ts')],
    { absolute: true },
  )

  const targets = new Map<string, { table: string, foreignKey: string }>()

  for (const modelFile of modelFiles) {
    let model: import('@stacksjs/types').Model | undefined

    try {
      model = (await import(modelFile)).default as import('@stacksjs/types').Model | undefined
    }
    catch {
      continue // a model that can't be imported is the generator's problem, not ours
    }

    if (!model?.traits?.likeable)
      continue

    const tableName = await getTableName(model, modelFile)
    if (!tableName)
      continue

    const table = getUpvoteTableName(model, tableName as string)
    if (!table || !/^[a-z_]\w*$/i.test(table))
      continue

    const foreignKey = getLikeableForeignKey(model, tableName as string)
    if (!/^[a-z_]\w*$/i.test(foreignKey))
      continue

    targets.set(table, { table, foreignKey })
  }

  return [...targets.values()]
}

/** Persistent direct messaging. Owned by migrations, never created during requests. */
export function messagingTableSql(sql: SqlHelpers): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS chat_conversations (
      id VARCHAR(64) PRIMARY KEY,
      scope VARCHAR(255) NOT NULL,
      participant_type VARCHAR(255) NOT NULL,
      first_id BIGINT NOT NULL,
      second_id BIGINT NOT NULL,
      created_at ${sql.datetime} NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS chat_messages (
      ${sql.pkColumn},
      conversation_id VARCHAR(64) NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      sender_id BIGINT NOT NULL,
      body TEXT NOT NULL,
      -- What the message carries besides its text, as the JSON the messaging
      -- trait validates (orm/src/messaging.ts). Null for a message that is
      -- only words, which is nearly all of them.
      attachments TEXT,
      client_key VARCHAR(100) NOT NULL,
      created_at ${sql.datetime} NOT NULL,
      read_at ${sql.nullableTimestamp},
      -- When the sender last rewrote it, so a reader can be told the words
      -- changed after they were delivered rather than silently shown new ones.
      edited_at ${sql.nullableTimestamp},
      -- An unsent message keeps its row: the conversation's order, its read
      -- state and the retry key all hang off that id. The words go (see
      -- orm/src/messaging.ts unsend), the row stays.
      deleted_at ${sql.nullableTimestamp},
      UNIQUE (conversation_id, sender_id, client_key)
    )`,
  ]
}

/**
 * Native tables needed by model-owned foreign keys must precede the corpus.
 * Only the framework's own tables are eligible: an application's CREATE stays
 * authoritative. Use the same DDL as the post-migration guarantee and include
 * native parents before their dependents, without creating unrelated tables.
 */
export function traitTablePrerequisiteSql(corpus: string, sql: SqlHelpers): string[] {
  const statements = sqlStatementsOf(corpus).map(statement => statement.replace(/'(?:''|[^'])*'/g, "''"))
  const create = new RegExp(`\\bCREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${SQL_IDENTIFIER}\\s*\\(`, 'i')
  const references = (statement: string): string[] => [...statement.matchAll(new RegExp(`\\bREFERENCES\\s+${SQL_IDENTIFIER}\\s*\\(`, 'gi'))].map(match => match[1]!.toLowerCase())
  const declared = new Set(statements.map(statement => create.exec(statement)?.[1]?.toLowerCase()).filter(Boolean))
  const native = new Map([
    ...messagingTableSql(sql), commentablesTableSql(sql), taggablesTableSql(sql),
    categorizablesTableSql(sql), commentableUpvotesTableSql(sql),
    taggableModelsTableSql(sql), categorizableModelsTableSql(sql),
  ].map(statement => [create.exec(statement)![1]!.toLowerCase(), statement]))
  const plan: string[] = []
  const visited = new Set<string>()

  function visit(table: string): void {
    if (declared.has(table) || visited.has(table) || !native.has(table)) return

    visited.add(table)
    const statement = native.get(table)!
    for (const parent of references(statement)) visit(parent)
    plan.push(statement)
  }

  for (const statement of statements) for (const table of references(statement)) visit(table)
  return plan
}

/** Restore required owners only when an empty SQLite pivot has no rows to backfill. */
async function reconcileEmptySqlitePivots(sql: SqlHelpers): Promise<void> {
  if (!sql.isSqlite)
    return

  for (const [table, column] of [
    ['taggable_models', 'taggable_id'],
    ['categorizable_models', 'categorizable_id'],
  ]) {
    const columns = await db.unsafe(`PRAGMA table_info(${table})`).execute() as Array<{ name: string }>
    if (columns.some(existing => existing.name === column))
      continue

    const rows = await db.unsafe(`SELECT 1 FROM ${table} LIMIT 1`).execute()
    if (rows.length > 0)
      throw new Error(`Cannot infer ${table}.${column} for existing rows. Restore the owner IDs from an authoritative backup or repair the pivot explicitly, then rerun migrate.`)

    try {
      // No default owner is legitimate. SQLite checks this NOT NULL addition
      // atomically, so an intervening insert cannot turn into a guessed owner.
      await db.unsafe(`ALTER TABLE ${table} ADD COLUMN ${column} ${sql.bigInteger} NOT NULL`).execute()
    }
    catch (error) {
      if (!isDuplicateColumnError(error))
        throw error
    }
  }
}

/**
 * Create the polymorphic trait tables. Idempotent (`IF NOT EXISTS`), so it's
 * safe to run on every `buddy migrate`.
 *
 * Runs AFTER the model migrations for the same reason the notification and
 * RBAC guarantees do: an app model that legitimately owns one of these table
 * names must stay authoritative, and pre-creating the table would suppress
 * its generated migration.
 */
export async function migrateTraitTables(options: { verbose?: boolean } = {}): Promise<{ success: boolean, error?: string }> {
  const dbDriver = resolvedDatabaseDriver()
  const sql = sqlHelpers(dbDriver)

  if (options.verbose)
    log.info(`Creating polymorphic trait tables for ${dbDriver}...`)

  try {
    for (const statement of messagingTableSql(sql))
      await db.unsafe(statement).execute()

    if (options.verbose) log.info('Creating commentables table...')
    await db.unsafe(commentablesTableSql(sql)).execute()

    if (options.verbose) log.info('Creating taggables table...')
    await db.unsafe(taggablesTableSql(sql)).execute()

    if (options.verbose) log.info('Creating categorizables table...')
    await db.unsafe(categorizablesTableSql(sql)).execute()

    if (options.verbose) log.info('Creating commentable_upvotes table...')
    await db.unsafe(commentableUpvotesTableSql(sql)).execute()

    if (options.verbose) log.info('Creating taggable_models pivot...')
    await db.unsafe(taggableModelsTableSql(sql)).execute()

    if (options.verbose) log.info('Creating categorizable_models pivot...')
    await db.unsafe(categorizableModelsTableSql(sql)).execute()

    if (options.verbose) log.info('Creating model_audits table...')
    await db.unsafe(modelAuditsTableSql(sql)).execute()

    if (options.verbose) log.info('Creating activities table...')
    const { tableExists } = await import('./table-exists')
    const withUserFk = dialectCapabilities(dbDriver).supportsForeignKeys && await tableExists('users')
    await db.unsafe(activitiesTableSql(sql, { withUserFk })).execute()

    // One `<table>_likes` per model that sets `likeable`. Model discovery can
    // fail in environments without an app (a bare framework test run), which
    // must not take the fixed tables down with it.
    try {
      for (const { table, foreignKey } of await likeableTargets()) {
        if (options.verbose) log.info(`Creating ${table} table...`)
        await db.unsafe(likesTableSql(sql, table, foreignKey)).execute()
      }
    }
    catch (error) {
      log.debug(`[trait-tables] Skipped likeable tables: ${error instanceof Error ? error.message : String(error)}`)
    }

    // `CREATE TABLE IF NOT EXISTS` guarantees a table by that NAME, not a
    // table with these columns. A database whose `categorizables` predates the
    // owner-scoping column keeps its old shape, the create is skipped in
    // silence, and the unique index below then fails with "no such column:
    // categorizable_id" on every single migrate. Reconcile before indexing.
    for (const { table, column, definition, ifTableExists } of traitTableColumnGuarantees(sql)) {
      try {
        await db.unsafe(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).execute()
        if (options.verbose) log.info(`Added missing ${table}.${column}`)
      }
      catch (error) {
        // Already present is the ordinary outcome; anything else is real.
        if (isDuplicateColumnError(error))
          continue
        if (ifTableExists && isMissingTableError(error))
          continue

        throw error
      }
    }

    await reconcileEmptySqlitePivots(sql)

    for (const statement of traitTableIndexSql()) {
      try {
        await db.unsafe(indexSqlForDialect(statement, dbDriver)).execute()
      }
      catch (error) {
        // A pre-existing index is the expected outcome on MySQL replays.
        // Anything else is a real failure and must surface.
        if (!isDuplicateIndexError(error))
          throw error
      }
    }

    // Indexes on a model's table, applied when the app has that model.
    for (const statement of modelTableIndexSql()) {
      try {
        await db.unsafe(indexSqlForDialect(statement, dbDriver)).execute()
      }
      catch (error) {
        if (!isDuplicateIndexError(error) && !isMissingTableError(error))
          throw error
      }
    }

    if (options.verbose) log.success('Polymorphic trait tables created')
    return { success: true }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.error(`Failed to create polymorphic trait tables: ${message}`)
    return { success: false, error: message }
  }
}
