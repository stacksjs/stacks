/**
 * @stacksjs/database
 *
 * Database module powered by bun-query-builder.
 * Provides database initialization, driver configuration, migrations,
 * seeding, and a fluent query builder interface.
 *
 * @example
 * ```ts
 * import { Database, db, createSqliteDatabase } from '@stacksjs/database'
 *
 * // Use the default db instance (configured from environment)
 * const users = await db.selectFrom('users').where('active', '=', true).get()
 *
 * // Or create a custom database instance
 * const customDb = new Database({
 *   driver: 'postgres',
 *   connection: {
 *     database: 'myapp',
 *     host: 'localhost',
 *     port: 5432,
 *     username: 'postgres',
 *     password: 'secret'
 *   }
 * })
 *
 * // Helper functions for quick setup
 * const sqliteDb = createSqliteDatabase('database/app.sqlite')
 * ```
 */

// Database initialization and management
export {
  Database,
  createDatabase,
  createMysqlDatabase,
  createPostgresDatabase,
  createSqliteDatabase,
  createTursoDatabase,
} from './database'

export type {
  DatabaseConnectionConfig,
  DatabaseOptions,
} from './database'

// Driver configuration
export {
  detectDriver,
  driverDefaults,
  getConfigFromEnv,
  getConnectionString,
  mergeWithDefaults,
  validateDriverConfig,
} from './driver-config'

export type {
  DatabaseConnections,
  DynamoDbConfig,
  FullDatabaseConfig,
  MysqlConfig,
  PostgresConfig,
  SqliteConfig,
  TursoConfig,
} from './driver-config'

/**
 * Augmentation target for named database connections from `config/database.ts`.
 * Populated via `storage/framework/types/registries.d.ts` with zero codegen so
 * `db.connection(...)` and `Schema.connection(...)` reject unknown connection names.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface KnownDatabaseConnections {}

/** Narrowed union of configured database connection names, or `string` when unaugmented. */
export type DatabaseConnectionName = keyof KnownDatabaseConnections extends never
  ? string
  : keyof KnownDatabaseConnections & string

/**
 * Zero-codegen augmentation target derived directly from `defineModel()`
 * definitions via `storage/framework/types/models.d.ts`. Merged ahead of
 * `DatabaseSchema` so edits to a model's attributes narrow `db.selectFrom`
 * and writes immediately without running `buddy generate:db-types`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface ModelSchema {}

/**
 * Augmentation target: every application table and its column shape.
 *
 * Declared in the package entry so `declare module '@stacksjs/database'`
 * merges reliably into `TableName`, `RowOf`, and `WriteOf`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface DatabaseSchema {}

// Core database utilities and default instance
export type { FrameworkSchema } from './framework-schema'
export * from './utils'
export * from './destructive-commands'
export * from './pretend'
export * from './slow-query'
export * from './outbox'
export * from './rollback'
export * from './schema-dump'
export * from './row-lock'
export * from './named-connections'
export * from './sqlite-backup-verify'
export * from './sqlite-pragmas'


// Types (compatibility layer for Kysely types)
export * from './types'

// Migrations
export * from './migrations'
export * from './blueprint'
export * from './schema'
export * from './ts-migrations'
export * from './ts-model-emitter'
// CLI-only migration corpus verifier lives at `@stacksjs/database/model-verify`
// so importing `@stacksjs/database` never pulls `acorn` into runtime or desktop
// bundles (stacksjs/stacks#3763).
export type { ModelMigrationVerificationReport } from './model-verify'
export { Column } from './column'
export { Table } from './table'

// Renames the framework made to its own default models, carried into databases
// and snapshots that predate them (stacksjs/stacks#2382).
export * from './framework-renames'

// Query logger DI hook (router calls setQueryTracker on init)
export { setQueryTracker, logQuery } from './query-logger'

// Zero-downtime migration helpers
export { addColumnSafely, backfillInBatches, renameColumnSafely } from './safe-migrations'

// Affected-row counts. Read every write result through this: each driver spells
// the count differently and the hand-rolled readers were wrong on two of three.
export { matchedRows, mutationCount } from './affected-rows'

// Seeding
export * from './seeder'

// Driver utilities
export * from './drivers'

// Custom migrations (jobs, errors, etc.)
export * from './custom'

// Auth tables migration
export * from './auth-tables'

// Bringing an existing database's timestamp defaults up to UTC, which
// `CREATE TABLE IF NOT EXISTS` cannot do on its own
export * from './utc-defaults'

// uuid column guarantee for `useUuid` models (stacksjs/status#1 Phase 9)
export * from './uuid-columns'
export * from './billable-columns'

// Schema-diff guards so trait-managed columns aren't proposed for dropping (stacksjs/stacks#2075)
export * from './held-back-changes'
export * from './managed-columns'

// Foreign keys a model gets from `belongsTo` rather than from `attributes`
export * from './relation-columns'

// Newsletter list tables for apps without the framework models (stacksjs/stacks#3543)
export { defaultListMemberships, migrateNewsletterTables } from './newsletter-tables'

// Notification tables migration (stacksjs/stacks#1937)
export { ensureNotificationForeignKeys, migrateNotificationTables } from './notification-tables'
export { migrateWebhookTables, WEBHOOK_TABLES } from './webhook-tables'
export { sealTwoFactorSecrets } from './two-factor-secrets'
export type { SealTwoFactorSecretsResult } from './two-factor-secrets'

// RBAC tables migration (stacksjs/stacks#1941 Phase A)
export { ensureUserRolesScopeKey, migrateRbacTables } from './rbac-tables'

// Framework feature tables migration (remember_tokens, workflows, outbox, holds, refunds, settings, cache)
export * from './feature-tables'

// Polymorphic trait tables (commentables/taggables/categorizables/upvotes).
// Exported wholesale like auth-tables: the pure DDL builders are how tests and
// tooling stand up the same schema `buddy migrate` creates.
export * from './trait-tables'
export * from './audit-chain'

// MySQL TIMESTAMP -> DATETIME guarantee for framework tables
export * from './datetime-columns'

// Dialect capability table — the single source of truth for what each
// dialect speaks (wire protocol) and what it accepts (DDL features).
export * from './dialect'

// Read replica routing policy (auto-route opt-in, transaction and
// read-your-writes carve-outs, replica selection).
export * from './replicas'

// TLS to a MySQL or Postgres server, and the compliance profile's rule for it (stacksjs/stacks#3616).
export * from './tls'

// DDL capability audit — catches a corpus that is valid SQL for the target's
// wire protocol but uses a feature the engine does not implement (foreign
// keys and AUTO_INCREMENT on a sharded engine).
export * from './ddl-constraints'

// VSchema derivation — turns the model relationship graph into a Vitess
// keyspace topology, co-locating child tables with their parents so joins
// between them do not scatter across shards.
export * from './erd'
export * from './vschema'

// SQL dialect helpers & connection defaults
export * from './sql-helpers'
export * from './execute-sql'
export * from './table-exists'
export * from './defaults'

// Dialect classification for the committed migration corpus, so a corpus
// emitted for one database fails loudly before a single statement runs.
export * from './migration-dialect'
export * from './migration-path'

// Ledger drift audit (stacksjs/stacks#2203) — compare the corpus on disk, the
// `migrations` table, and the live schema, because regeneration renumbers files
// and the ledger keys on the filename.
export * from './migration-ledger'
export * from './schema-align'
export * from './hand-written-migrations'
// Generated names never reuse one a ledger or the corpus's history holds.
export * from './migration-names'
export { comparableIndexKey, postgresIndexStatement } from './index-shape'

// Model resolution for the generator: userland + framework defaults, flattened
// because bun-query-builder's loadModels reads only the top level of a dir.
export * from './model-sources'
export * from './package-migrations'
export * from './package-models'
export * from './shadowed-models'

// Database bootstrap: probe the target, and create it over a maintenance
// connection we open ourselves rather than through bun-query-builder, whose
// connection string is rebuilt from process.env and cannot be redirected.
export * from './ensure-database'

// Foreign-key audit (stacksjs/stacks#1916) — compare declared
// `belongsTo` relationships against live FKs.
export { auditForeignKeys, classifyDeclaredFKs, findFkOrphans, fkKey, getDeclaredFKs, getLiveFKs, getLiveTables } from './fk-audit'
export { assumeRouteTables, frameworkRouteAdmission, migratedTables } from './framework-route-admission'

// Schema drift audit — compare live column types against what the models
// declare. `migrate` only tracks which files have run, so a database built from
// a wrong migration set reports "up to date" forever while its columns differ.
export { auditSchemaDrift, formatSchemaDrift } from './schema-drift'
export { describeIgnoreRule, findIgnoredMigrations, formatIgnoredMigrations, trackIgnoredGeneratedMigrations, trackIgnoredSchemaDump } from './ignored-migrations'
export type { SchemaDriftColumn, SchemaDriftReport } from './schema-drift'
export type { DeclaredFK, FkAuditResult, FkOrphan, FkOrphanReport, LiveFK } from './fk-audit'

// Unique-index drift audit (stacksjs/stacks#1952) — compare declared
// `unique: true` attributes / indexes against live UNIQUE indexes.
export { auditUniqueIndexes, getDeclaredUniques, getLiveUniqueIndexes } from './unique-audit'
export type { DeclaredUnique, LiveUniqueIndex, UniqueAuditResult } from './unique-audit'

// Transaction context: AsyncLocalStorage-based scope so side-effect
// emitters (queue dispatch, mailer send) can buffer themselves
// until the surrounding `db.transaction(...)` commits
// (stacksjs/stacks#1882).
export {
  __flushAfterCommitNow,
  __pendingAfterCommitCount,
  enqueueAfterCommit,
  enqueueAfterTransaction,
  isInTransaction,
  runInTransactionScope,
} from './transaction-context'

// Re-export bun-query-builder functions and types
export {
  createQueryBuilder,
  setConfig,
} from '@stacksjs/query-builder'

export type {
  QueryBuilder,
  QueryBuilderConfig,
  Seeder as QueryBuilderSeeder,
  SupportedDialect,
} from '@stacksjs/query-builder'

// DynamoDB entity-centric API
export {
  createDynamo,
  dynamo,
  EntityQueryBuilder,
  generateKeyPattern,
  parseKeyPattern,
  buildKey,
  marshall,
  unmarshall,
} from './drivers/dynamodb'

export type {
  DynamoConnectionConfig,
  SingleTableEntityMapping,
  SortKeyBuilder,
  BatchWriteOperation,
  TransactWriteOperation,
  QueryResult,
} from './drivers/dynamodb'

export * from './row-lease'
export * from './errors'
export * from './tenant-scope'
export { readCommittedTransactionOptions, sqliteWriteOptions } from './transaction-options'

// Root `@stacksjs/database` already loads `@stacksjs/query-builder` for
// migrations and schema tooling, so push env defaults and query hooks once on
// root import for callers that inspect `bun-query-builder`'s global config
// directly. Request-time callers on `@stacksjs/database/runtime` skip this
// until the first query or explicit config call.
import { ensureQueryBuilderBootstrapped } from './utils'

ensureQueryBuilderBootstrapped()
