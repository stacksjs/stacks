/**
 * Database Migrations using bun-query-builder
 *
 * This module provides migration functionality for the stacks framework
 * powered by bun-query-builder.
 */

import type { GenerationFileGuard } from '@stacksjs/path'
import type { UnsafeRowsResult } from './utils'
import type { Result } from '@stacksjs/error-handling'
import type { IndexShape } from './index-shape'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { isPackageMigration, stagePackageMigrations } from './package-migrations'
import { nextFreeMigrationOrdinal, nextMigrationOrdinal, reservedMigrationOrdinals, retiredMigrationNames } from './migration-names'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { log as _log } from '@stacksjs/logging'

// Defensive log wrapper to handle cases where log methods might not be initialized.
// Without `error` here, the catch block at runDatabaseMigration() throws
// "log.error is not a function", which masked the underlying migration error
// in the dev-server output.
const log = {
  info: (...args: unknown[]) => typeof _log?.info === 'function' ? (_log.info as (...a: unknown[]) => void)(...args) : console.log(...args),
  success: (msg: string) => typeof _log?.success === 'function' ? _log.success(msg) : console.log(msg),
  warn: (msg: string) => typeof _log?.warn === 'function' ? _log.warn(msg) : console.warn(msg),
  error: (...args: unknown[]) => typeof _log?.error === 'function' ? (_log.error as (...a: unknown[]) => void)(...args) : console.error(...args),
  debug: (...args: unknown[]) => typeof _log?.debug === 'function' ? (_log.debug as (...a: unknown[]) => void)(...args) : console.debug(...args),
}
import { err, handleError, ok } from '@stacksjs/error-handling'
import { path } from '@stacksjs/path'
import { defaultModelsPath } from './seeder'
import type { MigrationOperation, MigrationPlan } from '@stacksjs/query-builder'
import {
  createQueryBuilder,
  executeMigrationWithReport as qbExecuteMigrationWithReport,
  generateDiffOperations,
  generateMigration as qbGenerateMigration,
  resetDatabase as qbResetDatabase,
  config as qbConfig,
  saveMigrationSnapshot,
  setConfig,
} from '@stacksjs/query-builder'
import { db, ensureDatabaseConfigLoaded, qbMigrationDir, qbSnapshotDir, resetDatabaseConnection, resolvedDatabaseConfig } from './utils'
import {
  classifyConnectionError,
  createDatabase,
  describeTarget,
  manualCreateHint,
  probeTargetDatabase,
  resolveConnectionTarget,
} from './ensure-database'
import { appModelTables, cleanupModelStaging, declaredModelTables, outOfScopeRelationMessage, resolveModelSources } from './model-sources'
import type { DatabaseRenameResult, FrameworkRename, RenameSqlRunner } from './framework-renames'
import { applicableFrameworkRenames, applyFrameworkRenamesToDatabase, applyFrameworkRenamesToPlan } from './framework-renames'
import { findShadowedColumnDrops, shadowDropsAllowed, shadowedDropMessage } from './shadowed-models'
import { describeHeldBackChange, holdBackDestructiveChanges, planKeepingHeldBackChanges } from './held-back-changes'
import { frameworkManagedColumns, withoutManagedColumnDrops, withoutManagedColumnDropSql } from './managed-columns'
import { acquireLibsqlMigrationLock, acquireMigrationLock } from './migration-lock'
import { resolveMigrationLockTimeoutMs } from './migration-lock-timeout'
import type { CorpusGate } from './migration-ledger'
import { auditMissingTables } from './migration-ledger'
import { relativeMigrationDirectory, resolveMigrationDirectory } from './migration-path'
import { resolveDatabaseTls } from './tls'
import { migrateNewsletterTables } from './newsletter-tables'
import { ensureNotificationForeignKeys, migrateNotificationTables, notificationTablePreflight } from './notification-tables'
import { traitTableNames, traitTablePrerequisiteSql } from './trait-tables'
import { dropRemainingTables } from './drop-remaining-tables'
import { migrateWebhookTables } from './webhook-tables'
import { appOwnedAuthTables } from './auth-tables'
import { normalizeDatabaseError } from './errors'
import {
  guardPostgresEnumTypes,
  idempotentSql,
  normalizePostgresMigrationSql,
  orderPostgresColumnTypeChanges,
  RUNTIME_OWNED_TABLES,
  runtimeOwnedTables,
  statementReferencesTable,
  statementTable,
  withoutGatedStatements,
  withoutProtectedTableDropSql,
  withoutRuntimeOwnedTableSql,
} from './migration-sql-transforms'

export {
  guardPostgresEnumTypes,
  idempotentSql,
  normalizePostgresMigrationSql,
  orderPostgresColumnTypeChanges,
  RUNTIME_OWNED_TABLES,
  runtimeOwnedTables,
  statementReferencesTable,
  statementTable,
  withoutGatedStatements,
  withoutProtectedTableDropSql,
  withoutRuntimeOwnedTableSql,
}
import { migrateFrameworkFeatureTables } from './feature-tables'
import { ensureMigrationBatchColumn, getAppliedMigrations, getLastMigrationBatch, recordMigrationBatch } from './rollback'
import { schemaDumpMigrations } from './compiled-migrations'
import { findSchemaDumpPath, loadSchemaDump } from './schema-dump'
import { enumTypesCreatedBy, guardedBlockStatements, SQL_IDENTIFIER, sqlStatementsOf } from './sql-statements'
import { indexShape } from './index-shape'
import { corpusUniqueIndexes, doublePrefixedIndexRenames, hasIndex, normalizeDoublePrefixedIndexes, restorableMissingUniqueIndexes, restoreDroppedUniqueIndexes, uniqueIndexIsRestorable } from './declared-unique-indexes'
import { ensureUuidColumns } from './uuid-columns'
import { sqlHelpers } from './sql-helpers'
import { GENERATED_MIGRATION_MARKER, isGeneratedMigration } from './generated-migration-marker'
import { trackIgnoredGeneratedMigrations } from './ignored-migrations'
import { modelDatabaseExtensionStatements } from './model-extensions'
import { assertDestructiveCommandAllowed, assertSafeMigrationSql, DestructiveCommandProhibitedError, isDestructiveCommandsProhibited } from './destructive-commands'
import { normalizeSchemaDialect } from './schema'
import { shouldEmitTypeScriptMigrations } from './migration-format'
import { emitTypeScriptCreateTableMigration } from './ts-model-emitter'
import { compileTypeScriptMigrationSql, executeTypeScriptMigration, isMigrationFile, isTypeScriptMigrationFile } from './ts-migrations'

export { enumTypesCreatedBy, sqlStatementsOf } from './sql-statements'

import { isLibsqlDriver, isVitessSharded, toSqlIntrospectionDialect } from './dialect'

/**
 * The database the runner migrates: exactly the one the app serves from.
 *
 * This used to be built here from `DB_*` alone, while the app's connection
 * comes from `config/database.ts`. Whenever the two disagreed the runner
 * migrated one database and the app read another: `database:
 * 'database/myapp.sqlite'` in config with nothing in `.env` was migrated into
 * `database/stacks.sqlite` and served from an empty file, and the only way out
 * was setting `DB_DATABASE_PATH` by hand to match. Now both read
 * `resolvedDatabaseConfig()`, which is the config merged over the environment.
 * Every async entry point below awaits `ensureDatabaseConfigLoaded()` first,
 * so the app's config has landed before anything reads this.
 */
const dbConfig = {
  get default(): string {
    return resolvedDatabaseConfig().driver
  },
  get connections(): ReturnType<typeof resolvedDatabaseConfig>['connections'] & { turso: { url?: string, authToken?: string } } {
    const { connections } = resolvedDatabaseConfig()
    return { ...connections, turso: connections.turso ?? { url: '', authToken: '' } }
  },
}

/** How long a migration waits for a Postgres table lock, in milliseconds. 0 is no limit. */
function migrationLockTimeoutMs(): number {
  return resolveMigrationLockTimeoutMs(resolvedDatabaseConfig().safety?.lockTimeoutMs, process.env.DB_MIGRATE_LOCK_TIMEOUT_MS)
}

/** Whether the configured database is SQLite on a libSQL server rather than a file. */
function usesLibsql(): boolean {
  return isLibsqlDriver(getDriver())
}

function sqliteDatabasePath(): string {
  const configured = dbConfig.connections.sqlite.database || 'stacks.db'
  return isAbsolute(configured) ? configured : join(process.cwd(), configured)
}

function getDriver(): string {
  return generationDialect ?? attachedDriver()
}

/** The driver of the connection this process is attached to. */
function attachedDriver(): string {
  return dbConfig.default || 'sqlite'
}

/** The dialects whose migrations can be generated, as `--dialect` spells them. */
export const MIGRATION_DIALECTS = ['sqlite', 'mysql', 'singlestore', 'vitess', 'postgres'] as const
export type GenerationDialect = typeof MIGRATION_DIALECTS[number]

/**
 * The dialect a `generateMigrations({ dialect })` run is generating for, when
 * it is not the attached connection's.
 *
 * Generating needs only the models and that dialect's snapshot and corpus, not
 * a database of that dialect, so an app that develops on SQLite can keep its
 * Postgres corpus current without running Postgres (stacksjs/stacks#2949).
 */
let generationDialect: GenerationDialect | undefined

/**
 * Narrow `DB_CONNECTION` to a SQL dialect the migration runner and
 * bun-query-builder can actually execute against. Previously this
 * silently fell back to `'sqlite'` for any unrecognized driver —
 * including `'dynamodb'`, which was advertised in env types and config
 * validators but has no working SQL path. Result: `DB_CONNECTION=dynamodb`
 * would silently run SQLite migrations against a non-existent file
 * (stacksjs/stacks#1876 D-4).
 *
 * Now: throw with a clear pointer. Apps that genuinely want DynamoDB
 * should use the entity-style `dynamo.entity(...)` API directly
 * instead of the SQL ORM/migration path.
 */
function getDialect(): 'sqlite' | 'mysql' | 'vitess' | 'postgres' {
  const driver = getDriver()
  if (driver === 'sqlite' || driver === 'mysql' || driver === 'vitess' || driver === 'postgres') return driver
  // Turso / libSQL is SQLite's SQL behind a server: the SQLite corpus, DDL
  // and preprocessing all apply. What differs is that there is no file, which
  // the few places that open one check through `usesLibsql()`.
  if (driver === 'turso') return 'sqlite'
  // SingleStore is MySQL wire-compatible, so all of the internal migration
  // plumbing that needs a concrete engine (connection ports, admin database,
  // DROP TABLE) treats it as MySQL. DDL *generation* is different — it must
  // use the real 'singlestore' dialect so bun-query-builder's SingleStore
  // driver drops foreign keys (which SingleStore rejects). See getQbDialect.
  if (driver === 'singlestore') return 'mysql'

  if (driver === 'dynamodb') {
    throw new Error(
      '[database] DB_CONNECTION=dynamodb is not compatible with the SQL migration runner. '
      + 'DynamoDB has no schema-migration concept - use the entity-style `dynamo.entity(...)` '
      + 'API from @stacksjs/database directly. To run SQL migrations, set DB_CONNECTION to one of: sqlite, turso, mysql, singlestore, vitess, postgres.',
    )
  }

  throw new Error(
    `[database] Unknown DB_CONNECTION "${driver}". Allowed values: sqlite, turso, mysql, singlestore, vitess, postgres, dynamodb.`,
  )
}

/**
 * The dialect handed to bun-query-builder's DDL generator. Identical to
 * `getDialect()` except SingleStore is preserved (not collapsed to MySQL) so
 * bqb selects its SingleStore driver — which drops foreign-key constraints
 * (unsupported by SingleStore) and can emit distributed-table clauses.
 */
function getQbDialect(): 'sqlite' | 'mysql' | 'singlestore' | 'vitess' | 'postgres' {
  return getDriver() === 'singlestore' ? 'singlestore' : getDialect()
}

function migrationDirectory(dialect: string = getQbDialect()): string {
  const committed = resolveMigrationDirectory(dialect, {
    configured: qbMigrationDir(),
    snapshotDir: qbSnapshotDir(),
  })
  // During a run, the corpus being run is the staged copy (see `stageRunCorpus`).
  return runCorpus && committed === runCorpus.committed ? runCorpus.staged : committed
}

/**
 * The copy of the corpus a `runDatabaseMigration` executes, while it runs.
 *
 * Applying migrations adapts them to the connected database first: Postgres
 * makes ALTERs idempotent, SQLite drops what it cannot run, quarantines mixed
 * files and strips statements for gated features. That used to happen to the
 * committed files, so one `buddy migrate` against a Postgres development
 * database rewrote a SQLite app's tracked migrations into
 * `ADD COLUMN IF NOT EXISTS`, which SQLite cannot parse, and the deploy that
 * shipped them stopped migrating (stacksjs/stacks#2929). The run works on a
 * copy instead, and the committed corpus is never written. The ledger records
 * filenames, which the copy keeps.
 */
let runCorpus: { committed: string, staged: string } | undefined

/** Copy the corpus `dialect` runs into a private directory and run from it. */
function stageRunCorpus(dialect: string): { committed: string, staged: string } {
  const committed = migrationDirectory(dialect)
  const staged = join(path.frameworkRuntimePath(), 'migrations', `run-${process.pid}-${Date.now()}`)
  mkdirSync(staged, { recursive: true })
  for (const file of listCorpusEntries(committed))
    writeFileSync(join(staged, file), readFileSync(join(committed, file)))
  runCorpus = { committed, staged }
  return runCorpus
}

/** Drop the staged copy and point the corpus back at the committed files. */
function releaseRunCorpus(run: { staged: string } | undefined): void {
  if (!run)
    return

  if (runCorpus?.staged === run.staged)
    runCorpus = undefined

  try {
    rmSync(run.staged, { recursive: true, force: true })
  }
  catch { /* a leftover copy under storage/framework/runtime is harmless */ }
}

/** The files a corpus holds: migrations, and any left quarantined by an older run. */
function listCorpusEntries(dir: string): string[] {
  try {
    return readdirSync(dir).filter(file => file.endsWith('.sql') || file.endsWith('.sql.unsupported'))
  }
  catch {
    return []
  }
}

/**
 * Configure bun-query-builder with stacks database settings
 */
/** The corpus `buddy migrate` runs for the configured connection. */
export async function activeMigrationDirectory(): Promise<string> {
  await ensureDatabaseConfigLoaded()
  return migrationDirectory(getDialect())
}

function configureQueryBuilder(
  targetDialect: 'sqlite' | 'mysql' | 'singlestore' | 'vitess' | 'postgres' = getQbDialect(),
  vitessSharded?: boolean,
): void {
  // A union of the per-dialect connection shapes - sqlite has `{ database,
  // prefix }`, mysql has `{ name, host, username, … }` - and this builder
  // reads across all of them on purpose, falling back field by field. Named as
  // what it reads rather than narrowed to one dialect, which would be wrong
  // for the others.
  const connectionConfig = dbConfig.connections[targetDialect] as {
    name?: string
    database?: string
    host?: string
    port?: number
    username?: string
    password?: string
    prefix?: string
    sharded?: boolean
  } | undefined

  // Turso: the sqlite dialect on a libSQL connection. Named on every call -
  // with `undefined` when absent - because `setConfig` merges this section.
  const libsql = targetDialect === 'sqlite' && usesLibsql()
    ? { url: dbConfig.connections.turso.url || undefined, authToken: dbConfig.connections.turso.authToken || undefined }
    : { url: undefined, authToken: undefined }
  if (targetDialect === 'sqlite' && usesLibsql() && !libsql.url)
    throw new Error('[database] DB_CONNECTION=turso needs TURSO_DATABASE_URL (libsql://<db>-<org>.turso.io, or http://127.0.0.1:8080 for `turso dev`).')

  // The app connection's TLS rule, refusal included (stacksjs/stacks#3616):
  // migrations reach the same server with the same credentials.
  const host = connectionConfig?.host || 'localhost'
  const tls = resolveDatabaseTls({ driver: targetDialect, host })
  if (tls.refusal)
    throw new Error(tls.refusal)

  // Sent as every connection opens, because a migration runs over a pool and
  // `SET` would reach only one of its connections. Named on every call, as
  // `libsql` is.
  const session = { sessionParameters: targetDialect === 'postgres' ? { lock_timeout: migrationLockTimeoutMs() } : undefined }

  setConfig({
    dialect: targetDialect,
    vitess: {
      sharded: isVitessSharded(vitessSharded ?? connectionConfig?.sharded),
    },
    // bun-query-builder defaults to `verbose: true`, which dumps an
    // unconditional wall of `-- Comparing with stored snapshot`,
    // `-- Found N script files`, `-- Migrations table ready` etc. to
    // stdout on every `buddy migrate` (including no-op re-runs). Stacks
    // surfaces its own progress via the buddy CLI's intro/outro pair,
    // so silence the library chatter by default. Users can flip this
    // back via `setConfig({ verbose: true })` from their own config or
    // by exporting `STACKS_QB_VERBOSE=1` (intentionally not wired yet —
    // add it if a real debugging need shows up).
    verbose: false,
    // Keep the model snapshot with the rest of the generated framework state.
    // The library defaults to `.qb` at the project root, which puts a
    // dot-directory in every Stacks app holding something the app never chose
    // to place there. `storage/framework` is where generated framework state
    // already lives, so it belongs there.
    snapshotDir: qbSnapshotDir(),
    migrationDir: relativeMigrationDirectory(migrationDirectory(targetDialect)),
    database: {
      database: connectionConfig?.name || connectionConfig?.database || 'stacks',
      host,
      ssl: tls.ssl,
      port: connectionConfig?.port || (targetDialect === 'postgres' ? 5432 : targetDialect === 'vitess' ? 15306 : targetDialect === 'mysql' || targetDialect === 'singlestore' ? 3306 : 0),
      username: connectionConfig?.username || '',
      password: connectionConfig?.password || '',
      ...libsql,
      ...session,
    },
  })

  // Reset the connection to ensure the new config is used
  resetDatabaseConnection()
}

export function prepareMigrationModelsDir(): {
  modelsDir: string
  sources: ReturnType<typeof resolveModelSources>
  skip: boolean
  /**
   * Tables owned by framework default models that are out of scope. Reported to
   * the user, so it stays limited to the models — see {@link protectedTables}
   * for what actually suppresses a drop.
   */
  excludedTables: string[]
  /**
   * Every table the generator has no authority to drop.
   *
   * {@link excludedTables} plus the polymorphic trait tables. The trait tables
   * need saying separately because `declaredTableName` reads a model's OWN
   * table and nothing else: the framework's `Post` declares `taggable_models`
   * and `categorizable_models` as `belongsToMany` pivots, so when `Post` leaves
   * scope those two enter the diff as tables the app deleted, while the models
   * exclusion set never hears about them (stacksjs/stacks#2255).
   *
   * They would be dropped and then recreated empty by `migrateTraitTables()` in
   * the same `buddy migrate` — data loss with no schema change to show for it.
   */
  protectedTables: string[]
} {
  const sources = resolveModelSources()
  const excludedTables = sources?.excludedTables ?? []
  return {
    modelsDir: sources?.dir ?? path.userModelsPath(),
    sources,
    skip: !sources,
    excludedTables,
    protectedTables: [...new Set([...excludedTables, ...traitTableNames()])],
  }
}

async function generateFromMigrationModels(modelsDir: string, options: Parameters<typeof qbGenerateMigration>[1]): ReturnType<typeof qbGenerateMigration> {
  try {
    return await qbGenerateMigration(modelsDir, options)
  }
  finally {
    cleanupModelStaging(modelsDir)
  }
}

// SQL transform helpers (RUNTIME_OWNED_TABLES, withoutRuntimeOwnedTableSql,
// withoutProtectedTableDropSql, orderPostgresColumnTypeChanges,
// guardPostgresEnumTypes) live in `./migration-sql-transforms`.

export interface PreprocessSqliteOptions {
  /** Ordered TypeScript migrations selected for this run after feature gating. */
  typeScriptFiles?: readonly string[]
  /** Recheck an SQL chunk against the live schema after a TypeScript migration. */
  columnFiles?: readonly string[]
  /**
   * The schema to consult instead of opening the SQLite file.
   *
   * For Turso there is no file: the caller passes an in-memory replica of the
   * server's schema and ledger (see `loadLibsqlSchemaMirror`). Left
   * `undefined`, the configured file is opened as before.
   */
  schema?: import('bun:sqlite').Database | null
  /**
   * Receives the ledger changes instead of having them written to the file:
   * files to record as executed, and files to un-record so they replay.
   */
  recordMigrations?: (record: string[], replay: string[]) => void
}

export function preprocessSqliteMigrations(options: PreprocessSqliteOptions = {}): Array<{ original: string, hidden: string, feature: string }> {
  const migrationsDir = migrationDirectory('sqlite')
  /*
   * Files moved aside because SQLite cannot execute part of them.
   *
   * Returned rather than handled here so the caller can put them back through
   * the same `restoreHiddenMigrations` path the feature gate already uses, and
   * so it can refuse to report success while any of them are still pending.
   */
  const quarantined: Array<{ original: string, hidden: string, feature: string }> = []
  /*
   * Put back anything a previous run left quarantined.
   *
   * The restore normally happens in `runDatabaseMigration`'s `finally`, but a
   * SIGKILL between the rename and that block would strand the file outside
   * the corpus - invisible, and silently absent from every later run. This
   * runs under the migration lock, so no other process is mid-rename.
   */
  try {
    const staleFiles = options.columnFiles ? [] : readdirSync(migrationsDir).filter(f => f.endsWith('.sql.unsupported'))

    for (const stale of staleFiles) {
      const original = join(migrationsDir, stale.slice(0, -'.unsupported'.length))

      try {
        if (!existsSync(original))
          renameSync(join(migrationsDir, stale), original)
        else
          unlinkSync(join(migrationsDir, stale))
      }
      catch { /* best effort: the sweep must never stop a migrate */ }
    }
  }
  catch { /* directory does not exist yet; handled below */ }

  let files: string[]

  try {
    const selected = options.columnFiles && new Set(options.columnFiles)
    files = readdirSync(migrationsDir).filter(f => f.endsWith('.sql') && (!selected || selected.has(f)))
  }
  catch {
    return quarantined // directory doesn't exist yet
  }

  // Track which migrations we drop so we can mark them executed in the
  // migrations table (otherwise the next generate run regenerates them).
  const droppedMigrations: string[] = []
  const skipMigration = (file: string, reason: string): void => {
    // Portable migration that doesn't apply to SQLite — file stays on
    // disk so it can run if the consumer ever switches to MySQL/Postgres.
    log.info(`Skipping migration on SQLite (${reason}): ${file}`)
    droppedMigrations.push(file)
  }
  /*
   * What to do with a file containing SQL that SQLite cannot execute.
   *
   * ALL unsupported: the historical behaviour, unchanged. The file is valid on
   * MySQL/Postgres, so it stays on disk and is only marked executed for SQLite
   * (stacksjs/stacks#1916).
   *
   * MIXED: quarantined. It used to fall straight through to the runner, which
   * handed SQLite an `ADD CONSTRAINT` and got `near "FOREIGN": syntax error`,
   * aborting the whole batch - so ONE bad file stopped every later migration
   * from applying (stacksjs/stacks#2477).
   *
   * Quarantine moves it aside so the rest of the corpus applies, and leaves it
   * PENDING. It is deliberately not run-the-supported-half-and-record: nothing
   * here executes SQL, so the only way to run half a file is to rewrite it, and
   * recording it afterwards would claim on a filename-keyed ledger that a
   * statement ran when it never did. A table without the foreign key its model
   * declares, asserted as complete, is worse than a failure that keeps saying so.
   */
  const partitionUnsupported = (
    file: string,
    filePath: string,
    statements: string[],
    pattern: RegExp,
    feature: string,
  ): 'skipped' | 'quarantined' | 'runnable' => {
    const unsupported = statements.filter(s => pattern.test(s))

    if (unsupported.length === statements.length) {
      skipMigration(file, `SQLite does not support ${feature}`)
      return 'skipped'
    }

    const hiddenPath = `${filePath}.unsupported`

    try {
      renameSync(filePath, hiddenPath)
    }
    catch (error) {
      // A read-only corpus. Fall through to the runner and let it fail loudly,
      // which is today's behaviour. Never mark it executed: the statements did
      // not run, and saying otherwise is permanent and undetectable.
      log.error(`[migration] Could not quarantine ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return 'runnable'
    }

    quarantined.push({ original: filePath, hidden: hiddenPath, feature })
    log.warn(
      `[migration] ${file} mixes ${unsupported.length} ${feature} statement(s) SQLite cannot run `
      + `with ${statements.length - unsupported.length} it can, so none of it was applied. `
      + `Split them into separate migrations, or run this app on MySQL/Postgres. `
      + `The rest of the corpus was applied.`,
    )
    return 'quarantined'
  }

  /**
   * A file this run must not execute, left on disk.
   *
   * It used to be deleted, on the reasoning that a duplicate or unreachable
   * file is dead weight. The corpus is tracked source, though, and nothing
   * here can tell a generated file from one a developer wrote: a hand-written
   * migration that no model describes reads as unreachable precisely because
   * it is the only record of that schema change (stacksjs/stacks#2234). The
   * deletions also landed staged-ready in a tracked directory, so a later
   * `git add -A` committed them unseen, and `buddy dev`'s auto-migrate runs
   * this sweep, which is how 248 tracked migrations disappeared during a dev
   * session.
   *
   * Recording it as executed is all the runner needed: it is skipped exactly
   * as before, and the file stays where its author put it.
   */
  const retireMigration = (file: string, reason: string): void => {
    log.info(`Not running no-op migration (${reason}): ${file}`)
    droppedMigrations.push(file)
  }

  // Unique-index files the old skip logic wrongly recorded as executed.
  // Their indexes never got created — deleting the row from the
  // migrations table makes the runner pick the file back up.
  const replayMigrations: string[] = []

  const addConstraintPattern = /^\s*ALTER\s+TABLE\s+.+\s+ADD\s+CONSTRAINT\s+/i
  const createTypePattern = /^\s*CREATE\s+TYPE\s+/i
  // Unique-index-only files, by name. These files MUST run on SQLite — the
  // dialect driver never renders inline UNIQUE in CREATE TABLE, so this index
  // is the only uniqueness enforcement (#1952). IF NOT EXISTS makes them
  // idempotent by name; SQLite accepts a unique index alongside an inline
  // constraint; a genuine SQLITE_CONSTRAINT failure means duplicate rows
  // already exist and must surface. Indexes a later `DROP INDEX` retired are
  // already filtered out (see declared-unique-indexes.ts).
  const uniqueIndexFiles = corpusUniqueIndexes(
    files.map(file => ({ file, content: readFileSync(join(migrationsDir, file), 'utf-8') })),
  )
  // Match ALTER TABLE ... DROP COLUMN — SQLite fails if the column doesn't exist
  const dropColumnPattern = /^\s*ALTER\s+TABLE\s+["']?(\w+)["']?\s+DROP\s+COLUMN\s+["']?(\w+)["']?\s*$/i
  // Match ALTER TABLE ... ADD COLUMN — the mirror case: SQLite fails with
  // "duplicate column name" if the column is already there. Postgres gets
  // `ADD COLUMN IF NOT EXISTS` from `makeMigrationsIdempotent`; SQLite has no
  // such syntax, so replay safety has to be decided here, against the schema.
  const addColumnPattern = /^\s*ALTER\s+TABLE\s+["']?(\w+)["']?\s+ADD\s+COLUMN\s+["'`]?(\w+)["'`]?/i
  // Match CREATE TABLE — used to detect when buddy regenerates a CREATE TABLE
  // migration for a table that already has an earlier create-table file.
  const createTablePattern = /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["']?(\w+)["']?/i

  // First pass: index every "create-<table>-table.sql" by table name. The
  // earliest (lowest-timestamp) wins. Anything later for the same table is
  // a duplicate from buddy regenerating migrations for an already-modeled
  // table — drop those instead of cluttering the directory.
  const createTableEarliest = new Map<string, string>()

  for (const file of files) {
    const m = file.match(/^\d+-create-(\w+)-table\.sql$/)
    if (!m || !m[1]) continue

    const tableName = m[1]
    const existing = createTableEarliest.get(tableName)
    if (!existing || file < existing) createTableEarliest.set(tableName, file)
  }

  const earlierCreateDefinesColumn = (migrationFile: string, table: string, column: string): boolean => {
    const createFile = createTableEarliest.get(table)
    if (!createFile || createFile >= migrationFile)
      return false

    try {
      const createContent = readFileSync(join(migrationsDir, createFile), 'utf8')
      const createStatement = sqlStatementsOf(createContent)
        .find(statement => statement.match(createTablePattern)?.[1] === table)
      if (!createStatement)
        return false

      const escapedColumn = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(`(?:^|[,(])\\s*["'\`]?${escapedColumn}["'\`]?\\s+`, 'i').test(createStatement)
    }
    catch {
      return false
    }
  }

  // Open SQLite DB to check column existence for DROP COLUMN migrations
  const sqliteDbPath = sqliteDatabasePath()
  const borrowedSchema = options.schema !== undefined
  let sqliteDb: import('bun:sqlite').Database | null = borrowedSchema ? options.schema ?? null : null

  if (!borrowedSchema && existsSync(sqliteDbPath)) {
    try {
      const { Database } = require('bun:sqlite')
      sqliteDb = new Database(sqliteDbPath, { readonly: true })
    }
    catch {
      // If we can't open the DB, we'll skip DROP COLUMN checks
    }
  }

  const migrationWasRecorded = (file: string): boolean => {
    if (!sqliteDb)
      return false

    try {
      return Boolean(
        (sqliteDb)
          .prepare('SELECT 1 FROM migrations WHERE migration = ? LIMIT 1')
          .get(file),
      )
    }
    catch {
      return false
    }
  }

  // A pending TypeScript migration may change the schema conditionally.
  // Decide later ADD/DROP operations from its actual result, without running
  // application migration code a second time just to predict that result.
  const firstPendingTs = options.typeScriptFiles?.find(file => !migrationWasRecorded(file))

  for (const file of files) {
    log.debug(`[migration] Running: ${file}`)
    const filePath = join(migrationsDir, file)
    const content = readFileSync(filePath, 'utf-8')
    const statements = sqlStatementsOf(content)

    if (statements.length === 0) continue

    // Self-heal databases the old skip logic poisoned: it recorded
    // unique-index files as executed without ever creating the index, so
    // `email: { unique: true }` etc. were never enforced. This is the one
    // intentional exception to recorded migration immutability: a missing
    // index proves that the historical record is false, so re-queue the file.
    //
    // Only an index that can still be put back: one whose table or column a
    // later migration removed is gone on purpose, and replaying it would fail
    // the whole batch instead of repairing anything.
    const declaredUniques = uniqueIndexFiles.get(file)

    if (sqliteDb && declaredUniques) {
      const liveDb = sqliteDb
      const missing = declaredUniques.filter(index =>
        !hasIndex(liveDb, index.name)
        && !hasIndex(liveDb, `${index.table}_${index.name}`)
        && uniqueIndexIsRestorable(liveDb, index),
      )

      if (missing.length > 0) {
        log.info(`Re-queueing unique-index migration (index missing from database): ${file}`)
        replayMigrations.push(file)
      }
      continue
    }

    // Migration files are append-only history. Once a file is recorded, its
    // SQL must not be deleted or rewritten merely because the live schema now
    // reflects it. The executor will not run it again, so preprocessing it can
    // only destroy the upgrade path for fresh databases and other dialects.
    if (migrationWasRecorded(file))
      continue

    // Drop duplicate CREATE TABLE migrations — keep only the earliest one
    // for each table. This handles the case where buddy regenerates a
    // create-table migration for a table that's already modeled. These
    // ARE genuinely dead — the table already exists, the file would
    // either no-op or error, and we don't want them in a future
    // MySQL/Postgres replay either. Safe to delete.
    const firstStatement = statements[0]
    const createTableMatch = firstStatement ? firstStatement.match(createTablePattern) : null

    if (createTableMatch && createTableMatch[1]) {
      const tableName = createTableMatch[1]
      const earliest = createTableEarliest.get(tableName)
      // Never the package's copy. Its ordinal is high, so it loses an
      // earliest-filename-wins comparison against anything the generator
      // emitted for the same table - and deleting it would take the package's
      // own schema with it.
      if (earliest && earliest !== file && !isPackageMigration(file)) {
        retireMigration(file, `duplicate create-table for "${tableName}" (kept ${earliest})`)
        continue
      }
    }

    // Skip files that only contain ALTER TABLE ADD CONSTRAINT.
    //
    // SQLite cannot execute this — FKs are inline on CREATE TABLE
    // (stacksjs/bun-query-builder#1019). But the file is perfectly
    // valid on MySQL/Postgres, so we KEEP IT ON DISK and just mark
    // it as executed in the migrations table for SQLite. A later
    // DB_CONNECTION flip can replay these files against the new
    // backend. (stacksjs/stacks#1916)
    if (statements.some(s => addConstraintPattern.test(s))) {
      const disposition = partitionUnsupported(
        file,
        filePath,
        statements,
        addConstraintPattern,
        'ALTER TABLE ADD CONSTRAINT',
      )
      if (disposition !== 'runnable')
        continue
    }

    // Skip files that only contain CREATE TYPE ... AS ENUM (Postgres enum
    // types). SQLite has no user-defined types — enum columns are plain
    // TEXT, with the allowed values enforced at the model/validation layer
    // — so `buddy generate:migrations`' enum-type "auto-misc" files are
    // dead on SQLite and their `CREATE TYPE` syntax otherwise dies a fresh
    // migrate with `near "TYPE": syntax error`. Same skip-and-keep policy
    // as ADD CONSTRAINT above: the file is valid on MySQL/Postgres, so
    // leave it on disk and just mark it executed for SQLite. (#1916)
    if (statements.some(s => createTypePattern.test(s))) {
      const disposition = partitionUnsupported(
        file,
        filePath,
        statements,
        createTypePattern,
        'CREATE TYPE (enum types)',
      )
      if (disposition !== 'runnable')
        continue
    }

    if (firstPendingTs && firstPendingTs.localeCompare(file) < 0)
      continue

    /*
     * An ALTER migration whose columns are already on the table.
     *
     * This happens whenever an ADD COLUMN file is applied but not recorded:
     * an earlier statement in the same file failed after this one landed, a
     * database was restored from a snapshot taken after the change, or the
     * column was applied by hand. SQLite has no `ADD COLUMN IF NOT EXISTS`,
     * so the replay dies with `duplicate column name` and takes the whole
     * migrate run with it — including every unrelated migration queued behind
     * it. The DROP COLUMN branch below already reconciles the opposite case
     * against the live schema; this is the same idea in the other direction.
     *
     * Skip-and-KEEP, never delete. An ADD COLUMN file is exactly what a fresh
     * database needs, so the statements have to stay intact on disk.
     */
    const addColumnTargets = statements
      .map(s => s.match(addColumnPattern))
      .filter((m): m is RegExpMatchArray => Boolean(m?.[1] && m[2]))
      .map(m => ({ table: m[1] as string, column: m[2] as string }))

    if (addColumnTargets.length > 0 && addColumnTargets.length === statements.length) {
      const satisfied = addColumnTargets.filter(({ table, column }) => {
        try {
          if (sqliteDb) {
            const safeTableName = table.replace(/[^a-zA-Z0-9_]/g, '')
            const columns = (sqliteDb).prepare(`PRAGMA table_info("${safeTableName}")`).all() as Array<{ name: string }>
            if (columns.some(col => col.name === column))
              return true
            if (columns.length > 0)
              return false
          }

          // On a fresh database preprocessing runs before the pending
          // CREATE TABLE files. If an earlier create migration already
          // defines this column, executing the later ALTER would fail even
          // though the live schema is currently empty.
          return earlierCreateDefinesColumn(file, table, column)
        }
        catch {
          return false
        }
      })

      if (satisfied.length === addColumnTargets.length) {
        skipMigration(file, 'every column it adds already exists or is defined by an earlier create-table migration')
        continue
      }

      // Partially applied. The file cannot be rewritten (a fresh database
      // needs all of it) and cannot run as-is, so say precisely which
      // statement will fail instead of letting `duplicate column name` be
      // the operator's only clue.
      if (satisfied.length > 0) {
        log.warn(
          `[migration] ${file} is partially applied: ${satisfied.map(p => `${p.table}.${p.column}`).join(', ')} `
          + `already exist${satisfied.length === 1 ? 's' : ''} or will be created earlier, the rest do not. SQLite cannot skip a single ADD COLUMN, so this file will fail. `
          + 'Add the remaining columns by hand, or split the file so the applied statements sit in their own migration.',
        )
      }
    }

    // DROP COLUMN fails in SQLite if the column doesn't exist (e.g., on fresh DB
    // where the CREATE TABLE already reflects the current model without the column).
    // Filter out DROP COLUMN statements for non-existent columns. Keep all other
    // statements unchanged.
    const hasDropColumn = statements.some(s => dropColumnPattern.test(s))

    if (hasDropColumn) {
      let modified = false
      const filteredStatements: string[] = []

      for (const stmt of statements) {
        const dropColMatch = stmt.match(dropColumnPattern)

        if (dropColMatch && dropColMatch[1] && dropColMatch[2]) {
          const tableName = dropColMatch[1]
          const columnName = dropColMatch[2]

          if (!sqliteDb) {
            // No database file means every migration is pending. If an earlier
            // create migration still defines the legacy column, this drop is
            // required later in the same fresh run and must remain untouched.
            if (earlierCreateDefinesColumn(file, tableName, columnName)) {
              filteredStatements.push(stmt)
              continue
            }

            log.info(`Skipping DROP COLUMN "${columnName}" - no database exists yet: ${file}`)
            modified = true
            continue
          }

          try {
            // Sanitize table name to prevent SQL injection (only allow alphanumeric and underscores)
            const safeTableName = tableName.replace(/[^a-zA-Z0-9_]/g, '')
            const columns = (sqliteDb).prepare(`PRAGMA table_info("${safeTableName}")`).all() as Array<{ name: string }>

            if (columns.length === 0) {
              // The table may be pending in an earlier migration. Preserve the
              // drop when that create file still defines the legacy column.
              if (earlierCreateDefinesColumn(file, tableName, columnName)) {
                filteredStatements.push(stmt)
                continue
              }

              log.info(`Skipping DROP COLUMN "${columnName}" - table "${tableName}" does not exist yet: ${file}`)
              modified = true
              continue
            }

            const columnExists = columns.some((col: { name: string }) => col.name === columnName)

            if (!columnExists) {
              log.info(`Skipping DROP COLUMN "${columnName}" from "${tableName}" - column does not exist: ${file}`)
              modified = true
              continue
            }
          }
          catch {
            if (earlierCreateDefinesColumn(file, tableName, columnName)) {
              filteredStatements.push(stmt)
              continue
            }

            log.info(`Skipping DROP COLUMN "${columnName}" - table "${tableName}" not found: ${file}`)
            modified = true
            continue
          }
        }

        filteredStatements.push(stmt)
      }

      if (modified) {
        if (filteredStatements.length === 0) {
          // Every DROP COLUMN in the file is unreachable: the column is gone
          // already, or the table never existed. Recorded as executed and
          // left alone. This is the exact shape of a hand-authored idempotent
          // drop, which is why it is not deleted.
          retireMigration(file, 'columns already absent from table')
        }
        else {
          writeFileSync(filePath, `${filteredStatements.join(';\n')};\n`)
        }
        continue
      }
    }
  }

  // A borrowed schema belongs to the caller, which closes it.
  if (sqliteDb && !borrowedSchema) {
    try { (sqliteDb).close() }
    catch { /* ignore */ }
  }

  if (options.recordMigrations) {
    options.recordMigrations(droppedMigrations, replayMigrations)
    return quarantined
  }

  // Record dropped migrations as executed so they don't get regenerated on
  // the next `buddy generate:migrations` cycle, and un-record re-queued
  // unique-index migrations so the runner replays them (#1952). The DELETE
  // is a no-op for files that were never recorded.
  if (droppedMigrations.length > 0 || replayMigrations.length > 0) {
    try {
      const dbPath = sqliteDatabasePath()
      // Record the skips even when the DB file does NOT exist yet. On a
      // fresh SQLite install ensureDatabaseExists() is a no-op (SQLite
      // auto-creates on open), so the file is absent here — and if we
      // bailed on that, the skip records would never land and the runner
      // would then execute the very ALTER TABLE ADD CONSTRAINT / CREATE
      // TYPE files we just skipped, dying with a "near CONSTRAINT/TYPE"
      // syntax error on the first fresh migrate. `new Database()` creates
      // the file; qbExecuteMigration opens the same one next and honors
      // these records. (stacksjs/stacks#1916 fresh-install gap.)
      mkdirSync(dirname(dbPath), { recursive: true })
      const { Database } = require('bun:sqlite')
      const writeDb = new Database(dbPath)

      try {
        writeDb.exec(`CREATE TABLE IF NOT EXISTS migrations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          migration TEXT NOT NULL UNIQUE,
          executed_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`)
        const insert = writeDb.prepare('INSERT OR IGNORE INTO migrations (migration) VALUES (?)')
        for (const migration of droppedMigrations) insert.run(migration)
        const unrecord = writeDb.prepare('DELETE FROM migrations WHERE migration = ?')
        for (const migration of replayMigrations) unrecord.run(migration)
      }
      finally { writeDb.close() }
    }
    catch (e) {
      log.debug(`[migration] Could not record dropped migrations as executed: ${e}`)
    }
  }

  return quarantined
}

/**
 * Whether a missing database may be created without asking.
 *
 * `STACKS_CREATE_DATABASE` is the internal parent-to-child signal: the buddy
 * CLI asks the human once, in the parent process where a TTY actually exists,
 * then hands the answer down to this action. `DB_CREATE_DATABASE=never` is the
 * user-facing opt-out for anyone who would rather provision databases
 * themselves.
 */
function mayCreateMissingDatabase(): boolean {
  const signal = process.env.STACKS_CREATE_DATABASE
  if (signal === '1')
    return true
  if (signal === '0')
    return false

  const policy = String(process.env.DB_CREATE_DATABASE || '').toLowerCase()
  return !(policy === 'never' || policy === 'false' || policy === '0')
}

/**
 * Turn a failed probe into one actionable sentence. Every branch names the
 * server we actually tried, because the most common cause of all of these is
 * pointing at the wrong one.
 */
function describeProbeFailure(
  target: ReturnType<typeof resolveConnectionTarget> & {},
  kind: string | undefined,
  error: unknown,
): string {
  const where = describeTarget(target)
  const detail = error instanceof Error ? error.message : String(error ?? '')

  switch (kind) {
    case 'missing-role':
      return `The user "${target.username}" does not exist on ${where}. `
        + `Set DB_USERNAME to a role that exists, or create it with:  createuser -s ${target.username}`
    case 'auth-failed':
      return `Authentication failed for user "${target.username}" on ${where}. Check DB_USERNAME and DB_PASSWORD.`
    case 'server-unreachable':
      return `Could not reach the database server at ${target.host}:${target.port}. `
        + `Check that it is running and that DB_HOST and DB_PORT are correct.`
    case 'timeout':
      return `Timed out connecting to the database server at ${target.host}:${target.port}. ${detail}`
    case 'permission-denied':
      return `The user "${target.username}" is not allowed to connect to "${target.database}" on ${where}.`
    default:
      return `Could not connect to the database "${target.database}" on ${where}. ${detail}`
  }
}

/**
 * Ensure the target database exists before anything tries to connect to it.
 *
 * SQLite creates its file on open, so this is a no-op there. Server-based
 * engines need an explicit CREATE DATABASE, issued over a maintenance
 * connection that `ensure-database.ts` opens with Bun's own SQL client.
 *
 * This used to reach the maintenance database through bun-query-builder's
 * `setConfig()`, which could never work: bqb's `createConnectionString()`
 * short-circuits whenever `process.env.DB_CONNECTION === dialect` and rebuilds
 * the URL from `process.env`, so the "admin" connection was silently pointed
 * back at the very database we were trying to create. That produced the
 * self-contradicting `Could not auto-create database "stacks": database
 * "stacks" does not exist`, logged as a warning that let a fatal condition
 * continue into a cascade of follow-on errors.
 *
 * Throws on an unrecoverable condition so the caller fails fast with one clear
 * message instead of twenty.
 */
async function ensureDatabaseExists(): Promise<void> {
  const target = resolveConnectionTarget()

  // SQLite, DynamoDB and unknown drivers have nothing to bootstrap.
  if (!target)
    return

  // Probe the TARGET first. On a locked-down managed instance the app user
  // often cannot open a maintenance database at all, so leading with
  // maintenance would fail even when the target exists and all was well.
  const probe = await probeTargetDatabase(target)
  if (probe.ok)
    return

  if (probe.kind !== 'missing-database')
    throw new Error(describeProbeFailure(target, probe.kind, probe.error))

  if (!mayCreateMissingDatabase()) {
    throw new Error(
      `The database "${target.database}" does not exist on ${describeTarget(target)}. `
      + `Create it with:  ${manualCreateHint(target)}`,
    )
  }

  const result = await createDatabase(target)

  if (!result.created && result.error) {
    throw new Error(
      `The database "${target.database}" does not exist on ${describeTarget(target)} `
      + `and it could not be created automatically. `
      + `${describeProbeFailure(target, result.kind, result.error)}\n`
      + `Create it yourself with:  ${manualCreateHint(target)}`,
    )
  }

  if (result.created) {
    // Name the database AND the server. Auto-creation turns a misconfigured
    // DB_DATABASE from a loud error into a silent side effect, so the one
    // thing we must never do is create it quietly.
    log.success(`Created database "${target.database}" on ${target.host}:${target.port}`)
  }
}

/** Set once the bootstrap has succeeded, so one process probes only once. */
let databaseBootstrapped = false

/**
 * Public bootstrap entry point.
 *
 * Call this before ANY other database work in a command. `migrate` reaches the
 * server from several independent places (auth tables, notification tables,
 * RBAC tables, the numbered migrations), and each one used to discover a
 * missing database on its own and report it separately, which is how a single
 * root cause turned into twenty lines of near-identical errors.
 *
 * Throws with one actionable message. Only a success is memoised, so a
 * transient failure can be retried in the same process.
 */
export async function ensureDatabaseReady(): Promise<void> {
  // The app's config/database.ts, before anything reads the connection (see `dbConfig`).
  await ensureDatabaseConfigLoaded()

  if (databaseBootstrapped)
    return

  await ensureDatabaseExists()
  databaseBootstrapped = true
}

/** Test seam: forget that the bootstrap already ran. */
export function resetDatabaseBootstrapCache(): void {
  databaseBootstrapped = false
}

/**
 * The migration files `buddy migrate` will skip because the feature that owns
 * them is disabled, with the owning feature and the table each one builds.
 *
 * Shared by the run (which hides them) and the preview (which must not report
 * them as pending, since they will not run). Empty when the feature manifest
 * or config cannot be resolved, the same best-effort the gate has always had.
 */
export async function featureGatedMigrationFiles(dir: string = migrationDirectory()): Promise<Array<{ file: string, feature: string, table: string | null }>> {
  const gated: Array<{ file: string, feature: string, table: string | null }> = []

  try {
    if (!existsSync(dir)) return gated

    const gatedTables = await featureGatedTables(dir)
    if (gatedTables.length === 0) return gated

    const owners = new Map(gatedTables.map(entry => [entry.table, entry.feature]))
    const disabledFeatures = new Set(gatedTables.map(entry => entry.feature))
    const { migrationFeature, migrationSqlTables, migrationTable } = await import('@stacksjs/features')

    for (const file of readdirSync(dir).filter(f => f.endsWith('.sql'))) {
      const table = migrationTable(file)
      const owner = table ? owners.get(table) : undefined

      if (owner) {
        gated.push({ file, feature: owner, table })
        continue
      }

      if (!table) {
        const sql = readFileSync(join(dir, file), 'utf8')
        const touched = migrationSqlTables(sql)
        const feature = migrationFeature(file) ?? migrationFeature(file, sql)

        if (feature && disabledFeatures.has(feature)) {
          if (touched.length === 0 || touched.every(name => owners.has(name)))
            gated.push({ file, feature, table: null })
        }
        else if (touched.length > 0 && touched.every(name => owners.has(name))) {
          const singleFeature = new Set(touched.map(name => owners.get(name)))
          if (singleFeature.size === 1)
            gated.push({ file, feature: owners.get(touched[0]!)!, table: null })
        }
      }
    }
  }
  catch {
    // See hideDisabledFeatureMigrations: the gate is best-effort.
  }

  return gated
}

/**
 * Every table of a disabled feature that no app model declares and no
 * migration outside the feature files creates, from the manifest rather than
 * the corpus: a new app has none of a disabled feature's migration files,
 * only the shared files' statements on its tables.
 */
async function featureGatedTables(dir: string): Promise<Array<{ table: string, feature: string }>> {
  try {
    const { cmsDisabledTables, FEATURE_NAMES, FEATURE_TABLES, migrationFeature, migrationTable } = await import('@stacksjs/features')
    const { cmsSubsystems, cmsTablePrefix, feature: isFeatureEnabled } = await import('@stacksjs/config')

    const disabled = FEATURE_NAMES.filter(name => !isFeatureEnabled(name))
    const cmsPartialDisabled = isFeatureEnabled('cms') ? cmsDisabledTables(cmsSubsystems()) : []
    if (disabled.length === 0 && cmsPartialDisabled.length === 0) return []

    const cmsPrefix = cmsTablePrefix()
    const prefixedCmsTables = cmsPrefix
      ? new Set([...FEATURE_TABLES.cms, 'post_revisions'].map(table => `${cmsPrefix}${table}`))
      : null
    const appTables = await appModelTables()
    const appCreated = new Set<string>()

    if (existsSync(dir)) {
      const schemaDialect = getDialect() === 'postgres' ? 'postgres' : getDialect() === 'mysql' ? 'mysql' : 'sqlite'

      for (const file of readdirSync(dir).filter(f => isMigrationFile(f))) {
        const fileTable = migrationTable(file)
        if (migrationFeature(file) || (fileTable && prefixedCmsTables?.has(fileTable))) continue

        const sql = isTypeScriptMigrationFile(file)
          ? (await compileTypeScriptMigrationSql(join(dir, file), schemaDialect)).join(';\n')
          : readFileSync(join(dir, file), 'utf8')
        if (migrationFeature(file, sql)) continue

        for (const table of createdTablesOf(sqlStatementsOf(sql)))
          appCreated.add(table)
      }
    }

    const gated: Array<{ table: string, feature: string }> = []
    const seen = new Set<string>()
    const addGated = (table: string, feature: string, ignoreAppCreated = false): void => {
      if (seen.has(table) || appTables.has(table) || (!ignoreAppCreated && appCreated.has(table)))
        return

      seen.add(table)
      gated.push({ table, feature })
    }

    for (const feature of disabled) {
      for (const table of FEATURE_TABLES[feature]) {
        addGated(table, feature)
        if (feature === 'cms' && cmsPrefix)
          addGated(`${cmsPrefix}${table}`, 'cms', true)
      }

      if (feature === 'cms' && cmsPrefix)
        addGated(`${cmsPrefix}post_revisions`, 'cms', true)
    }

    for (const table of cmsPartialDisabled) {
      addGated(table, 'cms')
      if (cmsPrefix)
        addGated(`${cmsPrefix}${table}`, 'cms', true)
    }

    return gated
  }
  catch {
    // See hideDisabledFeatureMigrations: the gate is best-effort.
    return []
  }
}

/**
 * Skip migrations owned by features whose `config.<feature>.enabled` is
 * false (stacksjs/stacks#1854). Pre-flight pass that hides
 * `database/migrations/<owned>.sql` → `<owned>.sql.disabled` for the
 * duration of the run. Restored in a `finally` so a crash mid-migration
 * still leaves the directory clean. Returns the list of paths that
 * were hidden so the caller can log them.
 *
 * Lives here (not in `@stacksjs/buddy`) so the migration runner can
 * import it without a dependency cycle. The manifest it reads comes from
 * `@stacksjs/features` for the same reason: reading it out of the CLI is
 * what put this package in a cycle with it. Stays a no-op when the
 * feature manifest / config can't be resolved — defensive, since the
 * runner is also called from non-CLI contexts (tests, programmatic
 * migrations) where one or the other might not be initialised.
 */
/**
 * The feature gate as the ledger tools need it: the files the runner hides,
 * and the statement filter it applies to the files it keeps.
 */
export async function featureGateForLedger(dir: string = migrationDirectory(getDialect())): Promise<CorpusGate> {
  const gated = await featureGatedMigrationFiles(dir)
  const tables = new Set((await featureGatedTables(dir)).map(entry => entry.table))
  return {
    exclude: new Set(gated.map(entry => entry.file)),
    rewrite: sql => tables.size > 0 ? withoutGatedStatements(sql, tables) : sql,
    frameworkRenames: frameworkRenamesForThisApp(),
  }
}

async function hideDisabledFeatureMigrations(
  gated: Awaited<ReturnType<typeof featureGatedMigrationFiles>>,
  gatedTables: ReadonlySet<string>,
): Promise<Array<{ original: string, hidden: string, feature: string }>> {
  const hidden: Array<{ original: string, hidden: string, feature: string }> = []
  try {
    const fs = await import('node:fs/promises')

    const migrationsDir = migrationDirectory()
    if (!existsSync(migrationsDir)) return hidden

    if (gatedTables.size === 0) return hidden

    const files = readdirSync(migrationsDir).filter(f => f.endsWith('.sql'))

    for (const { file, feature } of gated) {
      const original = join(migrationsDir, file)
      const hiddenPath = `${original}.disabled`
      await fs.rename(original, hiddenPath)
      hidden.push({ original, hidden: hiddenPath, feature })
    }

    // A file the gate could not classify may still contain statements against
    // a disabled feature's tables — the catch-all `auto-misc` migration holds alters
    // for every table at once. Those statements are stripped for the duration
    // of the run and the original is put back afterwards.
    for (const file of files) {
      const filePath = join(migrationsDir, file)
      if (!existsSync(filePath)) continue

      const sql = readFileSync(filePath, 'utf8')
      const filtered = withoutGatedStatements(sql, gatedTables)
      if (filtered === sql) continue

      const backup = `${filePath}.ungated`
      await fs.rename(filePath, backup)
      writeFileSync(filePath, filtered)
      hidden.push({ original: filePath, hidden: backup, feature: 'mixed' })
    }

    if (hidden.length > 0) {
      const summary = Object.entries(
        hidden.reduce<Record<string, number>>((acc, h) => {
          acc[h.feature] = (acc[h.feature] ?? 0) + 1
          return acc
        }, {}),
      )
        .map(([f, n]) => `${f}: ${n}`)
        .join(', ')
      log.info(`[migration] Skipping ${hidden.length} migration(s) for disabled features (${summary}). Run \`./buddy <feature>:install\` to enable.`)
    }
  }
  catch {
    // `@stacksjs/features` / `@stacksjs/config` may not resolve cleanly in
    // every embedding (notably bare tests). The gate is best-effort —
    // a missing manifest doesn't block migrations from running.
  }
  return hidden
}

/**
 * The table a single DDL statement acts on, or null when it names none.
 *
 * Only the forms the generator emits are recognised; anything unrecognised
 * comes back null and is therefore kept, which is the safe direction.
 */
/**
 * Drop the leading `WITH ... AS (...)` list so the statement's real verb is
 * first.
 *
 * A common table expression pushes the verb past the CTE body, so a pattern
 * anchored at the start of the statement sees `WITH` and nothing it
 * recognises. `0000000133-normalize-tag-uniques.sql` is written that way, and
 * it is why the gate let it through (stacksjs/stacks#2323).
 */
// `statementTable`, `statementReferencesTable`, `rebuiltTable`, and
// `withoutGatedStatements` live in `./migration-sql-transforms`.

async function restoreHiddenMigrations(hidden: Array<{ original: string, hidden: string, feature: string }>): Promise<void> {
  const fs = await import('node:fs/promises')

  for (const { original, hidden: h } of hidden) {
    try {
      // A filtered file was written in place of the original, so it has to go
      // before the backup can take its name back.
      if (h.endsWith('.ungated'))
        await fs.rm(original, { force: true })

      await fs.rename(h, original)
    }
    catch { /* best-effort restore; another invocation may have already swept */ }
  }
}

/**
 * Count how many migrations have been recorded as applied in the
 * `migrations` table. Returns 0 when the table doesn't exist yet
 * (fresh database, first ever migration) — bun-query-builder
 * creates the table during the first `executeMigration` call.
 *
 * Used by {@link runDatabaseMigration} before + after the migration
 * run so the caller can report `applied = afterCount - beforeCount`
 * — distinguishes the "nothing to migrate" path from a real apply
 * in the CLI outro (user-reported messaging gap).
 */
/**
 * How many migrations the target database has already recorded.
 *
 * Exported because regeneration must refuse to renumber a corpus that a live
 * database has bookkeeping against: the migrations table keys on the FILENAME,
 * so renaming files makes an applied migration look pending. One of them,
 * 0000000098-revoke-legacy-long-lived-tokens.sql, is a hard
 * `DELETE FROM oauth_access_tokens`, so a careless renumber re-runs a data wipe.
 */
export async function countAppliedMigrations(): Promise<number> {
  // The app's config/database.ts first. Without it this counted the ledger of
  // whatever database the environment alone describes, which is not the one
  // the app uses whenever the two disagree - and `migrate:regenerate` decides
  // from this count whether the database has history its ledger repair must
  // carry over. Reading 0 there skipped the repair, and the next `migrate`
  // re-ran the whole regenerated corpus.
  await ensureDatabaseConfigLoaded()

  try {
    // Plain SQL on purpose. This was a Kysely-style `select(eb => eb.fn.count())`,
    // which bun-query-builder rejects ("unsupported column"), and the catch below
    // turned that into 0 on every call - so `buddy migrate` reported "Nothing to
    // migrate" straight after applying two hundred migrations.
    const rows = await db.unsafe('SELECT COUNT(*) AS n FROM migrations').execute() as unknown
    const row = (Array.isArray(rows) ? rows[0] : undefined) as { n?: unknown, N?: unknown } | undefined
    if (!row) return 0

    const n = Number(row.n ?? row.N ?? 0)
    return Number.isFinite(n) ? n : 0
  }
  catch {
    // Table doesn't exist yet — pre-first-migration state. Treat as
    // zero so a fresh DB shows "applied N" on the first run rather
    // than throwing here and pretending nothing happened.
    return 0
  }
}

/**
 * Persist the last migration outcome for the CLI parent process to
 * pick up. The migrate / migrate:fresh subprocesses run in a forked
 * `bun` invocation and exit only with a status code, so the parent
 * `buddy migrate` command has no in-process way to learn how many
 * migrations actually ran. This marker file is the handoff.
 *
 * Buddy reads + deletes after the subprocess exits. Errors writing
 * the marker are swallowed — the migration itself succeeded; failing
 * to record the count just means the outro falls back to the
 * generic "Migrated your <env> database." message.
 */
async function writeMigrateMarker(appliedCount: number): Promise<void> {
  try {
    const fs = await import('node:fs/promises')
    const dir = path.frameworkRuntimePath()
    await fs.mkdir(dir, { recursive: true })
    const file = `${dir}/last-migrate-result.json`
    const body = JSON.stringify({
      appliedCount,
      completedAt: new Date().toISOString(),
    })
    await fs.writeFile(file, body, 'utf8')
  }
  catch {
    // Don't fail the migration because we couldn't write a marker;
    // the buddy CLI's outro will just use its generic fallback.
  }
}

/**
 * Run database migrations
 */
/**
 * Rewrite a migration's SQL to idempotent form (Postgres). `buddy generate` emits
 * plain `ADD COLUMN`/`ADD CONSTRAINT` alters, and the framework marks some as
 * "transient" (applied-but-not-recorded, then deleted) — so replaying them (a
 * re-run of `buddy migrate`, or a restored committed file) fails with
 * "column/constraint already exists". Making them idempotent removes that whole
 * class of failure:
 *   ADD COLUMN "x"        → ADD COLUMN IF NOT EXISTS "x"
 *   ADD CONSTRAINT "c" …  → DROP CONSTRAINT IF EXISTS "c"; ADD CONSTRAINT "c" …
 * The transform is itself idempotent (re-applying is a no-op) and only touches
 * ALTER statements; CREATE TABLE/INDEX already use IF NOT EXISTS.
 */
// `idempotentSql` and `normalizePostgresMigrationSql` live in `./migration-sql-transforms`.

function makeMigrationsIdempotent(): void {
  const rewritten: string[] = []
  const migrationsDir = migrationDirectory('postgres')
  let files: string[]

  try {
    files = readdirSync(migrationsDir).filter(f => f.endsWith('.sql'))
  }
  catch {
    return
  }

  for (const f of files) {
    const p = join(migrationsDir, f)
    let sql: string

    try {
      sql = readFileSync(p, 'utf8')
    }
    catch {
      continue
    }

    // `CREATE TYPE` has no `IF NOT EXISTS`, so a corpus containing one could
    // only ever be applied to a database that had never seen it. Anything that
    // leaves the ledger behind the schema - an interrupted run, a restored
    // dump, a database built before the ledger existed - stopped `buddy
    // migrate` dead on the first enum, with an error naming a type that was
    // already exactly right.
    const next = normalizePostgresMigrationSql(sql)

    if (next !== sql) {
      try {
        writeFileSync(p, next)
        rewritten.push(f)
      }
      catch { /* read-only fs — leave as-is */ }
    }
  }

  // The staged copy of the corpus, never the committed files (see
  // `stageRunCorpus`), so nothing here shows up in the working tree.
  if (rewritten.length > 0)
    log.debug(`[migration] Made ${rewritten.length} migration(s) idempotent for this run: ${rewritten.slice(0, 3).join(', ')}${rewritten.length > 3 ? `, +${rewritten.length - 3} more` : ''}`)
}

/** Rows the libSQL mirror is built from. */
interface SqliteMasterRow { type: string, name: string, sql: string | null }

/**
 * An in-memory replica of a libSQL (Turso) database's schema and migration
 * ledger, for the SQLite preprocessing that reads them synchronously.
 *
 * The preprocessor asks schema questions - does this table have that column,
 * does this index exist, was this file recorded - through `bun:sqlite`'s
 * synchronous API, which a network database cannot answer. The answers depend
 * only on the schema and the ledger, so they are copied once into a private
 * in-memory database whose `sqlite_master` matches the server's. No row data
 * is copied besides the ledger's file names.
 */
async function loadLibsqlSchemaMirror(): Promise<import('bun:sqlite').Database> {
  const { Database } = require('bun:sqlite') as typeof import('bun:sqlite')
  const mirror = new Database(':memory:')
  mirror.exec('PRAGMA foreign_keys = OFF')

  const objects = await db.unsafe(`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid`).execute() as unknown as SqliteMasterRow[]

  for (const object of objects) {
    try {
      mirror.exec(object.sql as string)
    }
    catch (error) {
      // libSQL-only objects (vector indexes, server extensions) have no
      // bun:sqlite equivalent. They are not what preprocessing asks about.
      log.debug(`[migration] libSQL schema mirror skipped ${object.type} ${object.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (objects.some(object => object.type === 'table' && object.name === 'migrations')) {
    const recorded = await db.unsafe('SELECT migration FROM migrations').execute() as unknown as Array<{ migration: string }>
    const insert = mirror.prepare('INSERT OR IGNORE INTO migrations (migration) VALUES (?)')

    for (const row of recorded) {
      try {
        insert.run(row.migration)
      }
      catch {
        // A ledger whose shape differs still answers `migration = ?`
        // lookups for every row that did copy.
      }
    }
  }

  return mirror
}

/** Apply the ledger changes preprocessing decided on, against the libSQL server. */
async function recordLibsqlMigrations(record: string[], replay: string[]): Promise<void> {
  if (record.length === 0 && replay.length === 0)
    return

  try {
    await db.unsafe(`CREATE TABLE IF NOT EXISTS migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      migration TEXT NOT NULL UNIQUE,
      executed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`).execute()
    for (const migration of record)
      await db.unsafe('INSERT OR IGNORE INTO migrations (migration) VALUES (?)', [migration]).execute()
    for (const migration of replay)
      await db.unsafe('DELETE FROM migrations WHERE migration = ?', [migration]).execute()
  }
  catch (e) {
    log.debug(`[migration] Could not record dropped migrations as executed: ${e}`)
  }
}

/** `preprocessSqliteMigrations` for a libSQL server: same rules, schema from the mirror. */
async function preprocessLibsqlMigrations(options: Pick<PreprocessSqliteOptions, 'columnFiles' | 'typeScriptFiles'>): Promise<Array<{ original: string, hidden: string, feature: string }>> {
  const mirror = await loadLibsqlSchemaMirror()
  let ledger: { record: string[], replay: string[] } = { record: [], replay: [] }

  try {
    const quarantined = preprocessSqliteMigrations({
      ...options,
      schema: mirror,
      recordMigrations: (record, replay) => { ledger = { record, replay } },
    })
    await recordLibsqlMigrations(ledger.record, ledger.replay)
    return quarantined
  }
  finally {
    mirror.close()
  }
}

/**
 * Normalize legacy double-prefixed SQLite index names (`<table>_<table>_<rest>`
 * -> `<table>_<rest>`, stacksjs/stacks#3652) before or after a migration batch.
 */
async function normalizeDoublePrefixedIndexesInDb(): Promise<void> {
  if (usesLibsql()) {
    const mirror = await loadLibsqlSchemaMirror()
    let renames: ReturnType<typeof doublePrefixedIndexRenames>

    try {
      renames = doublePrefixedIndexRenames(mirror)
    }
    finally {
      mirror.close()
    }

    for (const rename of renames) {
      await db.unsafe(rename.dropSql).execute()
      if (rename.createSql)
        await db.unsafe(rename.createSql).execute()
    }

    return
  }

  const dbPath = sqliteDatabasePath()
  if (!existsSync(dbPath))
    return

  const { Database } = require('bun:sqlite') as typeof import('bun:sqlite')
  const liveDb = new Database(dbPath)

  try {
    liveDb.exec('PRAGMA busy_timeout = 5000')
    normalizeDoublePrefixedIndexes(liveDb)
  }
  finally {
    liveDb.close()
  }
}

/**
 * Re-create the declared unique indexes this batch's table rebuilds dropped.
 * See `declared-unique-indexes.ts`.
 */
async function restoreUniqueIndexesAfterBatch(corpusDir: string): Promise<void> {
  if (usesLibsql()) {
    await normalizeDoublePrefixedIndexesInDb()
    const mirror = await loadLibsqlSchemaMirror()
    let missing: ReturnType<typeof restorableMissingUniqueIndexes>

    try {
      missing = restorableMissingUniqueIndexes(mirror, corpusDir)
    }
    finally {
      mirror.close()
    }

    for (const index of missing) {
      try {
        await db.unsafe(index.statement).execute()
      }
      catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`Could not restore unique index "${index.name}" on "${index.table}" (declared in ${index.file}), which a later table rebuild dropped: ${detail}`)
      }

      log.info(`Restored unique index ${index.name} on ${index.table} (declared in ${index.file}, dropped by a later table rebuild)`)
    }

    return
  }

  const dbPath = sqliteDatabasePath()
  if (!existsSync(dbPath))
    return

  const { Database } = require('bun:sqlite') as typeof import('bun:sqlite')
  const liveDb = new Database(dbPath)

  try {
    liveDb.exec('PRAGMA busy_timeout = 5000')
    for (const index of restoreDroppedUniqueIndexes(liveDb, corpusDir))
      log.info(`Restored unique index ${index.name} on ${index.table} (declared in ${index.file}, dropped by a later table rebuild)`)
  }
  finally {
    liveDb.close()
  }
}

/**
 * Strict drift checks verify the same feature tables as the migration batch.
 * The persisted model snapshot still describes the full schema.
 */
export function migrationAuditPlan(plan: MigrationPlan, gated: ReadonlyArray<{ table: string | null }>): MigrationPlan {
  const excluded = new Set(gated.flatMap(migration => migration.table ? [migration.table.toLowerCase()] : []))
  return { ...plan, tables: plan.tables.filter(table => !excluded.has(table.table.toLowerCase())) }
}

export async function runDatabaseMigration(): Promise<Result<string, Error>> {
  // The app's config/database.ts, before anything reads the connection (see `dbConfig`).
  await ensureDatabaseConfigLoaded()

  if (isDestructiveCommandsProhibited()) {
    const pending = await pendingMigrationFiles()
    const dir = migrationDirectory(getDialect())
    const schemaDialect = normalizeSchemaDialect(getDialect())

    for (const file of pending) {
      try {
        const sql = isTypeScriptMigrationFile(file)
          ? (await compileTypeScriptMigrationSql(join(dir, file), schemaDialect)).join(';\n')
          : readFileSync(join(dir, file), 'utf8')
        assertSafeMigrationSql(sql, `migrate (${file})`)
      }
      catch (error) {
        if (error instanceof DestructiveCommandProhibitedError)
          return err(error as Error)
      }
    }
  }

  const startedAt = Date.now()
  // Before anything adapts the corpus, so nothing adapts the committed files.
  configureQueryBuilder()
  const run = stageRunCorpus(getDialect())
  const gatedTables = await featureGatedTables(migrationDirectory())
  const gated = await featureGatedMigrationFiles()
  const hidden = await hideDisabledFeatureMigrations(gated, new Set(gatedTables.map(entry => entry.table)))
  /*
   * Files SQLite could not execute, set aside so the rest of the corpus could
   * apply. Tracked here because a migrate that left one of these pending has
   * not finished, and must not report success (stacksjs/stacks#2477).
   */
  let quarantinedMigrations: Array<{ original: string, hidden: string, feature: string }> = []
  // Lock handle is acquired AFTER ensureDatabaseExists (PG/MySQL need
  // the target DB to exist before we can connect to it for the
  // advisory lock). SQLite is fine to lock immediately.
  let lockHandle: { release: () => Promise<void> } | null = null

  try {
    // Step-progress logs stay at debug. On a no-op run (the common case
    // when the user re-issues `buddy migrate` against a clean DB) we
    // want a clean intro→outro pair from the buddy CLI, not a wall of
    // "Migrating database... / Database migration completed" lines
    // that duplicate what the outro already prints with timing.
    log.debug('Migrating database...')

    // Ensure the database exists before running migrations (PostgreSQL/MySQL).
    // Memoised: the buddy command normally bootstrapped already.
    await ensureDatabaseReady()

    // Configure bun-query-builder with stacks database settings
    configureQueryBuilder()

    // Acquire the distributed migration lock (stacksjs/stacks#1876 D-1).
    // Without this, two concurrent runners (parallel CI jobs, two app
    // instances on boot) race the migrations table and corrupt state —
    // both read the same "pending" list, both run the same SQL, both
    // try to insert the same record. The lock is advisory on PG/MySQL
    // (auto-released on disconnect) and file-based on SQLite (with a
    // 60s staleness fallback so a crashed holder doesn't block forever).
    const dialect = getDialect()

    if (usesLibsql()) {
      // A Turso database is shared by every host that migrates it, so the
      // lock has to live in it rather than in a local file.
      lockHandle = await acquireLibsqlMigrationLock(db)
    }
    else {
      const lockDb = dialect === 'sqlite' ? null : createQueryBuilder()
      lockHandle = await acquireMigrationLock(dialect, lockDb)
    }

    /*
     * Publish each installed package's migrations into the corpus.
     *
     * Between the lock and the preprocessing on purpose. After the lock for
     * the same reason preprocessing is: two runners writing the corpus at once
     * corrupt each other's disk state. Before the preprocessing because a
     * package's SQL needs the same dialect treatment the application's gets -
     * staging it afterwards would hand SQLite the Postgres-only DDL that
     * `preprocessSqliteMigrations` exists to drop.
     */
    try {
      // Imported dynamically, the way every other `@stacksjs/config` use in
      // this file is: it does not resolve cleanly in every embedding, and a
      // bare test that never installed a package should not fail to load.
      const { packageMigrationRoots } = await import('@stacksjs/config')
      const staged = stagePackageMigrations({
        roots: packageMigrationRoots(),
        corpusDir: migrationDirectory(dialect),
      })

      if (staged.length > 0) {
        const packages = [...new Set(staged.map(s => s.package))].join(', ')
        log.info(`Staged ${staged.length} migration(s) from ${packages}`)
      }
    }
    catch (error) {
      // An application's own migrations do not depend on this having worked,
      // and refusing to migrate because a package shipped an unreadable
      // directory would make one bad dependency block every deploy.
      log.warn(`Could not stage package migrations: ${error instanceof Error ? error.message : String(error)}`)
    }

    // A fresh database loads the schema dump first (supports `.ts` and `.sql`), as in Laravel, so preprocessing sees its tables.
    const schemaDump = findSchemaDumpPath(dialect)

    if (dialect === 'sqlite' && schemaDump && await countAppliedMigrations() === 0) {
      await loadSchemaDump(schemaDump)
      log.info(`Loaded the schema dump ${relative(process.cwd(), schemaDump)}`)
    }

    const gatedSet = new Set(gated.map(entry => entry.file))
    const committedTsFiles = listTypeScriptMigrationFiles(run.committed).filter(file => !gatedSet.has(file))

    // Preprocess migrations for SQLite compatibility — runs *after*
    // the lock is held so concurrent processes can't corrupt each
    // other's disk state (stacksjs/stacks#1876 D-2).
    if (dialect === 'sqlite') {
      // Anything quarantined joins the feature gate's own hidden list, so the
      // `finally` below restores it through one path.
      const options = { typeScriptFiles: committedTsFiles }
      quarantinedMigrations = usesLibsql() ? await preprocessLibsqlMigrations(options) : preprocessSqliteMigrations(options)
      hidden.push(...quarantinedMigrations)
    }
    else if (dialect === 'postgres') {
      // Make ALTER migrations idempotent so re-runs / replays of "transient"
      // ADD COLUMN/CONSTRAINT alters don't fail on "already exists".
      makeMigrationsIdempotent()
    }

    // The corpus to run, which is NOT the models directory. bun-query-builder
    // declared this argument and then ignored it, resolving `migrationDir` from
    // its own config, so passing `app/Models` here was wrong and silent. 0.2.63
    // honours it (stacksjs/bun-query-builder#1137), which turned that into
    // `Migration directory not found: <app>/app/Models` on every deploy.
    const corpusDir = migrationDirectory(dialect)

    /*
     * Some older generated migration corpora rebuild or normalize framework
     * notification tables but never contain their original CREATE TABLE. On a
     * fresh database those statements fail before the post-batch guarantee can
     * run. Pre-create only the tables the corpus does not declare itself, so a
     * model-owned CREATE remains authoritative over its full schema and keys.
     *
     * A corpus that does declare one of these tables, but reads it before
     * creating it, still needs the table standing and therefore still loses
     * its own shape to the framework's. Nothing can be done about that here,
     * so the reason travels with the table and the guarantee says so out loud
     * (stacksjs/stacks#2896).
     */
    const migrationsDir = migrationDirectory()
    let migrationSql = ''

    try {
      migrationSql = readdirSync(migrationsDir)
        .filter(file => file.endsWith('.sql'))
        .sort()
        .map(file => readFileSync(join(migrationsDir, file), 'utf8'))
        .join('\n')
    }
    catch {
      // A missing migration directory is a valid first-run state. The normal
      // post-batch guarantee below still creates the framework tables.
    }

    if (migrationSql) {
      // A model can reference a framework-owned trait table. Its foreign key
      // is checked while applying the corpus, before Buddy's post-batch trait
      // guarantee, so prepare these native dependencies under the same lock.
      for (const statement of traitTablePrerequisiteSql(migrationSql, sqlHelpers(dialect)))
        await db.unsafe(statement).execute()

      const preflight = notificationTablePreflight(migrationSql)

      if (preflight.length > 0) {
        const prepared = await migrateNotificationTables({ tables: preflight })
        if (!prepared.success)
          throw new Error(prepared.error || 'Failed to prepare notification tables before migrations')
      }
    }

    // Count applied-before so we can compute the delta after the
    // migration run. Lets the buddy CLI distinguish "nothing to
    // migrate" from "applied N" in the outro (user-reported
    // messaging gap).
    const appliedBefore = await countAppliedMigrations()

    // SQLite accepts a quoted unknown identifier in an index as a string
    // expression. An older corpus can therefore create `ON users ("uuid")`
    // before the trait-driven UUID guarantee adds the column. RENAME COLUMN
    // reparses every index in the schema and then rejects that index. Repair
    // established databases before the pre-batch framework rename pass.
    if (dialect === 'sqlite' && appliedBefore > 0)
      await ensureUuidColumns(sqlHelpers(dialect))

    // Framework renames, on both sides of the files. Before, so a pending file
    // written for the new names finds them. After, because an app's own corpus
    // predates the rename, so a fresh database gets the OLD tables from it.
    await catchUpFrameworkRenames()
    if (dialect === 'sqlite' && appliedBefore > 0)
      await normalizeDoublePrefixedIndexesInDb()

    // Execute existing migration files
    log.debug(`[migration] Running migrations from: ${corpusDir}`)
    //
    // bun-query-builder audits the live schema against the model snapshot
    // after a batch, and warns. `buddy migrate` already reports drift itself
    // once the run is over - against the app's models, alongside the tables
    // the ledger says should exist - so the library's copy is switched off
    // rather than printed twice. Under --strict it stays on and strict: a
    // batch that leaves the schema short of the models fails here, with the
    // library's report as the error.
    // Ensure the `migrations` table carries a `batch` column and capture
    // already-applied filenames before executing pending migrations so each
    // migration run gets its own incrementing batch number (`1, 2, 3...`)
    // for targeted `buddy migrate:rollback`.
    await ensureMigrationBatchColumn()
    const appliedNamesBefore = new Set((await getAppliedMigrations()).map(row => row.migration))
    const lastBatchBefore = await getLastMigrationBatch()

    const strict = process.env.STACKS_MIGRATE_STRICT === '1'
    const snapshot = strict && gatedTables.length ? readStoredMigrationPlan(dialect) : undefined
    const plan = snapshot && migrationAuditPlan(snapshot, gatedTables)
    const pendingTsFiles = committedTsFiles.filter(file => !appliedNamesBefore.has(file))

    /*
     * The runner records a file without a batch, so the row takes the column's
     * default (1) until it is stamped here. Files that applied before a later
     * one failed must be stamped too: the next run counts them as already
     * applied and never revisits them, and `migrate:rollback` then reverted an
     * older batch, tables and all, instead of these.
     */
    const stampNewlyApplied = async (): Promise<void> => {
      const newlyApplied = (await getAppliedMigrations())
        .map(row => row.migration)
        .filter(name => name && !appliedNamesBefore.has(name))
      if (newlyApplied.length > 0)
        await recordMigrationBatch(newlyApplied, lastBatchBefore + 1)
    }

    try {
      if (pendingTsFiles.length === 0) {
        await qbExecuteMigrationWithReport(corpusDir, strict ? { strict: true, plan } : { auditDrift: false })
      }
      else {
        const pendingSqlFiles = listSqlCorpusFiles(corpusDir).filter(file => !appliedNamesBefore.has(file))
        const ordered: Array<{ kind: 'sql' | 'ts', file: string }> = [
          ...pendingSqlFiles.map(file => ({ kind: 'sql' as const, file })),
          ...pendingTsFiles.map(file => ({ kind: 'ts' as const, file })),
        ].sort((a, b) => a.file.localeCompare(b.file))

        const chunks: Array<{ kind: 'sql', files: string[] } | { kind: 'ts', file: string }> = []

        for (const item of ordered) {
          if (item.kind === 'ts') {
            chunks.push({ kind: 'ts', file: item.file })
          }
          else {
            const prev = chunks[chunks.length - 1]
            if (prev && prev.kind === 'sql')
              prev.files.push(item.file)
            else
              chunks.push({ kind: 'sql', files: [item.file] })
          }
        }

        const sqlChunkCount = chunks.filter(c => c.kind === 'sql').length
        const nextBatch = lastBatchBefore + 1
        const schemaDialect = normalizeSchemaDialect(dialect)

        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i]!

          if (chunk.kind === 'sql') {
            if (dialect === 'sqlite' && i > 0) {
              if (usesLibsql())
                await preprocessLibsqlMigrations({ columnFiles: chunk.files })
              else
                preprocessSqliteMigrations({ columnFiles: chunk.files })
            }

            if (sqlChunkCount === 1) {
              await qbExecuteMigrationWithReport(corpusDir, strict ? { strict: true, plan } : { auditDrift: false })
            }
            else {
              const chunkDir = join(run.staged, `__chunk_${i}`)
              mkdirSync(chunkDir, { recursive: true })

              try {
                for (const file of chunk.files)
                  writeFileSync(join(chunkDir, file), readFileSync(join(corpusDir, file)))
                await qbExecuteMigrationWithReport(chunkDir, { auditDrift: false })
              }
              finally {
                rmSync(chunkDir, { recursive: true, force: true })
              }
            }
          }
          else {
            log.debug(`[migration] Running TypeScript migration: ${chunk.file}`)
            await executeTypeScriptMigration(join(run.committed, chunk.file), {
              dialect: schemaDialect,
              recordInLedger: true,
              migrationName: chunk.file,
              batch: nextBatch,
            })
          }
        }
      }
    }
    catch (error) {
      // The migration's own error is the one to report.
      try {
        await stampNewlyApplied()
      }
      catch (stampError) {
        log.warn(`[migration] Could not record the batch of the migrations that applied before the failure: ${stampError instanceof Error ? stampError.message : String(stampError)}`)
      }

      throw error
    }

    await stampNewlyApplied()

    const appliedAfter = await countAppliedMigrations()
    // A fresh corpus may have just created the same quoted-index shape. Add
    // model-declared UUID columns before the post-batch rename reparses it.
    if (dialect === 'sqlite' && appliedAfter > appliedBefore)
      await ensureUuidColumns(sqlHelpers(dialect))

    await catchUpFrameworkRenames()

    // A table rebuild later in the batch drops every index on the table and
    // re-creates only the model's own. Put back the declared unique indexes it
    // took with it now, rather than on the next migrate - which is when the
    // re-queue in the preprocessor would have noticed, and CI never runs one.
    if (dialect === 'sqlite')
      await restoreUniqueIndexesAfterBatch(corpusDir)

    // Complete the guarantee after the model batch. This creates tables absent
    // from both the corpus and the preflight, and validates existing shapes.
    const notificationTables = await migrateNotificationTables()
    if (!notificationTables.success)
      throw new Error(notificationTables.error || 'Failed to prepare notification tables')

    /*
     * The notification foreign keys, now that `users` is certain to exist.
     *
     * The conditional preflight can create a table before the batch when an
     * older corpus references it without declaring it. Those framework tables
     * intentionally start without user foreign keys because `users` may not
     * exist yet. Model-owned tables skip the preflight and retain the inline
     * keys from their own CREATE statements.
     *
     * Same shape as `ensureUsersAuthColumns` being called a second time after
     * the numbered migrations, and for the same reason.
     */
    await ensureNotificationForeignKeys()

    // The outbound webhook tables (stacksjs/stacks#3573), so the
    // `WebhookEndpoint` and `WebhookDelivery` models can be queried before
    // the first dispatch creates them.
    const webhookTables = await migrateWebhookTables()
    if (!webhookTables.success)
      throw new Error(webhookTables.error || 'Failed to prepare the webhook tables')

    /*
     * The newsletter's list tables, in an app that serves signups without the
     * framework's models (stacksjs/stacks#3543). After the batch, so a corpus
     * that owns them has created them already and this only reads the catalog.
     * A failure fails the migrate: a deploy that went on would serve a signup
     * form that answers 404 or 500.
     */
    const newsletterTables = await migrateNewsletterTables()
    if (!newsletterTables.success)
      throw new Error(newsletterTables.error || 'Failed to prepare the newsletter list tables')

    if (process.env.STACKS_SKIP_FEATURE_TABLES !== '1') {
      const featureTables = await migrateFrameworkFeatureTables()
      if (!featureTables.success)
        throw new Error(featureTables.error || 'Failed to prepare framework feature tables')
    }

    const appliedCount = Math.max(0, appliedAfter - appliedBefore)
    await writeMigrateMarker(appliedCount)

    /*
     * Every file the run could see must now be in the ledger.
     *
     * The runner applies whatever the ledger does not list, so after a
     * successful run nothing should be left - and when something is, "nothing
     * to migrate" is a lie the operator acts on. That is how a database came to
     * be 49 tables short while `buddy migrate` reported it up to date
     * (stacksjs/stacks#2860): whatever kept those files from running, nothing
     * compared the ledger with the corpus afterwards. Feature-gated and
     * quarantined files are hidden at this point, so they are not counted.
     */
    // Read without a fallback: an unreadable ledger proves nothing either way,
    // and treating it as empty would fail a migrate that worked.
    let ledgerRows: string[] | null = null

    try {
      const rows = await db.unsafe('SELECT migration FROM migrations').execute() as unknown
      ledgerRows = (Array.isArray(rows) ? rows : []).map(row => String((row as { migration?: unknown }).migration ?? ''))
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // No ledger at all after a run means nothing was recorded, which is
      // the strongest form of the failure this checks for, not an exemption.
      if (/no such table|does not exist|doesn't exist/i.test(message))
        ledgerRows = []
      else
        log.warn(`[migration] Could not read the migrations table to confirm every file was applied: ${message}`)
    }

    const expectedCorpusFiles = [...listCorpusFiles(corpusDir), ...committedTsFiles]
    const stillPending = ledgerRows ? unrecordedMigrationFiles(expectedCorpusFiles, ledgerRows) : []
    if (stillPending.length > 0 && process.env.STACKS_ALLOW_PENDING_MIGRATIONS !== '1') {
      return err(new Error(
        `Applied ${appliedCount} migration${appliedCount === 1 ? '' : 's'}, but ${stillPending.length} migration file${stillPending.length === 1 ? ' is' : 's are'} `
        + `still not recorded in the migrations table after the run: ${stillPending.slice(0, 5).join(', ')}${stillPending.length > 5 ? `, +${stillPending.length - 5} more` : ''}. `
        + `The runner did not apply ${stillPending.length === 1 ? 'it' : 'them'}, so the schema is behind the corpus. `
        + `Run \`./buddy migrate:status\` to see what the database actually has. `
        + `Set STACKS_ALLOW_PENDING_MIGRATIONS=1 to proceed anyway.`,
      ))
    }

    log.debug(`Database migration completed in ${Date.now() - startedAt}ms (applied ${appliedCount}).`)

    /*
     * A migrate that left a file pending has not finished.
     *
     * Reported AFTER everything else has applied, on purpose: the point of
     * quarantining is that one unrunnable file no longer blocks the other
     * hundred. But returning `ok` here would turn a loud abort into a green
     * deploy, which is strictly worse than the bug this fixes - the incident
     * in stacksjs/stacks#2477 was six days of invisibility, not a syntax error.
     */
    if (quarantinedMigrations.length > 0 && process.env.STACKS_ALLOW_PENDING_MIGRATIONS !== '1') {
      const names = quarantinedMigrations.map(q => basename(q.original))
      return err(new Error(
        `Applied ${appliedCount} migration${appliedCount === 1 ? '' : 's'}, but `
        + `${names.length} could not run on SQLite and ${names.length === 1 ? 'is' : 'are'} still pending: `
        + `${names.join(', ')}. `
        + `${names.length === 1 ? 'It mixes' : 'They mix'} statements SQLite cannot execute with statements it can, `
        + `so splitting them into separate migrations lets the runnable half apply. `
        + `Set STACKS_ALLOW_PENDING_MIGRATIONS=1 to proceed anyway.`,
      ))
    }

    return ok(appliedCount === 0
      ? 'Nothing to migrate.'
      : `Applied ${appliedCount} migration${appliedCount === 1 ? '' : 's'}.`)
  }
  catch (error) {
    // Surface enough context for the user to act on the failure: which
    // migration directory, how long it ran before crashing, and the
    // underlying error message. The previous bare "Migration failed"
    // forced everyone to add their own debug logs.
    const detail = error instanceof Error ? error.message : String(error)
    log.error(`[migration] Failed after ${Date.now() - startedAt}ms: ${detail}`)

    // A constraint violation is about the *data*, so `migrate:fresh` is the
    // one thing that cannot help: it replays the same DDL against the same
    // seeded rows and fails identically, having destroyed the database on the
    // way. Recommending it here sent people round a loop whose only exit was
    // deleting the SQLite file by hand.
    //
    // The index-named form (`index 'x'` rather than `table.column`) is worth
    // calling out separately: SQLite only phrases it that way for an
    // expression index or a 12-step table rebuild, so a plain
    // `CREATE UNIQUE INDEX` over duplicate values is *not* what happened, and
    // looking for duplicates in the obvious place will waste an afternoon.
    if (/UNIQUE constraint failed/i.test(detail)) {
      const viaIndex = /index\s+'/i.test(detail)
      log.info(
        '[migration] This is a data conflict, not a schema one - `migrate:fresh` replays the same '
        + 'statements against the same rows and fails the same way. Clear or de-duplicate the '
        + 'offending rows first.',
      )

      if (viaIndex) {
        log.info(
          '[migration] The error names an index rather than a column, which SQLite only does for an '
          + 'expression index or a table rebuild - so the conflict is arising while rows are being '
          + 'copied, not from a bare CREATE UNIQUE INDEX.',
        )
      }
    }
    else if (getDialect() === 'postgres' && normalizeDatabaseError(error).code === 'LOCK_TIMEOUT') {
      // Nothing is wrong with the schema or the migration, so `migrate:fresh`
      // would destroy the data over a lock that is free again in a moment.
      log.info(
        `[migration] Another connection held its lock for more than ${migrationLockTimeoutMs()}ms, so the migration `
        + 'gave up rather than keep every query on that table waiting behind it. The migrations before it are '
        + 'applied and recorded. Run `./buddy migrate` again, at a quieter moment if it repeats, or raise '
        + '`database.safety.lockTimeoutMs` (DB_MIGRATE_LOCK_TIMEOUT_MS).',
      )
    }
    else {
      log.info('[migration] Run `./buddy migrate:fresh` to drop and recreate the schema if state is partial.')
    }

    return err(handleError('Migration failed', error))
  }
  finally {
    if (lockHandle) {
      try {
        await lockHandle.release()
      }
      catch {
        // Best effort; advisory locks auto-release on disconnect and
        // SQLite file locks have a staleness fallback. Don't shadow
        // the original failure with a release error.
      }
    }

    await restoreHiddenMigrations(hidden)
    releaseRunCorpus(run)
  }
}

/** The `.sql` and `.ts` migration files directly in a corpus directory, the set the runner reads. */
function listCorpusFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter(file => isMigrationFile(file))
  }
  catch {
    return []
  }
}

/** Only the `.sql` files in a corpus directory. */
function listSqlCorpusFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter(file => file.endsWith('.sql')).sort()
  }
  catch {
    return []
  }
}

/** Only the TypeScript `.ts` migration files in a corpus directory. */
function listTypeScriptMigrationFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter(file => isTypeScriptMigrationFile(file)).sort()
  }
  catch {
    return []
  }
}

/**
 * The committed migration files the next `buddy migrate` will run: in the
 * corpus, not in the ledger (or, on a fresh SQLite database, the schema dump
 * it loads first), and not owned by a disabled feature.
 *
 * What `buddy migrate --diff` has to show beside the model diff. The model diff
 * compares models with the snapshot, so a database whose ledger is far behind
 * the corpus - 222 files in stacksjs/stacks#2860 - previewed as "your models
 * match the database" while every one of those files was waiting to run.
 * Reads the ledger the way the runner does, so a missing `migrations` table
 * counts as an empty one.
 */
export async function pendingMigrationFiles(): Promise<string[]> {
  // The app's config/database.ts, before anything reads the connection (see `dbConfig`).
  await ensureDatabaseConfigLoaded()

  configureQueryBuilder()
  // The directory the runner executes, resolved the way runDatabaseMigration does.
  const dir = migrationDirectory(getDialect())
  const gated = new Set((await featureGatedMigrationFiles(dir)).map(entry => entry.file))

  let ledger: string[] = []

  try {
    const rows = await db.unsafe('SELECT migration FROM migrations').execute() as unknown
    ledger = (Array.isArray(rows) ? rows : []).map(row => String((row as { migration?: unknown }).migration ?? ''))
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!/no such table|does not exist|doesn't exist/i.test(message))
      throw error
  }

  const schemaDump = findSchemaDumpPath('sqlite')
  if (ledger.length === 0 && getDialect() === 'sqlite' && schemaDump)
    ledger = schemaDumpMigrations(readFileSync(schemaDump, 'utf8'))

  return unrecordedMigrationFiles(listCorpusFiles(dir).filter(file => !gated.has(file)), ledger)
}

/**
 * Tables the recorded migrations create that the database does not have.
 *
 * The ledger-side half of `buddy migrate`'s drift report (stacksjs/stacks#2860):
 * the model probe only knows `app/Models`, this knows every table a recorded
 * file built. Feature-gated files are left out, since the runner never runs
 * them, and a table the framework has since renamed counts as present under
 * its new name.
 */
export async function missingRecordedTables(): Promise<string[]> {
  // The app's config/database.ts, before anything reads the connection (see `dbConfig`).
  await ensureDatabaseConfigLoaded()

  configureQueryBuilder()
  const dialect = getDialect()
  const dir = migrationDirectory(dialect)
  const ledgerDialect = dialect === 'vitess' ? 'mysql' : dialect

  // The gate is passed, not left to be resolved: naming `dir` tells the audit
  // the caller chose the corpus, so it applies no gate of its own. Without it
  // every table of a disabled feature that a recorded file mentions (the
  // `carts` and `authors` of a new app with commerce and cms off) was reported
  // as missing, on a database that was exactly as it should be.
  const { supported, missing, live } = await auditMissingTables({ dir, dialect: ledgerDialect, gate: await featureGateForLedger(dir) })
  if (!supported || missing.length === 0)
    return []

  const renamed = new Map<string, string>()

  for (const rename of frameworkRenamesForThisApp()) {
    for (const table of rename.tables)
      renamed.set(table.from.toLowerCase(), table.to.toLowerCase())
  }

  return missing.filter((table) => {
    // Follow the chain: a table renamed twice is present under its last name.
    const seen = new Set<string>([table])

    for (let current = renamed.get(table); current && !seen.has(current); current = renamed.get(current)) {
      if (live.has(current))
        return false

      seen.add(current)
    }

    return true
  })
}

/**
 * Corpus files the ledger does not record, in run order.
 *
 * Exported for the post-run check in `runDatabaseMigration` and its test.
 */
export function unrecordedMigrationFiles(diskFiles: readonly string[], ledger: readonly string[]): string[] {
  const recorded = new Set(ledger)
  return diskFiles.filter(file => !recorded.has(file)).sort()
}

/**
 * Framework tables that are not part of user models but need to be dropped
 * These include OAuth tables, passkeys, and other framework-managed tables
 */
const FRAMEWORK_TABLES = [
  'oauth_refresh_tokens', // Drop first due to foreign key to oauth_access_tokens
  'oauth_access_tokens',
  'oauth_clients',
  'passkeys',
  'passkey_ceremonies',
  'failed_jobs',
  'jobs',
  'notifications',
  'password_reset_tokens',
]

/**
 * Reset the database (drop all tables)
 */
export async function resetDatabase(): Promise<Result<string, Error>> {
  if (isDestructiveCommandsProhibited())
    return err(new DestructiveCommandProhibitedError('resetDatabase / migrate:fresh / migrate:reset / db:wipe') as Error)

  // The app's config/database.ts, before anything reads the connection (see `dbConfig`).
  await ensureDatabaseConfigLoaded()

  try {
    // Bootstrap BEFORE dropping anything. `migrate:fresh` calls this function
    // first and only reached ensureDatabaseExists() later, from inside
    // runDatabaseMigration(), so a missing database produced eight
    // "Could not drop table X: database ... does not exist" warnings before
    // anything checked whether the database was there at all.
    await ensureDatabaseReady()

    // Configure bun-query-builder with stacks database settings
    configureQueryBuilder()

    const modelsDir = path.userModelsPath()
    const dialect = getDialect()

    // Drop framework tables first (OAuth, passkeys, etc.)
    await dropFrameworkTables(dialect)

    // Then drop user model tables. A vendored framework checkout has no
    // userland app/Models, and bun-query-builder's resetDatabase() answers a
    // missing directory by printing a raw ENOENT stack and then reporting
    // "-- Database reset completed successfully" regardless. Skip the call
    // rather than let it narrate a failure as a success.
    if (existsSync(modelsDir)) {
      await qbResetDatabase(modelsDir, { dialect, preserveMigrationState: true })
    }
    else {
      log.debug(`No models directory at ${modelsDir}; skipping model table drops.`)
    }

    // The framework's own default models have tables in this database too, and
    // leaving them standing is not merely untidy: their Postgres enum types
    // survive with them, and the replay that follows tries to create a type
    // that is still there and dies on the first one it reaches. `fresh` has to
    // mean the whole schema the framework put there, not just the app's half.
    const defaultsDir = defaultModelsPath()
    if (existsSync(defaultsDir))
      await qbResetDatabase(defaultsDir, { dialect, preserveMigrationState: true })
    else
      log.debug(`No framework default models directory at ${defaultsDir}; skipping.`)

    // Every list above comes from the framework or the models. A table only a
    // migration creates (a hand-written `usage_counters`, a service table, an
    // FTS index) survived them, and the replay's `CREATE TABLE IF NOT EXISTS`
    // then kept its rows: `fresh` reported success over the old data.
    await dropRemainingTables(dialect)

    // Postgres enum types outlive the tables that used them: `DROP TABLE`
    // leaves the type behind, and the replay that follows tries to create it
    // again and fails with "type ... already exists". A reset that leaves the
    // database unable to migrate is not a reset.
    if (dialect === 'postgres')
      await dropOrphanedEnumTypes()

    return ok('All tables dropped successfully!')
  }
  catch (error) {
    return err(handleError('Database reset failed', error))
  }
}

/**
 * Drop every enum type no surviving column still uses.
 *
 * Types belonging to tables that were kept are left alone, so this stays safe
 * to call against a database that shares a schema with something else.
 */
async function dropOrphanedEnumTypes(): Promise<void> {
  try {
    const rows = await db.unsafe(`
      SELECT t.typname AS name
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typtype = 'e'
        AND n.nspname = current_schema()
        AND NOT EXISTS (
          SELECT 1 FROM pg_attribute a
          JOIN pg_class c ON c.oid = a.attrelid
          WHERE a.atttypid = t.oid AND c.relkind = 'r' AND NOT a.attisdropped
        )
    `).execute()

    // Drivers disagree on the shape of an empty result - `[]`, `{ rows: [] }`, or

    // a bare undefined - which `UnsafeReturn` does not express: it is declared as

    // the rows alone, so the `.rows` branch narrowed to `never` the moment the

    // `(db)` came off. The union says what the callers already handle.

    const raw = rows as UnsafeRowsResult

    const names: string[] = ((Array.isArray(raw) ? raw : (raw?.rows ?? [])) as Record<string, unknown>[])
      .map(row => String(row.name ?? row.typname ?? ''))
      .filter(Boolean)

    for (const name of names) {
      if (name.includes('\0'))
        continue

      const quoted = `"${name.replaceAll('"', '""')}"`

      try {
        await db.unsafe(`DROP TYPE IF EXISTS ${quoted} CASCADE`).execute()
        log.debug(`Dropped orphaned enum type: ${name}`)
      }
      catch (error) {
        log.warn(`Could not drop enum type ${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  catch (error) {
    // Listing types is best effort: a database that refuses the catalog query
    // still deserves the table drops it already got.
    log.warn(`Could not list enum types to drop: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Drop framework-managed tables (OAuth, passkeys, jobs, etc.)
 */
async function dropFrameworkTables(dialect: 'sqlite' | 'mysql' | 'vitess' | 'postgres'): Promise<void> {
  assertDestructiveCommandAllowed('dropFrameworkTables')
  // Disable foreign key checks for MySQL to avoid constraint issues
  if (dialect === 'mysql' || dialect === 'vitess') {
    try {
      await db.unsafe('SET FOREIGN_KEY_CHECKS = 0').execute()
    }
    catch (error) {
      log.warn(`Could not disable foreign key checks: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Disable foreign key checks for SQLite
  if (dialect === 'sqlite') {
    try {
      await db.unsafe('PRAGMA foreign_keys = OFF').execute()
    }
    catch (error) {
      log.warn(`Could not disable foreign key checks: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  for (const tableName of FRAMEWORK_TABLES) {
    try {
      // SQLite uses double quotes or no quotes, MySQL uses backticks, Postgres uses double quotes with CASCADE
      let dropSql: string

      if (dialect === 'postgres') {
        dropSql = `DROP TABLE IF EXISTS "${tableName}" CASCADE`
      }
      else if (dialect === 'mysql' || dialect === 'vitess') {
        dropSql = `DROP TABLE IF EXISTS \`${tableName}\``
      }
      else {
        // SQLite - use double quotes for identifiers
        dropSql = `DROP TABLE IF EXISTS "${tableName}"`
      }

      log.info(`Dropping framework table: ${tableName}`)

      await db.unsafe(dropSql).execute()

      log.info(`Dropped framework table: ${tableName}`)
    }
    catch (error) {
      // A connection-level failure (database gone, server down, credentials
      // rejected) repeats identically for every remaining table. Surface it
      // once and stop, rather than printing the same sentence eight times and
      // then reporting the reset as successful.
      const kind = classifyConnectionError(error)
      if (kind === 'missing-database' || kind === 'missing-role' || kind === 'auth-failed' || kind === 'server-unreachable' || kind === 'timeout')
        throw error

      // Anything else is table-specific, most often that it never existed.
      log.warn(`Could not drop table ${tableName}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Re-enable foreign key checks for MySQL
  if (dialect === 'mysql' || dialect === 'vitess') {
    try {
      await db.unsafe('SET FOREIGN_KEY_CHECKS = 1').execute()
    }
    catch (error) {
      log.warn(`Could not re-enable foreign key checks: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Re-enable foreign key checks for SQLite
  if (dialect === 'sqlite') {
    try {
      await db.unsafe('PRAGMA foreign_keys = ON').execute()
    }
    catch (error) {
      log.warn(`Could not re-enable foreign key checks: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * The framework renames that apply to this app: every recorded rename whose
 * old table no model still declares. See `framework-renames.ts`.
 */
function frameworkRenamesForThisApp(): FrameworkRename[] {
  return applicableFrameworkRenames(declaredModelTables())
}

function describeRenames(renames: readonly FrameworkRename[]): string {
  return renames.map(rename => `${rename.id}, ${rename.reference}`).join('; ')
}

/**
 * Carry recorded framework renames into the stored model snapshot.
 *
 * The snapshot is the baseline the differ reads instead of the database, so an
 * app upgrading across a rename holds one that still describes the old names,
 * and the differ proposes dropping them - on every run, fresh database or
 * not. Rewritten under the new names it describes the schema the app already
 * has, and the diff goes quiet.
 *
 * With `persist` the corrected snapshot replaces the stored one. Without it
 * nothing is written, and the corrected plan is returned for a dry run to diff
 * against. Either way `plan` is the corrected plan, or undefined when there was
 * nothing to correct.
 */
export function catchUpSnapshotFrameworkRenames(options: { persist: boolean, guard?: GenerationFileGuard }): { changes: string[], plan?: MigrationPlan } {
  configureQueryBuilder()
  const dialect = getQbDialect()
  const stored = readStoredMigrationPlan(dialect)
  if (!stored)
    return { changes: [] }

  const renames = frameworkRenamesForThisApp()
  if (renames.length === 0)
    return { changes: [] }

  const { plan, changes } = applyFrameworkRenamesToPlan(stored, renames)
  if (changes.length === 0)
    return { changes }

  if (options.persist) {
    writeGenerationSnapshot(plan, dialect, options.guard)
    log.info(`[migration] Updated the model snapshot for framework renames (${describeRenames(renames)}): ${changes.join(', ')}`)
  }
  else {
    log.debug(`[migration] Previewing against the snapshot with framework renames applied: ${changes.join(', ')}`)
  }

  return { changes, plan }
}

/**
 * Carry recorded framework renames into the live database, renaming rather
 * than dropping so rows survive. Idempotent, and a no-op on any database that
 * never had the old names.
 *
 * `buddy migrate` runs it before it diffs and on both sides of the migration
 * files: before, so a pending file written for the new names finds them; after,
 * because an app's own corpus predates the rename and a fresh database gets the
 * OLD tables from it.
 *
 * Throws when an old and a new table both hold rows. That needs a human, and
 * migrating on regardless would leave the app reading the wrong one.
 */
export async function catchUpFrameworkRenames(options: { runner?: RenameSqlRunner } = {}): Promise<DatabaseRenameResult> {
  // The app's config/database.ts, before anything reads the connection (see `dbConfig`).
  await ensureDatabaseConfigLoaded()

  const dialect = toSqlIntrospectionDialect(getDialect())
  if (dialect === 'other')
    return { applied: [], skipped: [] }

  const renames = frameworkRenamesForThisApp()
  if (renames.length === 0)
    return { applied: [], skipped: [] }

  const runner: RenameSqlRunner = options.runner ?? (async (sql: string) => {
    const result = await db.unsafe(sql).execute()
    return Array.isArray(result) ? result : []
  })

  const result = await applyFrameworkRenamesToDatabase(runner, dialect, renames)
  if (result.applied.length > 0)
    log.info(`[migration] Applied framework renames to the database (${describeRenames(renames)}): ${result.applied.join(', ')}`)
  for (const skipped of result.skipped)
    log.warn(`[migration] Framework rename not applied: ${skipped}`)
  return result
}

/**
 * Generate migrations based on model changes.
 *
 * Compares the current `app/Models/*` definitions to the stored snapshot
 * (`.qb/model-snapshot.<dialect>.json`) via bun-query-builder, then — if
 * there are changes — writes the resulting ALTER/CREATE/DROP statements
 * out to a fresh file in the active dialect's migration corpus. Each statement is
 * grouped by table + DDL verb and lands in its own file using the
 * runner's existing naming convention so it picks them up the same way
 * as a hand-written migration.
 *
 * Without this write step the qb generator stages the diff in memory but
 * the runner never sees it, so model edits silently no-op'd — defeating
 * the "models are the source of truth" promise.
 */
export interface GenerateMigrationsOptions {
  guard?: GenerationFileGuard
  /** Refuse potentially destructive changes before persisting generated SQL. Default true. */
  allowDestructive?: boolean
  /** Register ignored generated SQL with Git as intent-to-add. Default true. */
  trackIgnored?: boolean
  /**
   * Emit data-preserving `RENAME COLUMN` for unambiguous detected renames
   * (default true). False forces literal DROP + ADD. Falls back to the
   * `STACKS_MIGRATE_NO_RENAME` env flag (set by the `buddy migrate` command
   * across the action subprocess boundary).
   */
  applyRenames?: boolean
  /**
   * Diff against the live database instead of the snapshot. Falls back to the
   * `STACKS_MIGRATE_FROM_DB` env flag.
   */
  fromDb?: boolean
  /**
   * Generate into this dialect's corpus and snapshot instead of the attached
   * connection's. No database of that dialect is needed.
   */
  dialect?: GenerationDialect
  /**
   * Leave destructive changes (dropped tables and columns) out of the
   * generated SQL and keep them in the snapshot, so everything else is
   * generated now and they are proposed again next time. Falls back to the
   * `STACKS_MIGRATE_HOLD_DESTRUCTIVE` env flag, which `buddy migrate` sets
   * across the action subprocess boundary when nobody approved them.
   */
  holdBackDestructive?: boolean
}

function holdsBackDestructive(options: GenerateMigrationsOptions): boolean {
  return options.holdBackDestructive ?? process.env.STACKS_MIGRATE_HOLD_DESTRUCTIVE === '1'
}

function resolveGenerateOptions(options: GenerateMigrationsOptions): { applyRenames?: boolean, fromDb?: boolean } {
  const applyRenames = options.applyRenames ?? (process.env.STACKS_MIGRATE_NO_RENAME === '1' ? false : undefined)
  const fromDb = options.fromDb ?? (process.env.STACKS_MIGRATE_FROM_DB === '1' ? true : undefined)
  return { applyRenames, fromDb }
}

/**
 * Preview the pending migration as a list of structured operations WITHOUT
 * writing any files or advancing the snapshot. The `buddy migrate` command
 * uses this (in the interactive parent process) to gate destructive changes
 * behind confirmation before spawning the non-interactive migrate action.
 */
export async function previewPendingMigrations(options: GenerateMigrationsOptions = {}): Promise<MigrationOperation[]> {
  try {
    return await pendingMigrationOperations(options)
  }
  catch (error) {
    // A preview must never block the migrate flow on its own failure — the
    // real generate (with proper error handling) runs right after.
    log.debug(`[migration] preview failed: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

/**
 * The operations the differ would generate, throwing instead of returning an
 * empty list when it cannot tell.
 *
 * `previewPendingMigrations` swallows failures because a preview must not
 * block `buddy migrate`. A check that the committed snapshot matches the
 * models needs the opposite: an empty answer has to mean "nothing pending",
 * never "the differ failed".
 */
export async function pendingMigrationOperations(options: GenerateMigrationsOptions = {}): Promise<MigrationOperation[]> {
  // The app's config/database.ts, before anything reads the connection (see `dbConfig`).
  await ensureDatabaseConfigLoaded()

  if (!options.dialect || options.dialect === attachedDriver())
    return pendingMigrationOperationsForDialect(options)
  if (!(MIGRATION_DIALECTS as readonly string[]).includes(options.dialect))
    throw new Error(`Unknown migration dialect "${options.dialect}". Use one of: ${MIGRATION_DIALECTS.join(', ')}.`)
  if (resolveGenerateOptions(options).fromDb)
    throw new Error(`--from-db diffs against the attached ${attachedDriver()} database, so it cannot inspect ${options.dialect} migrations.`)

  return withGenerationDialect(options.dialect, () => pendingMigrationOperationsForDialect(options))
}

async function pendingMigrationOperationsForDialect(options: GenerateMigrationsOptions): Promise<MigrationOperation[]> {
  configureQueryBuilder()
  const dialect = getDialect()
  const { modelsDir, skip, protectedTables } = prepareMigrationModelsDir()
  if (skip)
    return []

  const { applyRenames, fromDb } = resolveGenerateOptions(options)
  const qbDialect = getQbDialect()
  const result = await generateFromMigrationModels(modelsDir, {
    dialect: qbDialect,
    vitessSharded: qbDialect === 'vitess' ? isVitessSharded(dbConfig.connections.vitess.sharded) : undefined,
    dryRun: true,
    applyRenames,
    fromDb,
  })
  // A preview writes nothing, so a snapshot that predates a framework rename is
  // corrected in memory and the models' plan diffed against that, which is the
  // same diff the real generate produces after persisting the correction.
  // (Pointing the library at a corrected copy on disk does not survive: loading
  // the models reconfigures it back to the real snapshot directory.)
  const corrected = fromDb ? undefined : catchUpSnapshotFrameworkRenames({ persist: false }).plan
  if (corrected && result.plan)
    result.operations = generateDiffOperations(corrected, result.plan, { applyRenames, dryRun: true }).operations
  return relevantMigrationOperations(result.operations ?? [], protectedTables)
}

async function relevantMigrationOperations(source: MigrationOperation[], protectedTables: string[]): Promise<MigrationOperation[]> {
  // Tables the framework creates itself are never generated, so they are
  // never pending either (see `withoutRuntimeOwnedTableSql`). One an app model
  // owns instead (`appOwnedAuthTables`) is the app's to generate.
  const runtimeOwned = new Set(runtimeOwnedTables(appOwnedAuthTables().keys()))
  let operations = source.filter(op => !runtimeOwned.has(op.table.toLowerCase()))
  // Protected tables are never dropped (see `withoutProtectedTableDropSql`),
  // so they must not appear in the confirmation gate either — sixty phantom
  // drops would train the user to approve a prompt that is, on any other run,
  // worth reading.
  if (protectedTables.length > 0) {
    const excluded = new Set(protectedTables.map(table => table.toLowerCase()))
    operations = operations.filter(
      (op: MigrationOperation) => !(op.kind === 'drop_table' && excluded.has(op.table.toLowerCase())),
    )
  }
  // Framework-managed columns (trait ALTERs, not model `attributes`) are not
  // real strays — don't surface them as destructive drops in the confirmation
  // gate, or migrate never shows "nothing to migrate" (stacksjs/stacks#2075).
  if (!operations.some((op: MigrationOperation) => op.kind === 'drop_column'))
    return operations

  return withoutManagedColumnDrops(operations, await frameworkManagedColumns())
}

/**
 * Where bun-query-builder keeps its model snapshots.
 *
 * It writes to `snapshotDir` (default `.qb`), so this has to read from the same
 * place or the mismatch guard silently checks an empty directory and stops
 * guarding anything. Stacks points it at `storage/framework/database` to keep
 * generated framework state out of the project root.
 */
function snapshotDirLabel(): string {
  return (qbConfig as { snapshotDir?: string } | undefined)?.snapshotDir || qbSnapshotDir()
}

function resolveSnapshotDir(): string {
  const label = snapshotDirLabel()
  // `snapshotDirLabel()` is whatever was handed to `setConfig`, which is already
  // relativised for the library's own `join`. Resolving it the same way keeps
  // reads and writes on the same directory even when it lives outside the
  // release, which is the point of DB_SNAPSHOT_PATH (stacksjs/stacks#2351).
  return isAbsolute(label) ? label : resolve(process.cwd(), label)
}

function snapshotPathFor(dialect: string): string {
  return join(resolveSnapshotDir(), `model-snapshot.${dialect}.json`)
}

function writeGenerationSnapshot(plan: MigrationPlan, dialect: MigrationPlan['dialect'], guard?: GenerationFileGuard): void {
  const file = snapshotPathFor(dialect)
  guard?.beforeWrite(file)
  saveMigrationSnapshot(plan, { dialect })
  guard?.afterWrite(file)
}

function readStoredMigrationPlan(dialect: string): MigrationPlan | undefined {
  const snapshotPath = snapshotPathFor(dialect)
  if (!existsSync(snapshotPath))
    return undefined

  let parsed: unknown

  try {
    parsed = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  }
  catch (error) {
    throw new Error(
      `The migration snapshot is not valid JSON: ${snapshotPath}. Repair or regenerate it before creating migrations.`,
      { cause: error },
    )
  }

  const candidate = parsed && typeof parsed === 'object' && 'plan' in parsed
    ? (parsed as { plan?: unknown }).plan
    : parsed

  if (!candidate || typeof candidate !== 'object' || !Array.isArray((candidate as { tables?: unknown }).tables)) {
    throw new TypeError(
      `The migration snapshot has an invalid structure: ${snapshotPath}. Repair or regenerate it before creating migrations.`,
    )
  }

  return candidate as MigrationPlan
}

export function preserveMigrationPlanTableOrder(
  next: MigrationPlan,
  previous?: MigrationPlan,
): MigrationPlan {
  const orderedByPrevious = <T>(
    values: T[],
    previousValues: T[] | undefined,
    keyFor: (value: T) => string,
  ): T[] => {
    if (!previousValues)
      return [...values]

    const previousOrder = new Map(previousValues.map((value, index) => [keyFor(value), index]))
    const nextOrder = new Map(values.map((value, index) => [keyFor(value), index]))
    const previousCount = previousValues.length
    return [...values].sort((left, right) => {
      const leftKey = keyFor(left)
      const rightKey = keyFor(right)
      const leftOrder = previousOrder.get(leftKey) ?? previousCount + nextOrder.get(leftKey)!
      const rightOrder = previousOrder.get(rightKey) ?? previousCount + nextOrder.get(rightKey)!
      return leftOrder - rightOrder
    })
  }

  const previousTables = new Map(previous?.tables.map(table => [table.table, table]) ?? [])
  const tables = next.tables.map((table) => {
    const previousTable = previousTables.get(table.table)
    const previousColumns = new Map(previousTable?.columns.map(column => [column.name, column]) ?? [])
    return {
      ...table,
      columns: orderedByPrevious(
        table.columns.map((column) => {
          if (
            next.dialect !== 'sqlite'
            || !column.enumTypeName
            || previousColumns.get(column.name)?.enumTypeName
          ) {
            return column
          }

          const portableColumn = { ...column }
          delete portableColumn.enumTypeName
          return portableColumn
        }),
        previousTable?.columns,
        column => column.name,
      ),
      indexes: orderedByPrevious(table.indexes, previousTable?.indexes, index => index.name),
    }
  })

  return {
    ...next,
    tables: orderedByPrevious(tables, previous?.tables, table => table.table),
  }
}

/**
 * Detect a dialect/snapshot mismatch in the snapshot directory. Returns the
 * name of an existing snapshot's dialect when the resolved `dialect` has no
 * snapshot of its own but some OTHER dialect does — the signature of a
 * misconfigured environment that would make `generateMigrations` emit a
 * duplicate migration set. Returns null when there is no snapshot directory yet
 * (fresh project — nothing to protect) or when the resolved dialect already has
 * history.
 */
function detectSnapshotDialectMismatch(dialect: string): string | null {
  const qbDir = resolveSnapshotDir()
  let files: string[]

  try {
    files = readdirSync(qbDir)
  }
  catch {
    return null // no snapshot dir yet — first-ever generate, nothing to clobber
  }

  const snapshotFor = (d: string): string => `model-snapshot.${d}.json`
  if (files.includes(snapshotFor(dialect)))
    return null // resolved dialect already has a snapshot — normal incremental generate

  for (const f of files) {
    const m = /^model-snapshot\.(\w+)\.json$/.exec(f)
    if (m?.[1] && m[1] !== dialect)
      return m[1]
  }

  return null // no snapshots at all for any dialect — nothing to conflict with
}

export async function generateMigrations(options: GenerateMigrationsOptions = {}): Promise<Result<string, Error>> {
  // The app's config/database.ts, before anything reads the connection (see `dbConfig`).
  await ensureDatabaseConfigLoaded()

  // Manual commands, dev and the machine watcher all share the corpus and
  // snapshots, even when no database server is reachable.
  let lock: Awaited<ReturnType<typeof acquireMigrationLock>>

  try {
    const runtime = path.frameworkRuntimePath()
    mkdirSync(runtime, { recursive: true })
    lock = await acquireMigrationLock('sqlite', null, { sqliteLockPath: join(runtime, 'generate-migrations.lock') })
  }
  catch (error) {
    return err(handleError(`Could not lock migration generation: ${error instanceof Error ? error.message : String(error)}`, error))
  }

  try {
    if (!options.dialect || options.dialect === attachedDriver())
      return await generateMigrationsForDialect(options)

    if (!(MIGRATION_DIALECTS as readonly string[]).includes(options.dialect))
      return err(new Error(`Unknown migration dialect "${options.dialect}". Use one of: ${MIGRATION_DIALECTS.join(', ')}.`))
    if (resolveGenerateOptions(options).fromDb)
      return err(new Error(`--from-db diffs against the attached ${attachedDriver()} database, so it cannot generate ${options.dialect} migrations.`))

    return await withGenerationDialect(options.dialect, () => generateMigrationsForDialect(options))
  }
  finally {
    await lock.release()
  }
}

/** Run `work` against the attached dialect, even inside an override. */
function withAttachedDialect<T>(work: () => T): T {
  const previous = generationDialect
  generationDialect = undefined

  try {
    return work()
  }
  finally {
    generationDialect = previous
  }
}

/** Run `work` as if the attached connection were `dialect`, then restore it. */
async function withGenerationDialect<T>(dialect: GenerationDialect, work: () => Promise<T>): Promise<T> {
  const previous = generationDialect
  generationDialect = dialect

  try {
    return await work()
  }
  finally {
    generationDialect = previous
    configureQueryBuilder()
  }
}

/**
 * The dialects that keep a migration corpus besides the attached one, by the
 * snapshot each keeps. The candidates for `--dialect all`.
 */
export async function siblingMigrationDialects(): Promise<GenerationDialect[]> {
  await ensureDatabaseConfigLoaded()
  configureQueryBuilder()
  let files: string[]

  try {
    files = readdirSync(resolveSnapshotDir())
  }
  catch {
    return []
  }

  return MIGRATION_DIALECTS.filter(dialect => dialect !== attachedDriver() && files.includes(`model-snapshot.${dialect}.json`))
}

/**
 * The sibling dialects whose snapshot no longer matches the models: a
 * `generate:migrations --dialect <name>` for each would write something.
 *
 * Reported after an ordinary generate, which only moves the attached dialect.
 * Without it the other corpus fell behind silently, and every local gate stayed
 * green while production was missing the tables (stacksjs/stacks#2949).
 */
export async function dialectsBehindModels(): Promise<GenerationDialect[]> {
  const behind: GenerationDialect[] = []

  for (const dialect of await siblingMigrationDialects()) {
    const changed = await withGenerationDialect(dialect, async () => {
      configureQueryBuilder()
      const { modelsDir, skip } = prepareMigrationModelsDir()
      if (skip)
        return false

      const result = await generateFromMigrationModels(modelsDir, { dialect: getQbDialect(), dryRun: true })
      return Boolean(result.hasChanges)
    }).catch(() => false)
    if (changed)
      behind.push(dialect)
  }

  return behind
}

async function generateMigrationsForDialect(options: GenerateMigrationsOptions): Promise<Result<string, Error>> {
  try {
    // Step-progress at debug — buddy's intro/outro carries the user-
    // visible signal. On a no-op generate we want zero lines between
    // those two; on a real generate the per-file written count below
    // is the meaningful breadcrumb.
    log.debug('Generating migrations...')

    // Configure bun-query-builder with stacks database settings
    configureQueryBuilder()

    const dialect = getDialect()

    // Guard against the dialect footgun (stacksjs/stacks#1927): the qb generator
    // diffs models against `<snapshotDir>/model-snapshot.<dialect>.json`. If the
    // resolved dialect has NO snapshot but another dialect does, the environment is almost
    // certainly misconfigured — most commonly there is no `.env`, so
    // `DB_CONNECTION` defaults to 'sqlite' even though the project's committed
    // migrations + snapshot are Postgres. Generating anyway emits a FULL, second
    // migration set in the wrong dialect (the per-statement dedup in
    // persistGeneratedMigrations is textual and can't match across dialects), which
    // silently collides with the committed migrations. Refuse loudly instead of
    // clobbering; the fix is to set DB_CONNECTION (or add the `.env`).
    // Another dialect's run must have a corpus of its own. Sharing the attached
    // dialect's directory would put two dialects' SQL in one corpus.
    const otherDialect = generationDialect !== undefined && generationDialect !== attachedDriver()

    if (otherDialect) {
      const attachedDir = withAttachedDialect(() => migrationDirectory())
      if (migrationDirectory(dialect) === attachedDir) {
        return err(new Error(
          `Refusing to generate ${dialect} migrations into ${relativeMigrationDirectory(attachedDir)}, which is the ${attachedDriver()} corpus. `
          + `Create ${relativeMigrationDirectory(join(attachedDir, dialect))}/ to give ${dialect} a corpus of its own, then retry.`,
        ))
      }
    }

    const mismatch = detectSnapshotDialectMismatch(dialect)
    const flatMigrationDir = join(process.cwd(), 'database', 'migrations')

    if (mismatch && migrationDirectory(dialect) === flatMigrationDir) {
      const snapshotDir = snapshotDirLabel()
      return err(new Error(
        `Refusing to generate migrations: resolved dialect "${dialect}" has no snapshot in `
        + `${snapshotDir}/, but "${mismatch}" does. DB_CONNECTION is likely unset or wrong `
        + `(missing .env?) - generating now would write a full duplicate migration set in the `
        + `wrong dialect. Set DB_CONNECTION=${mismatch} (or your intended dialect) and retry. To `
        + `intentionally start a new dialect from scratch, remove `
        + `${snapshotDir}/model-snapshot.${mismatch}.json first.`,
      ))
    }
    // Before the stored plan is read: a snapshot that predates a framework
    // rename would otherwise have the differ drop the renamed tables.
    catchUpSnapshotFrameworkRenames({ persist: true, guard: options.guard })

    const storedPlan = readStoredMigrationPlan(getQbDialect())

    const { modelsDir, sources, excludedTables, protectedTables } = prepareMigrationModelsDir()

    if (!sources) {
      if (options.trackIgnored !== false)
        trackIgnoredGeneratedMigrations(migrationDirectory())
      log.debug('No app/Models directory found; using committed framework migrations')
      return ok('Migrations generated')
    }

    const { applyRenames, fromDb } = resolveGenerateOptions(options)
    log.debug(`[migration] Generating migrations for dialect: ${dialect}, models: ${modelsDir}`)
    // The first question asked when an expected table doesn't generate. Cheap
    // to leave in, and it names the flag that answers it.
    if (excludedTables.length > 0) {
      log.debug(
        `[migration] ${excludedTables.length} framework default model(s) out of scope because app/Models defines this app's schema. `
        + `Enable database.models.includeFrameworkDefaults (or STACKS_INCLUDE_FRAMEWORK_MODELS=1) to generate them too.`,
      )
    }
    // dryRun: true — bun-query-builder's own file writer numbers migrations
    // from its own internal counter (1, 2, 3, ...), unaware of any already-
    // committed migration files. On a project with existing migrations that
    // collided with committed files (e.g. a fresh 0000000001-*.sql next to
    // the real 0000000001-*.sql), and `persistGeneratedMigrations` below —
    // which numbers correctly, continuing from the highest existing file —
    // then saw its own content already on disk and silently skipped writing
    // anything. Keeping the qb call dry-run makes `persistGeneratedMigrations`
    // the single place that ever writes a migration file.
    const qbDialect = getQbDialect()
    // With no snapshot, the library reconciles against the live database of
    // that dialect. For a dialect this process is not attached to, that is
    // whatever server the config names for it, possibly not the app's at all,
    // so a new corpus is generated whole from the models instead
    // (stacksjs/stacks#2949).
    const full = otherDialect && !existsSync(snapshotPathFor(qbDialect))
    const result = await generateFromMigrationModels(modelsDir, {
      dialect: qbDialect,
      vitessSharded: qbDialect === 'vitess' ? isVitessSharded(dbConfig.connections.vitess.sharded) : undefined,
      dryRun: true,
      applyRenames,
      fromDb,
      ...(full ? { full: true } : {}),
    })

    if (options.allowDestructive === false || isDestructiveCommandsProhibited()) {
      const operations = await relevantMigrationOperations(result.operations ?? [], protectedTables)
      const destructive = operations.find(operation => operation.destructive)

      if (destructive) {
        if (isDestructiveCommandsProhibited())
          return err(new DestructiveCommandProhibitedError(`generateMigrations (${destructive.table})`) as Error)

        return err(new Error(`Potentially destructive change to ${destructive.table}. Review it with buddy generate:migrations.`))
      }
    }

    // Never write a migration that drops a framework-managed column: those are
    // guaranteed by runtime ALTERs (ensureUsersAuthColumns / ensureUuidColumns),
    // not the model, so the differ re-proposes dropping them every run and a
    // stray `y` destroys auth/billing data (stacksjs/stacks#2075).
    const extensionStatements = await modelDatabaseExtensionStatements(sources.models, dialect)
    let sqlStatements = [...extensionStatements, ...(result.sqlStatements ?? [])]
    if (dialect === 'sqlite')
      sqlStatements = inlineSqliteAddedColumnReferences(sqlStatements, result.plan)
    {
      const runtimeOwned = withoutRuntimeOwnedTableSql(sqlStatements, runtimeOwnedTables(appOwnedAuthTables().keys()))
      if (runtimeOwned.removed.length > 0)
        log.debug(`[migration] Left out ${runtimeOwned.removed.length} generated statement(s) for tables the framework creates itself`)
      sqlStatements = runtimeOwned.statements
    }

    if (result.hasChanges && sqlStatements.length > 0) {
      const filtered = withoutManagedColumnDropSql(sqlStatements, await frameworkManagedColumns(), result.operations ?? [])
      if (filtered.removed.length > 0)
        log.debug(`[migration] Skipped ${filtered.removed.length} generated drop(s) of framework-managed column(s) (stacksjs/stacks#2075)`)
      sqlStatements = filtered.statements
    }

    // Same idea one level up: framework defaults that are out of scope because
    // this app has its own models must not be read as tables the app deleted,
    // and neither must the trait pivots that left scope alongside them.
    // Said out loud rather than at debug — an app upgrading into #2220's fix
    // sees its table count fall by sixty, and should know why nothing dropped.
    if (result.hasChanges && sqlStatements.length > 0 && protectedTables.length > 0) {
      const filtered = withoutProtectedTableDropSql(sqlStatements, protectedTables, result.operations ?? [])

      if (filtered.removed.length > 0) {
        log.info(
          `[migration] Left ${filtered.removed.length} framework-owned table(s) in place rather than dropping them. `
          + `They are no longer generated because app/Models defines this app's schema; the tables and their data are untouched. `
          + `Set database.models.includeFrameworkDefaults to keep generating them (stacksjs/stacks#2220).`,
        )
      }

      sqlStatements = filtered.statements
    }

    // An ALTER that names an enum type nothing creates cannot run, and writing
    // it means every later `migrate` stops there. bun-query-builder qualifies an
    // enum type as `<table>_<column>_type` when it creates the table but has
    // emitted the bare `<column>_type` on the ALTER path, so a diff touching an
    // existing enum column produces exactly that. Dropping those statements
    // leaves the column as it is, which is what it already was.
    if (result.hasChanges && sqlStatements.length > 0) {
      const dangling = findDanglingTypeReferences(sqlStatements)

      if (dangling.length > 0) {
        // Create the type rather than dropping the statement that needs it.
        // The values are in the plan - the model declared them - so the enum
        // this ALTER wants can simply be defined ahead of it. Dropping the
        // statement left the column as whatever it already was, which meant a
        // model change silently did not happen.
        const created = createMissingEnumTypes(dangling, result.plan)

        if (created.statements.length > 0) {
          sqlStatements = [...created.statements, ...sqlStatements]
          log.debug(`[migration] Created ${created.statements.length} enum type(s) an ALTER needed: ${created.defined.join(', ')}`)
        }

        // Anything still undefined has no values to build it from, and an ALTER
        // naming a type nothing creates cannot run - it would stop every later
        // migration at that file. Those are still dropped, and still said out
        // loud, because the column keeps whatever it already was.
        const unresolved = dangling.filter(name => !created.defined.includes(name))

        if (unresolved.length > 0) {
          const before = sqlStatements.length
          sqlStatements = sqlStatements.filter((statement: string) => !referencesUndefinedType(statement, unresolved))
          log.warn(
            `[migration] Skipped ${before - sqlStatements.length} generated statement(s) referencing enum type(s) `
            + `nothing creates and no model defines values for (${unresolved.slice(0, 3).join(', ')}${unresolved.length > 3 ? ', …' : ''}).`,
          )
        }
      }
    }

    // A userland model replaces a framework default rather than extending it,
    // so a model written without knowing the framework ships one of the same
    // name generates a migration that drops that table's columns while the
    // framework's own code goes on reading them. Refused rather than written:
    // this one applies cleanly and says nothing until a page that has always
    // worked stops finding a column. See `shadowed-models.ts`.
    if (result.hasChanges && sqlStatements.length > 0 && !shadowDropsAllowed()) {
      const drops = findShadowedColumnDrops(sqlStatements, sources.shadowed)

      if (drops.length > 0)
        return err(new Error(shadowedDropMessage(drops)))
    }

    // Destructive changes nobody approved are left out, and everything else
    // goes ahead. They stay in the snapshot (below), so the next run proposes
    // them again. See `held-back-changes.ts`.
    let heldBack: MigrationOperation[] = []

    if (holdsBackDestructive(options) && result.hasChanges && sqlStatements.length > 0) {
      const relevant = await relevantMigrationOperations(result.operations ?? [], protectedTables)
      const split = holdBackDestructiveChanges(sqlStatements, relevant)
      sqlStatements = split.statements
      heldBack = split.held

      if (heldBack.length > 0) {
        log.warn(`[migration] Held back ${heldBack.length} change${heldBack.length === 1 ? '' : 's'} that would delete data. Everything else was generated:`)
        for (const operation of heldBack)
          log.warn(`  • ${describeHeldBackChange(operation)}`)
        log.info('  Apply them with `./buddy migrate --force` once you are sure the data is not needed.')
      }
    }

    if (result.hasChanges || extensionStatements.length > 0) {
      const dir = migrationDirectory()
      const tsCommittedSql: string[] = []

      try {
        const schemaDialect = getDialect() === 'postgres' ? 'postgres' : getDialect() === 'mysql' ? 'mysql' : 'sqlite'

        for (const f of readdirSync(dir).filter(f => isTypeScriptMigrationFile(f)).sort()) {
          const compiled = await compileTypeScriptMigrationSql(join(dir, f), schemaDialect)
          if (compiled.length > 0)
            tsCommittedSql.push(`${compiled.join(';\n')};\n`)
        }
      }
      catch { /* directory missing or compilation unavailable — fall back to static scan */ }
      const candidates = await shouldEmitTypeScriptMigrations()
        ? await compileCreateCandidates(result.plan, sqlStatements)
        : undefined
      const written = persistGeneratedMigrations(sqlStatements, storedPlan, await claimedMigrationNames(dir), options.guard, !fromDb, tsCommittedSql, candidates)
      // Only announce when we actually wrote files. `hasChanges` can be
      // true while `written === 0` if the qb diff restated statements
      // already covered by committed migrations — that's a no-op from
      // the user's perspective, so stay quiet.
      if (written > 0)
        log.success(`Generated ${written} migration file${written === 1 ? '' : 's'}`)
      else
        log.debug('Migration generation produced no new files (already up to date)')
    }
    else {
      log.debug('No changes detected')
    }

    if (options.trackIgnored !== false)
      trackIgnoredGeneratedMigrations(migrationDirectory())

    const outOfScope = sources.outOfScopeRelations
    if (outOfScope.length > 0)
      log.warn(outOfScopeRelationMessage(outOfScope))

    // BQB is intentionally called in dry-run mode because Stacks owns file
    // naming/persistence. Advance its model snapshot only after that writer
    // succeeds, otherwise every run diffs against stale model state and model
    // removals can never be observed.
    const stablePlan = preserveMigrationPlanTableOrder(
      planKeepingHeldBackChanges(result.plan, storedPlan, heldBack),
      storedPlan,
    )
    if (!storedPlan || JSON.stringify(stablePlan) !== JSON.stringify(storedPlan))
      writeGenerationSnapshot(stablePlan, getQbDialect(), options.guard)
    else
      log.debug('Model snapshot unchanged')

    return ok('Migrations generated')
  }
  catch (error) {
    /*
     * The cause, in the message.
     *
     * `handleError` records the underlying error in the log and returns a
     * `Error` whose message is the summary - so a caller that prints the result
     * gets "Migration generation failed" and nothing about *what* failed. That
     * is a sentence somebody debugs for an hour: the real answer is usually one
     * Postgres line, and it was three frames away the whole time.
     */
    const because = error instanceof Error ? error.message : String(error)

    return err(handleError(`Migration generation failed: ${because}`, error))
  }
}

/**
 * Write generated SQL to the active dialect's corpus so the runner picks it up.
 * Returns the number of files written.
 */
/**
 * Enum types a generated corpus USES but never DEFINES.
 *
 * Postgres enums have to exist before a column can be typed with them, so a
 * dangling reference is a guaranteed mid-migration failure rather than a
 * cosmetic problem.
 */

/**
 * Whether a statement references one of the enum types nothing creates.
 *
 * Matches on the quoted name so a column or table that merely contains the same
 * word is not caught.
 */
export function referencesUndefinedType(statement: string, dangling: string[]): boolean {
  return dangling.some(name => statement.includes(`"${name}"`))
}

const BUILTIN_POSTGRES_TYPES = new Set([
  'bigint', 'bigserial', 'bit', 'bool', 'boolean', 'box', 'bytea',
  'char', 'character', 'character varying', 'cidr', 'circle', 'citext',
  'date', 'decimal', 'double precision', 'float4', 'float8',
  'inet', 'int', 'int2', 'int4', 'int8', 'integer', 'interval',
  'json', 'jsonb', 'line', 'lseg', 'macaddr', 'macaddr8', 'money',
  'numeric', 'oid', 'path', 'pg_lsn', 'point', 'polygon', 'real',
  'serial', 'serial2', 'serial4', 'serial8', 'smallint', 'smallserial',
  'text', 'time', 'timestamp', 'timestamptz', 'timetz', 'tsquery', 'tsvector',
  'txid_snapshot', 'uuid', 'varbit', 'varchar', 'xml',
])

const TABLE_CONSTRAINT_HEAD_RE = /^\s*(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT|KEY|INDEX)\b/i

function splitTopLevelSqlList(body: string): string[] {
  const parts: string[] = []
  let depth = 0
  let inSingleQuote = false
  let current = ''

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!

    if (ch === '\'') {
      current += ch

      if (inSingleQuote && body[i + 1] === '\'') {
        current += '\''
        i++
      }
      else {
        inSingleQuote = !inSingleQuote
      }
      continue
    }

    if (!inSingleQuote) {
      if (ch === '(')
        depth++
      else if (ch === ')')
        depth = Math.max(0, depth - 1)
      else if (ch === ',' && depth === 0) {
        parts.push(current)
        current = ''
        continue
      }
    }

    current += ch
  }

  parts.push(current)
  return parts
}

/**
 * Custom Postgres enum type names referenced by column definitions or ALTERs
 * (`CREATE TABLE ... ("col" "my_enum")`, `ADD COLUMN "col" "my_enum"`,
 * `ALTER COLUMN "col" TYPE "my_enum"`), lowercased.
 *
 * Built-in Postgres types are unquoted (and excluded even if quoted), so only
 * user/enum types are returned (stacksjs/stacks#3715).
 */
export function enumTypesReferencedBy(statements: readonly string[]): Set<string> {
  const referenced = new Set<string>()
  const record = (raw: string | undefined): void => {
    const lower = raw?.trim().toLowerCase()
    if (lower && !BUILTIN_POSTGRES_TYPES.has(lower))
      referenced.add(lower)
  }

  for (const statement of statements) {
    for (const match of statement.matchAll(/\bTYPE\s+(?:"[^"]+"\.)?"([^"]+)"/gi))
      record(match[1])

    for (const match of statement.matchAll(/\bADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?"[^"]+"\s+(?:"[^"]+"\.)?"([^"]+)"/gi))
      record(match[1])

    const createBody = statement.match(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["'`]?\w+["'`]?\.)?["'`]?\w+["'`]?\s*\(([\s\S]*)\)\s*;?\s*$/i)?.[1]

    if (createBody) {
      for (const rawPart of splitTopLevelSqlList(createBody)) {
        const part = rawPart.trim()
        if (!part || TABLE_CONSTRAINT_HEAD_RE.test(part))
          continue

        const colType = part.match(/^"[^"]+"\s+(?:"[^"]+"\.)?"([^"]+)"/)
        if (colType?.[1])
          record(colType[1])
      }
    }
  }

  return referenced
}

/**
 * Guarantee that every Postgres migration written by `regenerateMigrationCorpus`
 * only references enum types already created by a migration that sorts strictly
 * before it (or earlier in the same file) (stacksjs/stacks#3715).
 *
 * When a preserved type migration sorts AFTER a written table migration (for
 * example `1796875103816-create-map_themes-table.sql` before an older
 * `1796875103817-create-database-types.sql`), prepends the idempotent guarded
 * `CREATE TYPE` statement into the migration that needs it so a fresh Postgres
 * database never fails with `type "<name>" does not exist`.
 */
export function ensurePostgresEnumTypesBeforeUse(input: {
  stayingFiles: ReadonlyArray<{ name: string, definedTypes: ReadonlySet<string> }>
  writtenGroups: Array<{ name: string, statements: string[] }>
  availableTypeStatements: ReadonlyMap<string, string>
  plan?: MigrationPlanLike
}): string[] {

  const prependedTypes: string[] = []
  const timeline: Array<
    | { kind: 'staying', name: string, definedTypes: ReadonlySet<string> }
    | { kind: 'written', name: string, group: { name: string, statements: string[] } }
  > = [
    ...input.stayingFiles.map(file => ({ kind: 'staying' as const, name: file.name, definedTypes: file.definedTypes })),
    ...input.writtenGroups.map(group => ({ kind: 'written' as const, name: group.name, group })),
  ].sort((a, b) => a.name.localeCompare(b.name))

  const definedBefore = new Set<string>()

  for (const entry of timeline) {
    if (entry.kind === 'staying') {
      for (const typeName of entry.definedTypes)
        definedBefore.add(typeName.toLowerCase())
      continue
    }

    const ownBeforeUse = new Set<string>()
    const missingForFile: string[] = []

    for (const stmt of entry.group.statements) {
      for (const created of enumTypesCreatedBy([stmt]))
        ownBeforeUse.add(created.toLowerCase())

      for (const used of enumTypesReferencedBy([stmt])) {
        if (!definedBefore.has(used) && !ownBeforeUse.has(used) && !missingForFile.includes(used))
          missingForFile.push(used)
      }
    }

    if (missingForFile.length > 0) {
      const toPrepend: string[] = []

      for (const typeName of missingForFile) {
        const direct = input.availableTypeStatements.get(typeName)

        if (direct) {
          toPrepend.push(direct)
          definedBefore.add(typeName)
          prependedTypes.push(typeName)
        }
        else {
          const fallback = createMissingEnumTypes([typeName], input.plan)

          if (fallback.statements.length > 0) {
            toPrepend.push(...fallback.statements)
            definedBefore.add(typeName)
            prependedTypes.push(typeName)
          }
        }
      }

      if (toPrepend.length > 0)
        entry.group.statements = [...toPrepend, ...entry.group.statements]
    }

    for (const created of enumTypesCreatedBy(entry.group.statements))
      definedBefore.add(created.toLowerCase())
  }

  return prependedTypes
}

export function findDanglingTypeReferences(statements: string[]): string[] {
  const defined = new Set<string>()
  const referenced = new Set<string>()

  for (const statement of statements) {
    for (const match of statement.matchAll(/CREATE\s+TYPE\s+"([^"]+)"/gi))
      defined.add(match[1]!)

    // `ALTER COLUMN "x" TYPE "y"` and `"col" "y" not null` both land here; only
    // quoted names are considered, so built-ins like bigint are never flagged.
    for (const match of statement.matchAll(/\bTYPE\s+"([^"]+)"/gi))
      referenced.add(match[1]!)
  }

  return [...referenced].filter(name => !defined.has(name)).sort()
}

interface MigrationPlanColumn {
  name?: string
  references?: {
    table?: string
    column?: string
  }
  enumValues?: string[]
}

/**
 * Define the enum types an ALTER needs but nothing in the batch creates.
 *
 * Postgres enum columns are backed by a named type, and bun-query-builder names
 * it `<table>_<column>_type` when it creates the table. A column that becomes an
 * enum *later* gets an `ALTER … TYPE "<table>_<column>_type"` naming a type that
 * was never created, because the `CREATE TYPE` only ever accompanied a
 * `CREATE TABLE`.
 *
 * The values are right there in the plan - the model declared them - so the type
 * can be created instead of the statement being thrown away. Throwing it away
 * left the column as it was, so a model change quietly did not happen and the
 * next diff proposed the same thing again forever.
 */
export function createMissingEnumTypes(
  dangling: string[],
  plan: MigrationPlanLike | undefined,
): { statements: string[], defined: string[] } {
  if (dangling.length === 0)
    return { statements: [], defined: [] }

  // Every enum column in the plan, keyed by the type name the driver would use.
  const values = new Map<string, string[]>()
  for (const table of plan?.tables ?? []) {
    if (!table.table)
      continue

    for (const column of table.columns ?? []) {
      if (!column.name || !column.enumValues?.length)
        continue

      values.set(`${table.table}_${column.name}_type`, column.enumValues)
    }
  }

  const statements: string[] = []
  const defined: string[] = []

  for (const name of dangling) {
    const members = values.get(name)
    if (!members?.length)
      continue

    // `IF NOT EXISTS` is not available on CREATE TYPE, so the guard is a DO
    // block: the type may already exist on a database that ran an earlier
    // version of this migration, and failing there would stop the run.
    const literals = members.map(member => `'${String(member).replaceAll('\'', '\'\'')}'`).join(', ')
    // The guard terminates what it emits when it appends the `ADD VALUE`
    // assertions, so the `;` is only added when it is missing. Adding it
    // unconditionally left an empty statement at the end of the file.
    const guarded = guardPostgresEnumTypes(`CREATE TYPE "${name}" AS ENUM (${literals})`)
    statements.push(guarded.endsWith(';') ? guarded : `${guarded};`)
    defined.push(name)
  }

  return { statements, defined }
}

interface MigrationPlanTable {
  table?: string
  columns?: MigrationPlanColumn[]
}

interface MigrationPlanLike {
  tables?: MigrationPlanTable[]
}

/**
 * SQLite supports a nullable foreign key on `ADD COLUMN`, but not a later
 * `ADD CONSTRAINT`. bun-query-builder emits the new relation column without
 * its reference on incremental SQLite diffs, leaving the live schema weaker
 * than the model. Recover the reference from the generated current plan and
 * declare it inline while the column is added.
 */
export function inlineSqliteAddedColumnReferences(
  statements: string[],
  plan: MigrationPlanLike | undefined,
): string[] {
  const references = new Map<string, { table: string, column: string }>()

  for (const table of plan?.tables ?? []) {
    if (!table.table)
      continue

    for (const column of table.columns ?? []) {
      const reference = column.references
      if (!column.name || !reference?.table || !reference.column)
        continue

      references.set(`${table.table}.${column.name}`, {
        table: reference.table,
        column: reference.column,
      })
    }
  }

  if (references.size === 0)
    return statements

  return statements.map((statement) => {
    if (/\bREFERENCES\b/i.test(statement))
      return statement

    const match = statement.match(/^(\s*ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+ADD\s+COLUMN\s+["`]?(\w+)["`]?\s+)([\s\S]*?)(;?\s*)$/i)
    const reference = match?.[2] && match[3]
      ? references.get(`${match[2]}.${match[3]}`)
      : undefined
    if (!match || !reference)
      return statement

    return `${match[1]}${match[4]!.trimEnd()} REFERENCES "${reference.table}"("${reference.column}")${match[5]}`
  })
}

/**
 * Header stamped onto every file `regenerateMigrationCorpus` writes.
 *
 * It is the only thing that distinguishes a file the generator can recreate
 * from one a person wrote. Without it, "rebuild the corpus from the models"
 * deleted migrations that no model describes and no rerun could ever bring
 * back — a `DROP COLUMN` enforcing a privacy invariant, say
 * (stacksjs/stacks#2234).
 *
 * A leading comment is safe to prepend: `sqlStatementsOf` strips comments
 * before splitting on `;`, precisely so a file that opens with a header does
 * not glue it onto the first statement.
 */
export { GENERATED_MIGRATION_MARKER, isGeneratedMigration } from './generated-migration-marker'

/**
 * The tables a statement ACTS ON — the target of a CREATE/ALTER/DROP TABLE or
 * a CREATE INDEX.
 *
 * Deliberately not "every table the statement mentions". A `REFERENCES users`
 * in a foreign key makes `users` a table the statement depends on, not one it
 * changes, and counting it would tie half the corpus to whatever table the app
 * happens to point its foreign keys at.
 */
export function tablesOperatedOn(sql: string): string[] {
  const tables = new Set<string>()

  for (const statement of sqlStatementsOf(sql)) {
    const stmt = statement.trim()
    const direct = stmt.match(/^(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|TRUNCATE\s+TABLE)\s+["'`]?(\w+)["'`]?/i)

    if (direct?.[1]) {
      tables.add(direct[1].toLowerCase())
      continue
    }

    const index = stmt.match(/^CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+\S+\s+ON\s+["'`]?(\w+)["'`]?/i)
    if (index?.[1])
      tables.add(index[1].toLowerCase())
  }

  return [...tables]
}

/**
 * What a migration file does, in the terms `regenerateMigrationCorpus` needs to
 * decide whether a regenerated corpus can stand in for it.
 *
 * `tablesOperatedOn` answers that for files that create or alter tables. It
 * says nothing about the three shapes a long-lived corpus accumulates around
 * them, and "names no table" used to mean "keep, because nothing proves it is
 * ours" for all three:
 *
 *   - a types-only file (`CREATE TYPE ... AS ENUM` behind a `DO` guard,
 *     `ALTER TYPE ... ADD VALUE`), which is obsolete once the regenerated
 *     corpus declares every one of those types itself;
 *   - a file that only drops indexes, which is history: a database built from
 *     the regenerated corpus never had them;
 *   - a data-only file (`DELETE` / `UPDATE`), which is a no-op on a database
 *     the regenerated corpus has just built, because every table starts empty.
 *
 * `seedTables` is the one shape that is never obsolete: `INSERT ... VALUES` and
 * `COPY` can be reference data no model describes.
 */
export interface MigrationContent {
  /** Enum types the file creates or extends, lowercased. */
  types: string[]
  /** Enum types the file drops, lowercased. */
  droppedTypes: string[]
  /** Indexes the file drops, lowercased. */
  droppedIndexes: string[]
  /** Indexes the file creates, lowercased. */
  createdIndexes: string[]
  /** Tables a `DELETE` / `UPDATE` / `TRUNCATE` targets, lowercased. */
  dataTables: string[]
  /** Tables an `INSERT ... VALUES` / `COPY ... FROM` fills, lowercased. */
  seedTables: string[]
  /** Tables the file creates, lowercased. */
  createdTables: string[]
  /**
   * Whether anything else is in the file: table DDL, an `INSERT ... SELECT`
   * copying between tables, or a statement this does not recognise.
   */
  other: boolean
}

const IDENTIFIER = SQL_IDENTIFIER
const NEUTRAL_STATEMENT = /^(?:BEGIN|COMMIT|END|PRAGMA|SET|SELECT\s+1\s*$|COMMENT\s+ON)\b/i
const MIG_CREATE_TYPE_ENUM_RE = new RegExp(String.raw`^CREATE\s+TYPE\s+${IDENTIFIER}\s+AS\s+ENUM\b`, 'i')
const MIG_ALTER_TYPE_ADD_VALUE_RE = new RegExp(String.raw`^ALTER\s+TYPE\s+${IDENTIFIER}\s+ADD\s+VALUE\b`, 'i')
const MIG_DROP_TYPE_RE = new RegExp(String.raw`^DROP\s+TYPE\s+(?:IF\s+EXISTS\s+)?${IDENTIFIER}`, 'i')
const MIG_DROP_INDEX_RE = new RegExp(String.raw`^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?${IDENTIFIER}`, 'i')
const MIG_DML_TABLE_RE = new RegExp(String.raw`^(?:DELETE\s+FROM|UPDATE|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?${IDENTIFIER}`, 'i')
const MIG_COPY_FROM_RE = new RegExp(String.raw`^COPY\s+${IDENTIFIER}[\s\S]*\bFROM\b`, 'i')
const MIG_INSERT_INTO_RE = new RegExp(String.raw`^INSERT\s+(?:OR\s+\w+\s+)?INTO\s+${IDENTIFIER}`, 'i')

export function describeMigrationContent(sql: string): MigrationContent {
  const content: MigrationContent = {
    types: [],
    droppedTypes: [],
    droppedIndexes: [],
    createdIndexes: [],
    dataTables: [],
    seedTables: [],
    createdTables: [],
    other: false,
  }
  const add = (list: string[], name: string | undefined): void => {
    const lower = name?.toLowerCase()
    if (lower && !list.includes(lower))
      list.push(lower)
  }

  const visit = (statement: string): void => {
    const stmt = statement.trim().replace(/;\s*$/, '')
    if (!stmt || NEUTRAL_STATEMENT.test(stmt))
      return

    const guarded = guardedBlockStatements(stmt)

    if (guarded) {
      for (const inner of guarded)
        visit(inner)
      return
    }

    let m = MIG_CREATE_TYPE_ENUM_RE.exec(stmt)
      ?? MIG_ALTER_TYPE_ADD_VALUE_RE.exec(stmt)

    if (m) {
      add(content.types, m[1])
      return
    }

    m = MIG_DROP_TYPE_RE.exec(stmt)

    if (m) {
      add(content.droppedTypes, m[1])
      return
    }

    m = MIG_DROP_INDEX_RE.exec(stmt)

    if (m) {
      add(content.droppedIndexes, m[1])
      return
    }

    m = MIG_DML_TABLE_RE.exec(stmt)

    if (m) {
      add(content.dataTables, m[1])
      return
    }

    m = MIG_COPY_FROM_RE.exec(stmt)

    if (m) {
      add(content.seedTables, m[1])
      return
    }

    m = MIG_INSERT_INTO_RE.exec(stmt)

    if (m) {
      // `INSERT ... SELECT ... FROM other` moves rows that already exist - a
      // SQLite table rebuild is the common case - so it is not reference data.
      // Anything that brings its own values is.
      const copiesRows = /\bSELECT\b[\s\S]*\bFROM\b/i.test(stmt) && !/\bVALUES\b/i.test(stmt)
      if (copiesRows)
        content.other = true
      else
        add(content.seedTables, m[1])
      return
    }

    const shape = indexShape(stmt)

    if (shape) {
      add(content.createdIndexes, shape.name)
      content.other = true
      return
    }

    const created = createdTableName(stmt)
    if (created)
      add(content.createdTables, created)

    content.other = true
  }

  for (const statement of sqlStatementsOf(sql))
    visit(statement)

  return content
}

/**
 * Why a regeneration may replace a file that names no table, or undefined
 * when it may not. See {@link describeMigrationContent}.
 *
 * `keptIndexes` / `keptSeedTables` describe the files that will survive the
 * regeneration whatever happens: dropping an index one of them creates, or
 * clearing a table one of them fills, is not history and stays.
 */
export function obsoleteMigrationReason(
  content: MigrationContent,
  context: { emittedTypes: ReadonlySet<string>, keptIndexes: ReadonlySet<string>, keptSeedTables: ReadonlySet<string> },
): 'types' | 'drop-index' | 'data' | undefined {
  if (content.other || content.seedTables.length > 0)
    return undefined

  const hasTypes = content.types.length > 0 || content.droppedTypes.length > 0
  const hasDrops = content.droppedIndexes.length > 0
  const hasData = content.dataTables.length > 0
  const kinds = [hasTypes, hasDrops, hasData].filter(Boolean).length
  if (kinds !== 1)
    return undefined

  if (hasTypes) {
    // Every type it declares is declared again by the corpus. A type it drops
    // is history either way: the corpus declares the types it wants.
    return content.types.every(type => context.emittedTypes.has(type)) ? 'types' : undefined
  }

  if (hasDrops)
    return content.droppedIndexes.every(index => !context.keptIndexes.has(index)) ? 'drop-index' : undefined

  return content.dataTables.every(table => !context.keptSeedTables.has(table)) ? 'data' : undefined
}

/**
 * The columns a CREATE TABLE statement defines, in order.
 *
 * Splits on top-level commas only, so `DECIMAL(10, 2)` and a multi-column
 * `PRIMARY KEY (a, b)` do not read as column boundaries. Table constraints
 * carry no column name and are skipped.
 */
export function columnsDefinedByCreate(statement: string): string[] {
  const body = statement.match(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?\w+["'`]?\s*\(([\s\S]*)\)\s*;?\s*$/i)?.[1]
  if (!body)
    return []

  const parts: string[] = []
  let depth = 0
  let current = ''

  for (const char of body) {
    if (char === '(')
      depth++
    if (char === ')')
      depth--

    if (char === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }

    current += char
  }

  parts.push(current)

  const constraint = /^\s*(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT|KEY|INDEX)\b/i

  return parts
    .map(part => part.trim())
    .filter(part => part && !constraint.test(part))
    .flatMap(part => part.match(/^["'`]?(\w+)["'`]?/)?.[1] ?? [])
}

/**
 * Which columns of `table` the migrations on disk actually produce.
 *
 * This is "what a database would have after running the corpus", which is not
 * the same as what the models declare - and the gap between those two is the
 * bug this exists to close.
 */
export function columnsProducedByMigrations(dir: string, files: readonly string[], table: string): Set<string> {
  const columns = new Set<string>()
  const target = table.toLowerCase()

  for (const file of [...files].sort()) {
    let content: string

    try {
      content = readFileSync(join(dir, file), 'utf8')
    }
    catch {
      continue
    }

    for (const statement of sqlStatementsOf(content)) {
      const stmt = statement.trim()

      const create = stmt.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?(\w+)["'`]?/i)

      if (create?.[1]?.toLowerCase() === target) {
        for (const column of columnsDefinedByCreate(stmt))
          columns.add(column.toLowerCase())
        continue
      }

      const added = stmt.match(/^ALTER\s+TABLE\s+["'`]?(\w+)["'`]?\s+ADD\s+(?:COLUMN\s+)?["'`]?(\w+)["'`]?/i)
      if (added?.[1]?.toLowerCase() === target && added[2])
        columns.add(added[2].toLowerCase())

      const dropped = stmt.match(/^ALTER\s+TABLE\s+["'`]?(\w+)["'`]?\s+DROP\s+(?:COLUMN\s+)?["'`]?(\w+)["'`]?/i)
      if (dropped?.[1]?.toLowerCase() === target && dropped[2])
        columns.delete(dropped[2].toLowerCase())

      // A SQLite rebuild replaces the table wholesale: whatever the temp table
      // defines is what the real one ends up with.
      const rebuilt = stmt.match(/^ALTER\s+TABLE\s+["'`]?_qb_tmp_(\w+)["'`]?\s+RENAME\s+TO\s+["'`]?(\w+)["'`]?/i)

      if (rebuilt?.[2]?.toLowerCase() === target) {
        const temp = sqlStatementsOf(content).find(s =>
          new RegExp(`^CREATE\\s+TABLE\\s+["'\`]?_qb_tmp_${rebuilt[1]}["'\`]?`, 'i').test(s.trim()),
        )

        if (temp) {
          columns.clear()
          for (const column of columnsDefinedByCreate(temp))
            columns.add(column.toLowerCase())
        }
      }
    }
  }

  return columns
}

/**
 * The ALTERs that bring a historically rooted table up to the model's shape.
 *
 * A rooted table's CREATE lives in preserved history, so regeneration omits
 * the full CREATE it just generated - re-creating the table would sit after
 * authored backfills that already ran against the old shape. That is right
 * for a table whose columns have not changed and SILENTLY WRONG for one that
 * gained some: the new columns were in the omitted CREATE and nowhere else,
 * so no database could ever reach the declared schema, while the snapshot was
 * written as though the whole corpus had been emitted.
 *
 * Observed on a real app: `posts`, `campaigns` and `campaign_sends` were
 * short 20 columns after a full migrate from empty, with the models and the
 * snapshot both insisting they were present.
 *
 * Emitting ADD COLUMN for exactly the gap keeps the root and the backfills in
 * place and still lands the new columns.
 */
export function rootedTableCatchUpStatements(
  createStatement: string,
  existingColumns: ReadonlySet<string>,
): string[] {
  const table = createStatement.match(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?(\w+)["'`]?/i)?.[1]
  if (!table)
    return []

  const body = createStatement.match(/\(([\s\S]*)\)\s*;?\s*$/)?.[1]
  if (!body)
    return []

  const definitions = new Map<string, string>()
  let depth = 0
  let current = ''
  const parts: string[] = []

  for (const char of body) {
    if (char === '(')
      depth++
    if (char === ')')
      depth--

    if (char === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }

    current += char
  }

  parts.push(current)

  const constraint = /^\s*(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE|CHECK|CONSTRAINT|KEY|INDEX)\b/i

  for (const raw of parts) {
    const part = raw.trim()
    if (!part || constraint.test(part))
      continue

    const name = part.match(/^["'`]?(\w+)["'`]?/)?.[1]
    if (name)
      definitions.set(name.toLowerCase(), part)
  }

  const statements: string[] = []

  for (const [name, definition] of definitions) {
    if (existingColumns.has(name))
      continue

    // SQLite refuses ADD COLUMN for PRIMARY KEY, UNIQUE, and AUTOINCREMENT.
    // A column carrying one of those cannot be added after the fact, so it is
    // left out rather than emitted as SQL that fails mid-run.
    if (/\b(?:PRIMARY\s+KEY|UNIQUE|AUTOINCREMENT)\b/i.test(definition))
      continue

    // NOT NULL with no default is the subtle one: SQLite accepts it against an
    // EMPTY table and rejects it against a populated one ("Cannot add a NOT
    // NULL column with default value NULL"), because the existing rows would
    // have nowhere to get a value. Emitting it as written therefore produces a
    // migration that passes in CI, where every table starts empty, and fails
    // on the production database it was written for.
    //
    // The constraint is dropped rather than the column. A missing column
    // breaks every query that names it; a nullable one works and merely holds
    // a weaker rule than the model asks for, which the model is still the
    // source of truth for - a later regenerate emits the table rebuild that
    // tightens it, once there is a value to backfill with.
    const nullable = /\bNOT\s+NULL\b/i.test(definition) && !/\bDEFAULT\b/i.test(definition)
      ? definition.replace(/\s*\bNOT\s+NULL\b/i, '')
      : definition

    statements.push(`ALTER TABLE "${table}" ADD COLUMN ${nullable.trim()}`)
  }

  return statements
}

/** The tables a set of generated statements creates, lowercased. */
export function createdTablesOf(statements: readonly string[]): string[] {
  const tables = new Set<string>()

  for (const statement of statements) {
    const match = statement.trim().match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?(\w+)["'`]?/i)
    if (match?.[1])
      tables.add(match[1].toLowerCase())
  }

  return [...tables]
}

/**
 * Tables whose original CREATE migration is preserved history.
 *
 * A pre-marker corpus can contain a hand-authored or legacy generated CREATE
 * followed by newer generated ALTER files and authored data backfills. A full
 * CREATE appended at the end cannot replace that history because the backfill
 * still runs first. Treat the unmarked CREATE as the schema root and retain
 * its generated follow-up migrations in their existing positions.
 */
export function historicallyRootedTables(dir: string, files: readonly string[]): string[] {
  const tables = new Set<string>()

  for (const file of files) {
    if (isGeneratedMigration(dir, file))
      continue

    try {
      for (const statement of sqlStatementsOf(readFileSync(join(dir, file), 'utf8'))) {
        const match = statement.match(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?(\w+)["'`]?/i)
        if (match?.[1])
          tables.add(match[1].toLowerCase())
      }
    }
    catch {
      // An unreadable file cannot prove a root and is preserved by the normal
      // safety predicate below.
    }
  }

  return [...tables]
}

/**
 * Every table this corpus already defines, however the file was authored.
 *
 * Distinct from {@link historicallyRootedTables}, which deliberately looks only
 * at UNMARKED files to find the roots worth protecting. Here the question is the
 * opposite one: what is the full set of tables a regeneration must reproduce in
 * order to replace this corpus without changing what it describes.
 */
export function tablesDefinedByCorpus(dir: string, files: readonly string[]): string[] {
  const tables = new Set<string>()

  for (const file of files) {
    try {
      for (const statement of sqlStatementsOf(readFileSync(join(dir, file), 'utf8'))) {
        const match = statement.match(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?(\w+)["'`]?/i)
        if (match?.[1])
          tables.add(match[1].toLowerCase())
      }
    }
    catch {
      // Unreadable here means "cannot prove this table exists"; the file is
      // preserved anyway, because it is never in the rebuilt set.
    }
  }

  return [...tables]
}

/** Whether a migration changes a table whose original CREATE is preserved. */
export function migrationTouchesRootedTable(dir: string, file: string, rootedTables: ReadonlySet<string>): boolean {
  try {
    return tablesOperatedOn(readFileSync(join(dir, file), 'utf8'))
      .some(table => rootedTables.has(table.toLowerCase()))
  }
  catch {
    return false
  }
}

/** Allocate monotonically increasing ordinals without displacing preserved history. */
export function allocateMigrationOrdinals(count: number, startAt: number, reserved: ReadonlySet<number>): number[] {
  const ordinals: number[] = []
  let cursor = startAt

  while (ordinals.length < count) {
    if (!reserved.has(cursor))
      ordinals.push(cursor)
    cursor += 1
  }

  return ordinals
}

/**
 * Which existing migrations describe tables the incoming corpus does NOT
 * rebuild.
 *
 * This is the predicate `regenerateMigrationCorpus` needs and, until
 * stacksjs/stacks#2255, did not have. #2234 established the rule — never
 * delete a migration this run cannot recreate — and implemented it as "does
 * the file carry the `@generated` marker". That was a sound proxy while the
 * generator's model scope was fixed. Once #2220 made framework defaults a
 * fallback rather than a merge, it stopped being one: in an app with its own
 * `app/Models`, the migrations for `users`, `jobs`, `failed_jobs`, `payments`,
 * `subscribers` and `teams` all carry the marker and are all outside the
 * scope of any rerun. Regenerating deleted them, and the result looked clean —
 * one tidy file per model — right up until the next deploy dropped the users
 * table.
 *
 * So ask the question directly instead of by proxy: does the corpus about to
 * be written contain every table this file touches? A file is recreatable only
 * if it does. Anything else is preserved, whoever wrote it.
 *
 * A file whose SQL names no table at all (a bare `SELECT 1;` stub, a
 * `CREATE TYPE`) is preserved too — the same "cannot prove it is ours" bias
 * `isGeneratedMigration` takes, for the same reason.
 */
export function migrationsOutsideCorpus(
  dir: string,
  files: readonly string[],
  corpusTables: readonly string[],
): string[] {
  const rebuilt = new Set(corpusTables.map(table => table.toLowerCase()))

  return files.filter((file) => {
    let contents: string

    try {
      contents = readFileSync(join(dir, file), 'utf8')
    }
    catch {
      return true
    }

    const touched = tablesOperatedOn(contents)
    if (touched.length === 0)
      return true

    return touched.some(table => !rebuilt.has(table))
  })
}

/** The leading ordinal in a migration filename, or 0 when it has none. */
function migrationOrdinal(file: string): number {
  const match = file.match(/^(\d+)/)
  return match ? Number(match[1]) : 0
}

export interface FullModelMigration {
  dialect: string
  /** Every statement a database built from nothing would need, in order. */
  statements: string[]
  /** The model plan those statements were generated from. */
  plan: MigrationPlan
  sources: NonNullable<ReturnType<typeof resolveModelSources>>
}

/**
 * The complete SQL the models describe for one dialect, as if no database
 * existed yet.
 *
 * Shared by `migrate:regenerate`, which writes it out as a corpus, and
 * `migrate:align`, which compares it with a live database - so the index names,
 * enum type names and foreign keys the two reason about are the generator's
 * own, not a second derivation of them.
 */
export async function generateFullModelMigration(options: {
  dialect?: string
  /** See `regenerateMigrationCorpus`: widen the model scope to every model. */
  onlyExistingTables?: boolean
} = {}): Promise<Result<FullModelMigration, Error>> {
  // The app's config/database.ts, before anything reads the connection (see `dbConfig`).
  await ensureDatabaseConfigLoaded()
  try {
    const dialect = options.dialect ?? getQbDialect()
    let requestedVitessSharded: boolean | undefined

    if (dialect === 'vitess') {
      try {
        const { config, overridesReady } = await import('@stacksjs/config')
        await overridesReady.catch(() => {})
        requestedVitessSharded = isVitessSharded((config)?.database?.connections?.vitess?.sharded)
      }
      catch {
        requestedVitessSharded = isVitessSharded(dbConfig.connections.vitess.sharded)
      }
    }
    // The caller may regenerate a corpus other than DB_CONNECTION. Configure
    // the generator for that requested target before it selects the DDL
    // driver; otherwise `migrate:regenerate vitess` inherits SQLite's defaults
    // and silently emits the sharded Vitess profile.
    configureQueryBuilder(
      dialect as 'sqlite' | 'mysql' | 'singlestore' | 'vitess' | 'postgres',
      requestedVitessSharded,
    )

    // `forceStage` because of the sentinel written just below: it goes into
    // `sources.dir`, and that has to be a directory this call owns rather than
    // the app's own `app/Models` (stacksjs/stacks#2255).
    // `onlyExistingTables` needs every model in scope so a framework table the
    // app relies on without declaring can still be emitted. The output is
    // narrowed to the corpus afterwards, so this widens what CAN be generated
    // without widening what gets written.
    const sources = resolveModelSources({
      forceStage: true,
      ...(options.onlyExistingTables ? { includeFrameworkDefaults: true } : {}),
    })

    if (!sources) {
      return err(new Error(
        'No models found. Define models in app/Models, or ensure the framework defaults at '
        + 'storage/framework/defaults/app/Models are present.',
      ))
    }

    // Force a FULL emit rather than a diff.
    //
    // With no `.qb` snapshot, the generator falls back to introspecting the
    // LIVE database and emitting the delta against it. That is right for
    // `generate:migrations` and wrong here: regenerating the corpus must
    // describe the whole schema, not "whatever this particular database is
    // currently missing". It also matters for correctness, because the
    // generator's ALTER COLUMN path names enum types `<column>_type` while its
    // CREATE TABLE path names them `<table>_<column>_type`, so a delta against
    // a half-built database produced SQL referencing a type nothing creates.
    //
    // bun-query-builder reads `.qb-migrations.<dialect>.json` from the models
    // directory as a starting state, so an empty plan there means "assume
    // nothing exists". Writing it is only safe because of the `forceStage`
    // above: this call owns its staging directory, so
    // this cannot leak into the user's project. Drop that flag and the sentinel
    // lands in `app/Models` (stacksjs/stacks#2255).
    try {
      writeFileSync(
        join(sources.dir, `.qb-migrations.${dialect}.json`),
        JSON.stringify({ plan: { dialect, tables: [] } }),
      )
    }
    catch { /* fall back to the generator's own previous-state resolution */ }

    // A model snapshot outranks the sentinel above, so move it aside for the
    // duration or a full regeneration silently degrades back into a delta.
    // Resolve it the same way every other reader here does — parking a
    // hardcoded `.qb` path would find nothing and quietly degrade to a delta
    // now that the generator honours `snapshotDir` (bun-query-builder 0.1.63).
    const snapshotPath = join(resolveSnapshotDir(), `model-snapshot.${dialect}.json`)
    const parkedSnapshot = `${snapshotPath}.regenerating`
    let snapshotParked = false

    if (existsSync(snapshotPath)) {
      try {
        renameSync(snapshotPath, parkedSnapshot)
        snapshotParked = true
      }
      catch { /* leave it; the sentinel still helps in the common case */ }
    }

    let result: Awaited<ReturnType<typeof qbGenerateMigration>>

    try {
      result = await qbGenerateMigration(sources.dir, {
        dialect: dialect as 'sqlite' | 'mysql' | 'singlestore' | 'vitess' | 'postgres',
        vitessSharded: requestedVitessSharded,
        dryRun: true,
        full: true,
      })
    }
    finally {
      if (snapshotParked) {
        try { renameSync(parkedSnapshot, snapshotPath) }
        catch { /* the snapshot is a cache; regenerating it is cheap */ }
      }
    }

    const statements = [...await modelDatabaseExtensionStatements(sources.models, dialect), ...(result.sqlStatements ?? [])]
    if (statements.length === 0)
      return err(new Error(`The generator produced no SQL for dialect "${dialect}".`))

    // Never write a corpus we already know will fail. bun-query-builder names
    // an enum type `<table>_<column>_type` when it creates the table, but its
    // ALTER COLUMN path emits the unqualified `<column>_type`, so a generated
    // corpus can reference a type nothing ever creates (observed:
    // `ALTER TABLE "notifications" ALTER COLUMN "type" TYPE "type_type"`,
    // which fails with `type "type_type" does not exist`). Catch it here rather
    // than discovering it 66 files into a migration run.
    const dangling = findDanglingTypeReferences(statements)
    if (dangling.length > 0) {
      return err(new Error(
        `The generator emitted ${dangling.length} reference(s) to enum type(s) it never creates: `
        + `${dangling.slice(0, 5).join(', ')}${dangling.length > 5 ? `, +${dangling.length - 5} more` : ''}. `
        + 'Writing this corpus would fail partway through a migration. This is a bug in the '
        + 'migration generator, not in your models.',
      ))
    }

    return ok({ dialect, statements, plan: result.plan as MigrationPlan, sources })
  }
  catch (error) {
    return err(handleError('Migration generation failed', error))
  }
}

export interface RegeneratedCorpus {
  dialect: string
  /** How many model definitions fed the generation. */
  models: number
  /**
   * The model roots that actually contributed, absolute.
   *
   * Reported because the plan used to claim it had read "app/Models and the
   * framework defaults" unconditionally, which since #2220 is false whenever an
   * app has models of its own — and the count sitting next to that sentence was
   * the only hint that the defaults had contributed nothing
   * (stacksjs/stacks#2255).
   */
  modelRoots: string[]
  /** Files that would be (or were) written, in order. */
  files: Array<{ name: string, statements: number }>
  /** Existing .sql files that would be (or were) removed. */
  removed: string[]
  /**
   * The subset of {@link removed} that names no table: enum type declarations
   * the corpus re-declares, and drops of indexes no surviving file builds.
   */
  removedObsolete: string[]
  /**
   * The subset of {@link removed} that only changes data (`DELETE`, `UPDATE`).
   * A no-op on a database the regenerated corpus builds, since every table
   * starts empty; on a database that ran it, it has already done its work.
   */
  removedDataOnly: string[]
  /**
   * Existing .sql files kept because nothing here can recreate them — for
   * either reason: they carry no `@generated` marker (hand-authored, or
   * emitted before the marker existed), or they describe a table outside this
   * corpus. Callers should show these to the user; a corpus written before the
   * marker shipped will list every file here.
   */
  preserved: string[]
  /**
   * Tables the corpus defines that no model describes, so `onlyExistingTables`
   * could not re-emit them and left their files alone.
   *
   * Named rather than silently skipped: their migrations stay in the previous
   * dialect, which is exactly the condition the caller was trying to clear, and
   * a corpus that is 90% converted looks converted.
   *
   * Always present, empty for every other mode. `Result` is invariant through
   * `mapErr`, so an optional field here would not match the returned object.
   */
  unrebuildable: string[]
  /**
   * The subset of {@link preserved} kept for the second reason: the corpus
   * does not rebuild the tables these files describe.
   *
   * Worth separating in the UI, because the two mean opposite things. An
   * unmarked file is someone's work the generator must not touch; an
   * out-of-scope file is the framework's own schema going unregenerated, and
   * that usually means the model that owned it is no longer in scope
   * (stacksjs/stacks#2255).
   */
  preservedOutOfScope: string[]
  /**
   * The subset of {@link preserved} kept because it inserts or copies rows
   * (`INSERT ... VALUES`, `COPY`). That can be reference data no model
   * describes, so no flag deletes it.
   */
  preservedData: string[]
  /**
   * Kept data files renumbered to run after the corpus, because they fill a
   * table the corpus now creates. The logical name is unchanged.
   */
  relocated: Array<{ from: string, to: string }>
  /** The directory operated on. */
  dir: string
}

/**
 * Rebuild the whole migration corpus for one dialect, from the models.
 *
 * This is the fix for a corpus that cannot run on the configured database.
 * Translating the committed SQLite DDL was never viable: the emission threw
 * away varchar lengths, numeric scale and every foreign key (40 of them are
 * `SELECT 1;` stubs). All of that still exists in the model definitions, so
 * regenerating recovers the intent instead of guessing at it.
 *
 * Unlike `persistGeneratedMigrations`, which appends a diff on top of what is
 * already committed, this produces a COMPLETE corpus numbered from 1 and
 * replaces what is there. Callers are responsible for confirming that with the
 * user, and for refusing when the target database already has migrations
 * recorded against the old filenames.
 *
 * It replaces only files it can recreate — those carrying
 * {@link GENERATED_MIGRATION_MARKER}. Anything else is returned in
 * `preserved` and left on disk. That rule is not advisory: a hand-authored
 * migration has no model behind it, so a rerun can never re-emit it, and
 * deleting one is unrecoverable. Callers wanting the old indiscriminate sweep
 * pass `replaceUnmarked`.
 */
export async function regenerateMigrationCorpus(options: {
  dialect?: string
  dir?: string
  dryRun?: boolean
  /**
   * Also delete files carrying no `@generated` marker.
   *
   * For a corpus written before the marker existed and known to be entirely
   * generator output — otherwise the first run after upgrading preserves
   * everything and writes the new corpus alongside it. Never the default: it
   * is the behaviour that lost hand-authored migrations.
   */
  replaceUnmarked?: boolean
  /**
   * Rebuild exactly the tables the corpus already defines, and nothing else.
   *
   * For changing DIALECT rather than schema. Neither existing route can do it
   * (stacksjs/stacks#2346): the default preserves unmarked files, so
   * wrong-dialect CREATEs survive, and `replaceUnmarked` deletes them but the
   * generator only emits tables whose models the app declares, so a framework
   * table the app relies on without declaring is left behind in the old dialect.
   * Turning on `includeFrameworkDefaults` fixes the dialect by writing the
   * framework's entire schema into the app: measured at 80 files from 78 models
   * for an app that declares five.
   *
   * This is the intersection those two miss. Every model is available to the
   * generator, so any table in the corpus can be emitted correctly, but only the
   * tables already present are written. No new tables, none dropped.
   *
   * A table no model describes cannot be regenerated, so its file is preserved
   * and named in `preserved`. Deleting it would drop a schema nothing can
   * rebuild.
   */
  onlyExistingTables?: boolean
} = {}): Promise<Result<RegeneratedCorpus, Error>> {
  try {
    const generated = await generateFullModelMigration({ dialect: options.dialect, onlyExistingTables: options.onlyExistingTables })
    if (!generated.isOk)
      return err(generated.error)

    const { dialect, statements, plan, sources } = generated.value
    const dir = options.dir ?? migrationDirectory(dialect)

    let groups = groupGeneratedStatements(statements)

    let existing: string[] = []

    try {
      existing = readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
    }
    catch { /* directory does not exist yet */ }

    // Narrow a dialect-only regeneration to the tables already described.
    //
    // Done before the preservation rules below so everything downstream sees the
    // reduced corpus: `createdTablesOf` then reports exactly the corpus tables,
    // so nothing is out of scope and nothing is deleted for describing a table
    // the emit does not cover.
    let unrebuildable: string[] = []

    if (options.onlyExistingTables) {
      const corpusTables = new Set(tablesDefinedByCorpus(dir, existing))
      if (corpusTables.size === 0) {
        return err(new Error(
          `No CREATE TABLE statements found in ${dir}, so there is nothing to regenerate in place. `
          + 'Run `buddy migrate:regenerate <dialect>` without --only-existing-tables to write a corpus from your models.',
        ))
      }

      const emitted = new Set(createdTablesOf(statements).map(table => table.toLowerCase()))
      unrebuildable = [...corpusTables].filter(table => !emitted.has(table)).sort()

      const keptTableStatements = groups.flatMap(group =>
        group.statements.filter((statement) => {
          const table = statementTable(statement)
          return table ? corpusTables.has(table.toLowerCase()) : false
        }),
      )
      const neededEnumTypes = enumTypesReferencedBy(keptTableStatements)

      groups = groups
        .map(group => ({
          ...group,
          statements: group.statements.filter((statement) => {
            if (group.label === 'create-database-extensions')
              return dialect === 'postgres'

            if (group.label === 'create-database-types' || group.label === 'add-enum-values') {
              const declared = describeMigrationContent(statement).types
              return declared.some(typeName => neededEnumTypes.has(typeName))
            }

            const table = statementTable(statement)
            return table ? corpusTables.has(table.toLowerCase()) : false
          }),
        }))
        .filter(group => group.statements.length > 0)

      if (groups.length === 0) {
        return err(new Error(
          `None of the ${corpusTables.size} table(s) in ${dir} have a model behind them, so none can be regenerated. `
          + 'Declare the models, or publish the framework ones with `buddy publish model <Name>`.',
        ))
      }
    }

    // Two independent reasons to keep a file, and a file only gets deleted if
    // neither applies.
    //
    // 1. It carries no `@generated` marker, so a person wrote it and no rerun
    //    can bring it back (stacksjs/stacks#2234). `--replace-unmarked` waives
    //    this for a corpus that predates the marker.
    // 2. It describes a table this corpus does not rebuild
    //    (stacksjs/stacks#2255). No flag waives this one: `--replace-unmarked`
    //    means "these unmarked files are generator output", not "delete the
    //    schema for tables you are not regenerating".
    // `onlyExistingTables` is a dialect change, so the roots are precisely what
    // has to be replaced: preserving them is what leaves wrong-dialect CREATEs
    // on disk. It is safe here in a way `replaceUnmarked` is not, because every
    // table being deleted is one this run has just re-emitted.
    //
    // Files naming no table at all used to be kept by reason 2 ("nothing proves
    // the corpus rebuilds them"), which kept three kinds of file a regenerated
    // corpus does replace: enum type declarations it re-declares, drops of
    // indexes it never builds, and DELETE/UPDATE-only data fixes, which are
    // no-ops on the database the corpus builds. See describeMigrationContent.
    //
    // One kind is never replaced, whatever the flags: reference data. An
    // INSERT ... VALUES or COPY has no model behind it.
    const contents = new Map<string, MigrationContent>()
    const contentOf = (file: string): MigrationContent => {
      let content = contents.get(file)

      if (!content) {
        try {
          content = describeMigrationContent(readFileSync(join(dir, file), 'utf8'))
        }
        catch {
          // Unreadable: cannot prove anything about it, so treat it as opaque.
          content = { types: [], droppedTypes: [], droppedIndexes: [], createdIndexes: [], dataTables: [], seedTables: [], createdTables: [], other: true }
        }

        contents.set(file, content)
      }

      return content
    }
    const namesNoTable = new Set(existing.filter((file) => {
      try {
        return tablesOperatedOn(readFileSync(join(dir, file), 'utf8')).length === 0
      }
      catch {
        return false
      }
    }))

    const seedFiles = new Set(existing.filter(file => contentOf(file).seedTables.length > 0))
    // In replace mode the roots are no longer protected, except a table a kept
    // seed file creates for itself: its rows go in right after its CREATE, and
    // that file is staying.
    const seedRootedTables = options.replaceUnmarked && !options.onlyExistingTables
      ? [...seedFiles].flatMap(file => contentOf(file).createdTables)
      : []
    const rootedTables = new Set(
      options.replaceUnmarked || options.onlyExistingTables ? seedRootedTables : historicallyRootedTables(dir, existing),
    )
    const outOfScopeByTable = new Set(migrationsOutsideCorpus(dir, existing, createdTablesOf(statements)))
    // `replaceUnmarked` and `onlyExistingTables` delete every file regardless
    // of marker. A package's migrations are not this corpus's to rewrite, and
    // the package would not put them back: it ships them, it does not generate
    // them. Excluded from the deletable set rather than rescued afterwards, so
    // no later filter can put them back in.
    const markerDeletable = (options.replaceUnmarked || options.onlyExistingTables
      ? existing
      : existing.filter(file => isGeneratedMigration(dir, file)))
      .filter(file => !isPackageMigration(file))

    // What survives whatever happens to the nameless files, so a drop of an
    // index one of them builds, or a DELETE from a table one of them fills, is
    // not mistaken for history.
    const certainlyKept = existing.filter(file =>
      !markerDeletable.includes(file)
      || seedFiles.has(file)
      || (outOfScopeByTable.has(file) && !namesNoTable.has(file)))
    const emittedTypes = enumTypesCreatedBy(groups.flatMap(group => group.statements))
    const keptIndexes = new Set(certainlyKept.flatMap(file => contentOf(file).createdIndexes))
    const obsolete = new Map<string, 'types' | 'drop-index' | 'data'>()

    for (const file of namesNoTable) {
      // Only rows a kept file inserted EARLIER could be what a data fix was
      // written to clear.
      const keptSeedTables = new Set(certainlyKept
        .filter(kept => migrationOrdinal(kept) < migrationOrdinal(file))
        .flatMap(kept => contentOf(kept).seedTables))
      const reason = obsoleteMigrationReason(contentOf(file), { emittedTypes, keptIndexes, keptSeedTables })
      if (reason)
        obsolete.set(file, reason)
    }

    const outOfScope = new Set([...outOfScopeByTable].filter(file => !obsolete.has(file) && !seedFiles.has(file)))
    const deletable = markerDeletable.filter(file => !seedFiles.has(file))
    const removed = deletable.filter(file => {
      return !outOfScope.has(file) && !migrationTouchesRootedTable(dir, file, rootedTables)
    })
    // SQL regeneration never replaces TypeScript files. Their filenames still
    // reserve ordinals, even when the SQL corpus is being replaced wholesale.
    const typeScriptFiles = listTypeScriptMigrationFiles(dir)
    const preservedSql = existing.filter(file => !removed.includes(file))
    const preserved = [...preservedSql, ...typeScriptFiles].sort()
    const preservedOutOfScope = preserved.filter(file => outOfScope.has(file))
    const preservedData = preserved.filter(file => seedFiles.has(file))
    const removedObsolete = removed.filter(file => obsolete.get(file) === 'types' || obsolete.get(file) === 'drop-index')
    const removedDataOnly = removed.filter(file => obsolete.get(file) === 'data')

    // A full emit for a historically rooted table would be numbered after the
    // preserved history, so any authored backfill between the old CREATE and
    // the replacement would run against the old shape. Keep the existing
    // generated ALTER chain and omit the late duplicate CREATE/index/alter
    // statements for that table. New tables still receive a full definition.
    //
    // Omitting them wholesale is what lost columns: a rooted table that GAINED
    // attributes had them only in the CREATE being dropped, so no database
    // could reach the declared schema and the snapshot was still written as if
    // it could. The gap is emitted as ADD COLUMN instead, which leaves the root
    // and the backfills exactly where they are.
    const catchUp: string[] = []

    for (const table of rootedTables) {
      const create = groups
        .flatMap(group => group.statements)
        .find(statement => statementTable(statement) === table && /^\s*CREATE\s+TABLE\b/i.test(statement))
      if (!create)
        continue

      const produced = columnsProducedByMigrations(dir, preservedSql, table)
      if (produced.size === 0)
        continue

      catchUp.push(...rootedTableCatchUpStatements(create, produced))
    }

    const writableGroups = groups
      .map(group => ({
        ...group,
        statements: group.statements.filter((statement) => {
          const table = statementTable(statement)
          return !table || !rootedTables.has(table)
        }),
      }))
      .filter(group => group.statements.length > 0)
      .concat(catchUp.length > 0 ? [{ label: 'alter-rooted-tables-columns', statements: catchUp }] : [])

    // In a fully generated corpus, numbering continues past whatever is kept.
    // In a mixed historical corpus, new full CREATEs must sit immediately after
    // the last unmarked migration, before preserved generated follow-up files
    // such as SQLite table rebuilds. Skip their occupied ordinals instead of
    // renumbering them, since authored backfills may depend on those filenames'
    // relative position.
    // Package files are unmarked and preserved, so both of these would other-
    // wise take their maximum from the reserved band and number the whole
    // regenerated application corpus above them.
    // A kept seed file that fills a table this corpus now CREATEs would run
    // before that CREATE on a database built from nothing, so it moves to just
    // after the corpus. Its logical name is unchanged, which is what the
    // ledger reconciler matches a renumbered file by, so a database that
    // already ran it does not run it again.
    const writtenTables = new Set(createdTablesOf(writableGroups.flatMap(group => group.statements)))

    if (typeScriptFiles.length && writtenTables.size) {
      // Inspect forward declarations without executing application code. A
      // second CREATE could silently mask drift behind IF NOT EXISTS.
      // Resolve at runtime via URL so single-file bundlers do not statically
      // trace `./model-verify` and inline `acorn` into runtime/desktop bundles
      // (stacksjs/stacks#3763).
      const modelVerifyModule = `${['.', 'model'].join('/')}-verify${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`
      const { applySchemaTables } = await import(new URL(modelVerifyModule, import.meta.url).href) as typeof import('./model-verify')

      for (const file of typeScriptFiles) {
        const tables = new Set<string>()
        applySchemaTables(readFileSync(join(dir, file), 'utf8'), tables)

        for (const table of tables) {
          if (writtenTables.has(table))
            return err(new Error(`Cannot regenerate ${table} as SQL because ${file} already creates it. Use buddy generate:migrations for incremental changes.`))
        }
      }
    }

    const relocating = preservedData.filter((file) => {
      const content = contentOf(file)
      return content.seedTables.some(table => writtenTables.has(table) && !content.createdTables.includes(table))
    })

    const staying = preserved.filter(file => !relocating.includes(file))

    const historicalBoundary = existing
      .filter(file => !isGeneratedMigration(dir, file) && !isPackageMigration(file) && !relocating.includes(file))
      .reduce((max, file) => Math.max(max, migrationOrdinal(file)), 0)
    const startAt = rootedTables.size > 0
      ? historicalBoundary + 1
      : staying
          .filter(file => !isPackageMigration(file))
          .reduce((max, file) => Math.max(max, migrationOrdinal(file)), 0) + 1
    const reservedOrdinals = new Set(staying.map(migrationOrdinal))
    const ordinals = allocateMigrationOrdinals(writableGroups.length + relocating.length, startAt, reservedOrdinals)

    const files = writableGroups.map((group, index) => ({
      name: `${String(ordinals[index]!).padStart(10, '0')}-${group.label}.sql`,
      statements: group.statements.length,
    }))
    const relocated = relocating.map((file, index) => ({
      from: file,
      to: `${String(ordinals[writableGroups.length + index]!).padStart(10, '0')}-${file.replace(/^\d+[-_]/, '')}`,
    }))

    // Postgres table migrations (and rooted catch-up ALTERs) cannot reference
    // an enum type whose CREATE TYPE only exists in a migration that sorts
    // after them (stacksjs/stacks#3715). Ensure every written migration has
    // its enum types defined beforehand.
    if (dialect === 'postgres') {
      const availableTypeStatements = new Map<string, string>()

      for (const stmt of statements) {
        for (const created of enumTypesCreatedBy([stmt])) {
          if (!availableTypeStatements.has(created))
            availableTypeStatements.set(created, stmt)
        }
      }

      const stayingFiles = staying
        .filter(file => file.endsWith('.sql'))
        .map((file) => {
          let definedTypes = new Set<string>()

          try {
            definedTypes = enumTypesCreatedBy(sqlStatementsOf(readFileSync(join(dir, file), 'utf8')))
          }
          catch { /* unreadable file defines no provable types */ }
          return { name: file, definedTypes }
        })
      const writtenEntries = writableGroups.map((group, index) => ({
        name: files[index]!.name,
        statements: group.statements,
      }))
      ensurePostgresEnumTypesBeforeUse({
        stayingFiles,
        writtenGroups: writtenEntries,
        availableTypeStatements,
        plan: plan as MigrationPlanLike,
      })
      writtenEntries.forEach((entry, index) => {
        writableGroups[index]!.statements = entry.statements
        files[index]!.statements = entry.statements.length
      })
    }

    const corpus: RegeneratedCorpus = {
      dialect,
      models: sources.models.length,
      modelRoots: sources.roots,
      files,
      removed,
      removedObsolete,
      removedDataOnly,
      preserved,
      preservedOutOfScope,
      preservedData,
      relocated,
      unrebuildable,
      dir,
    }

    if (options.dryRun)
      return ok(corpus)

    mkdirSync(dir, { recursive: true })

    // Remove first so a rename (create-x-table -> create-x_items-table) cannot
    // leave an orphan behind that would still be executed.
    for (const file of removed)
      unlinkSync(join(dir, file))

    writableGroups.forEach((group, index) => {
      const body = `${group.statements.map(s => s.trim().replace(/;\s*$/, '')).join(';\n')};\n`
      const content = `${GENERATED_MIGRATION_MARKER}\n${body}`
      writeFileSync(join(dir, files[index]!.name), (options.dialect ?? getDialect()) === 'postgres' ? normalizePostgresMigrationSql(content) : content)
    })

    for (const { from, to } of relocated)
      renameSync(join(dir, from), join(dir, to))

    trackIgnoredGeneratedMigrations(dir)

    // The regenerated SQL and its model snapshot are one source-of-truth
    // update. Persist the snapshot only after every migration file succeeds,
    // matching the ordinary generation path and keeping dialect-specific
    // follow-up generation at a true zero diff.
    saveMigrationSnapshot(plan, { dialect: dialect as MigrationPlan['dialect'] })

    return ok(corpus)
  }
  catch (error) {
    return err(handleError('Migration regeneration failed', error))
  }
}

/**
 * The table a `CREATE TABLE` statement creates, lowercased, or undefined.
 *
 * Quoting varies by dialect and by whoever wrote the committed file, so all
 * four spellings have to reach the same name.
 */
export function createdTableName(statement: string): string | undefined {
  const match = /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`[]?([\w$]+)["'`\]]?/i.exec(statement)
  return match?.[1]?.toLowerCase()
}

export { indexShape }
export type { IndexShape }

/** The index a `DROP INDEX` removes, lowercased, or undefined. */
export function droppedIndexName(statement: string): string | undefined {
  return /^\s*DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?(?:["'`[]?[\w$]+["'`\]]?\.)?["'`[]?([\w$]+)["'`\]]?/i.exec(statement)?.[1]?.toLowerCase()
}

export interface CommittedMigrationIndex {
  /** Every committed statement, whitespace-normalized, for exact matching. */
  sql: string
  /** Tables the committed corpus already creates. */
  createdTables: Set<string>
  /** The `IndexShape` keys of the indexes the corpus leaves in place, whatever it named them. */
  indexShapes: Set<string>
}

/**
 * Index the committed corpus. Files are read in the order the runner applies
 * them, so an index a later file drops is no longer counted as present.
 *
 * Statements come from `sqlStatementsOf`, not a bare split on `;`: that glued a
 * file's comment header to its first statement, and a chunk opening with
 * `-- @generated ...` is not a CREATE TABLE to an anchored match. Every table a
 * generated or commented file created was missing here, and the generator's
 * CREATE for it was written again whenever its text had drifted at all.
 */
export function indexCommittedMigrations(fileContents: readonly string[]): CommittedMigrationIndex {
  const createdTables = new Set<string>()
  const indexes = new Map<string, string>()

  for (const contents of fileContents) {
    for (const statement of sqlStatementsOf(contents)) {
      const table = createdTableName(statement)

      if (table) {
        createdTables.add(table)
        continue
      }

      const shape = indexShape(statement)
      // `IF NOT EXISTS` on a name already taken builds nothing.
      if (shape) {
        if (!indexes.has(shape.name))
          indexes.set(shape.name, shape.key)
        continue
      }

      const dropped = droppedIndexName(statement)
      if (dropped)
        indexes.delete(dropped)
    }
  }

  return { sql: normalizeSqlForComparison(fileContents.join('\n')), createdTables, indexShapes: new Set(indexes.values()) }
}

// Keep quoted text intact: whitespace and case can change a SQLite DEFAULT,
// CHECK, generated expression, or collating sequence. Only unquoted tokens
// and the optional IF NOT EXISTS clause are normalized.
const SQLITE_TABLE_BODY = new RegExp(String.raw`^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${SQL_IDENTIFIER}\s*(\([\s\S]+)$`, 'i')
const SQLITE_MUTATED_TABLE = new RegExp(String.raw`^\s*(?:ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+${SQL_IDENTIFIER}`, 'i')
const SQLITE_RENAMED_TABLE = new RegExp(String.raw`^\s*ALTER\s+TABLE\s+${SQL_IDENTIFIER}\s+RENAME\s+TO\s+${SQL_IDENTIFIER}`, 'i')

function sqliteCreateSignature(statement: string): string | null {
  const body = SQLITE_TABLE_BODY.exec(statement)?.[2]
  if (!body)
    return null

  return statementSignature(body)
}

function statementSignature(sql: string): string {
  const tokens = sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\w$]+|[^\s;]/g) ?? []
  return JSON.stringify(tokens.map(token => /^[\w$]/.test(token) ? token.toLowerCase() : token))
}

/** Refuse to adopt an omitted table into a snapshot without a matching definition. */
function assertSqliteSnapshotCreates(
  statements: readonly string[],
  previousPlan: MigrationPlan,
  committed: readonly string[],
  index: CommittedMigrationIndex,
): void {
  const knownTables = new Set(previousPlan.tables.map(table => table.table.toLowerCase()))
  const pending = new Map<string, string | null>()

  for (const statement of statements) {
    const table = createdTableName(statement)
    if (table && !knownTables.has(table) && index.createdTables.has(table))
      pending.set(table, sqliteCreateSignature(statement))
  }

  if (pending.size === 0)
    return

  const definitions = new Map<string, string | null>()

  for (const content of committed) {
    for (const statement of sqlStatementsOf(content)) {
      const created = createdTableName(statement)

      if (created && pending.has(created) && !definitions.has(created)) {
        definitions.set(created, sqliteCreateSignature(statement))
        continue
      }

      const mutated = SQLITE_MUTATED_TABLE.exec(statement)?.[1]?.toLowerCase()
      if (mutated && pending.has(mutated))
        definitions.set(mutated, null)
      const renamed = SQLITE_RENAMED_TABLE.exec(statement)?.[2]?.toLowerCase()
      if (renamed && pending.has(renamed))
        definitions.set(renamed, null)
    }
  }

  const unresolved = [...pending].filter(([table, desired]) => desired === null || definitions.get(table) !== desired).map(([table]) => table)
  if (unresolved.length > 0) {
    throw new Error(
      `The committed SQLite migrations already create ${unresolved.join(', ')}, but their definitions cannot be verified against the models from the incomplete snapshot. `
      + 'Apply the committed corpus to a clean development database with `./buddy migrate --no-generate`, '
      + 'then review `./buddy migrate --diff --from-db` and reconcile with `./buddy migrate --generate --from-db`.',
    )
  }
}

function normalizeSqlForComparison(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim()
}

/**
 * Whether a generated statement is already represented in the committed corpus.
 *
 * Text matching alone is too weak for `CREATE TABLE`. The generator's
 * formatting does not have to agree with whatever wrote the committed file - a
 * hand-authored migration, an older generator, one of the guarantee helpers -
 * and a single differing space means the statement reads as new. The result is
 * a SECOND `CREATE TABLE notification_deliveries` written next to the one the
 * corpus already had, which is what `migrate:fresh` was leaving behind on a
 * freshly scaffolded app: a failed migration, a half-built database, and
 * fifteen untracked files to notice and delete (stacksjs/stacks#2323).
 *
 * So a `CREATE TABLE` is matched on the table it creates rather than on how it
 * is written. Everything else still compares text, because an `ALTER` or an
 * `UPDATE` is only redundant if it is genuinely the same statement.
 *
 * A `CREATE INDEX` is matched on what it builds, not on its name. Generators
 * have not always agreed on names: an older one prefixed the table to a name
 * that already carried it, so a corpus holds `trails_trails_bbox_index` where
 * the model now says `trails_bbox_index`. Without a model snapshot - any fresh
 * checkout, since the snapshot is not committed - every model index then read
 * as new, and `migrate` wrote and applied a second, identical index beside each
 * committed one. An index the corpus never builds still comes through.
 */
export function generatedStatementIsRedundant(statement: string, index: CommittedMigrationIndex): boolean {
  const table = createdTableName(statement)
  if (table)
    return index.createdTables.has(table)

  const shape = indexShape(statement)
  if (shape && index.indexShapes.has(shape.key))
    return true

  return index.sql.includes(normalizeSqlForComparison(statement))
}

/**
 * The file label for what is left of a group once the committed corpus has had
 * its say.
 *
 * A new table's indexes travel in its `create-<table>-table` group. When the
 * corpus already creates the table, the CREATE is skipped and only indexes can
 * remain - and a file named for creating a table that creates none reads as a
 * second create to anyone looking, and to `preprocessSqliteMigrations`, which
 * treats a later `create-<table>-table.sql` as a duplicate of the first.
 */
export function persistedGroupLabel(label: string, statements: readonly string[]): string {
  const table = /^create-(\w+)-table$/.exec(label)?.[1]
  if (!table || statements.some(statement => createdTableName(statement)))
    return label

  const only = statements.length === 1 ? indexShape(statements[0]!) : undefined
  return only ? `create-${only.name}-index-in-${table}` : `create-${table}-indexes`
}

/**
 * Every migration filename a database may already have recorded, beyond the
 * files on disk: the ledger of the database at hand, when it can be read, and
 * the names the corpus has dropped over its git history. See
 * `migration-names.ts` for why both, and why the generator must avoid them.
 *
 * Never throws and never blocks for long. With no database (a fresh clone, CI
 * before `migrate`, a server that is down) the git history still covers every
 * name that could have reached a deployed ledger; with neither, numbering
 * falls back to the files on disk, which is what it always was.
 */
export async function claimedMigrationNames(dir: string = migrationDirectory()): Promise<string[]> {
  const ledger = await ledgerNamesForNumbering()
  if (ledger === null)
    log.debug('[migration] Could not read the migrations table; numbering from the corpus and its git history')
  return [...new Set([...(ledger ?? []), ...retiredMigrationNames(dir)])].sort()
}

/**
 * The ledger's filenames, `[]` when there is no ledger yet, or `null` when the
 * database could not be asked. Reading must not create anything: on SQLite a
 * missing file stays missing rather than being opened (which creates it).
 */
async function ledgerNamesForNumbering(timeoutMs = 5000): Promise<string[] | null> {
  // The attached database's ledger records the files of ITS dialect's corpus,
  // so it says nothing about another dialect's numbering. That corpus is
  // numbered from its files and their git history, as when no database answers.
  if (generationDialect && generationDialect !== attachedDriver())
    return null

  try {
    if (getDialect() === 'sqlite' && !usesLibsql()) {
      const file = sqliteDatabasePath()
      if (file.includes(':memory:') || !existsSync(file))
        return null
    }
  }
  catch {
    return null
  }

  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    const query = Promise.resolve(db.unsafe('SELECT migration FROM migrations').execute() as unknown)
    const timeout = new Promise<'timeout'>((done) => {
      timer = setTimeout(() => done('timeout'), timeoutMs)
    })
    const rows = await Promise.race([query, timeout])

    if (rows === 'timeout') {
      query.catch(() => {})
      return null
    }

    return (Array.isArray(rows) ? rows : [])
      .map(row => String((row as { migration?: unknown }).migration ?? ''))
      .filter(name => name.length > 0)
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return /no such table|does not exist|doesn't exist/i.test(message) ? [] : null
  }
  finally {
    if (timer)
      clearTimeout(timer)
  }
}

interface CreateCandidate {
  source: string
  signatures: string[]
}

// Compile only new creates, using exactly the source the runner would see.
// A grouped diff may include extra constraints, fewer indexes after dedup,
// or dialect-only clauses. Keep its SQL unless the whole group matches.
async function compileCreateCandidates(plan: MigrationPlan, statements: string[]): Promise<Map<string, CreateCandidate>> {
  const candidates = new Map<string, CreateCandidate>()
  const dialect = plan.dialect
  if (dialect !== 'sqlite' && dialect !== 'postgres' && dialect !== 'mysql')
    return candidates

  const creates = new Set(statements.map(createdTableName).filter(Boolean))
  if (!creates.size)
    return candidates

  const dir = mkdtempSync(join(path.frameworkRuntimePath(), 'preview-migrations-'))

  try {
    for (const [index, table] of plan.tables.entries()) {
      const name = table.table.toLowerCase()
      if (!creates.has(name))
        continue

      const source = emitTypeScriptCreateTableMigration(table, dialect)
      const file = join(dir, `${index}.ts`)
      writeFileSync(file, source)

      try {
        const compiled = await compileTypeScriptMigrationSql(file, dialect)
        candidates.set(name, { source, signatures: compiled.map(statementSignature) })
      }
      catch (error) {
        log.debug(`[migration] Keeping SQL for ${name}: ${String(error)}`)
      }
    }
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }

  return candidates
}

/**
 * Write generated migrations to the corpus, one file per group.
 *
 * `claimed` is every name some database may already have recorded (see
 * {@link claimedMigrationNames}). No file is written under one of those names,
 * or under one of their ordinals: the ledger keys on the filename alone, so a
 * reused name is a migration `migrate` silently skips.
 */
export function persistGeneratedMigrations(sqlStatements: string[], previousPlan?: MigrationPlan, claimed: readonly string[] = [], guard?: GenerationFileGuard, fromSnapshot = false, extraCommittedSql?: readonly string[], candidates?: ReadonlyMap<string, CreateCandidate>): number {
  if (!sqlStatements?.length)
    return 0

  const migrationsDir = migrationDirectory()
  log.debug(`[migration] Writing generated migrations into ${migrationsDir}`)
  try { require('node:fs').mkdirSync(migrationsDir, { recursive: true }) }
  catch { /* already exists */ }

  // Skip statements already represented in committed migrations (.sql and .ts).
  // The qb diff will sometimes restate things after the snapshot gets rewritten,
  // and we'd rather no-op than create a duplicate file.
  const committed: string[] = []

  try {
    // In the order the runner applies them, so a later DROP INDEX counts.
    for (const f of readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort())
      committed.push(readFileSync(join(migrationsDir, f), 'utf8'))

    if (extraCommittedSql && extraCommittedSql.length > 0) {
      committed.push(...extraCommittedSql)
    }
    else if (extraCommittedSql === undefined) {
      // Static fallback for direct synchronous callers (e.g. unit tests) when
      // a corpus contains TypeScript Schema migrations.
      for (const f of readdirSync(migrationsDir).filter(f => isTypeScriptMigrationFile(f)).sort()) {
        const src = readFileSync(join(migrationsDir, f), 'utf8')
        const createMatches = src.matchAll(/\bSchema\.(?:create|createIfNotExists)\s*\(\s*['"`]([A-Za-z_]\w*)['"`]/g)

        for (const m of createMatches) {
          if (m[1])
            committed.push(`CREATE TABLE "${m[1]}" ();`)
        }
      }
    }
  }
  catch { /* nothing committed yet */ }
  const index = indexCommittedMigrations(committed)
  if (fromSnapshot && previousPlan && getDialect() === 'sqlite')
    assertSqliteSnapshotCreates(sqlStatements, previousPlan, committed, index)

  const groups = groupGeneratedStatements(sqlStatements, previousPlan)
  let written = 0
  let diskFiles: string[] = []
  try { diskFiles = readdirSync(migrationsDir) }
  catch { /* directory missing - start at 1 */ }
  const reserved = reservedMigrationOrdinals(claimed)
  const taken = new Set([...diskFiles, ...claimed])
  let cursor = nextMigrationOrdinal(diskFiles, claimed)

  for (const group of groups) {
    const fresh = group.statements.filter((stmt) => {
      if (!generatedStatementIsRedundant(stmt, index))
        return true
      // Named rather than dropped in silence: if the corpus creates a table
      // whose shape has since moved on, this line is the breadcrumb, and
      // `migrate:regenerate` is the command that rebuilds it properly.
      const table = createdTableName(stmt)
      if (table)
        log.debug(`[migration] Skipping generated CREATE for "${table}" - the committed corpus already creates it.`)
      const shape = indexShape(stmt)
      if (shape)
        log.debug(`[migration] Skipping generated index "${shape.name}" - the committed corpus already builds the same index on "${shape.table}".`)
      return false
    })
    if (fresh.length === 0)
      continue

    const label = persistedGroupLabel(group.label, fresh)
    const candidate = candidates?.get(createdTableName(fresh[0]!) ?? '')
    const ts = candidate && candidate.signatures.length === fresh.length
      && fresh.every((statement, i) => statementSignature(statement) === candidate.signatures[i])
      ? candidate.source
      : undefined
    const extension = ts ? 'ts' : 'sql'
    // Belt and braces: the ordinal already avoids every claimed one, so this
    // only matters for a name the ordinal scan could not read.
    while (taken.has(`${String(cursor).padStart(10, '0')}-${label}.${extension}`))
      cursor = nextFreeMigrationOrdinal(cursor + 1, reserved)
    const filename = `${String(cursor).padStart(10, '0')}-${label}.${extension}`
    const filePath = join(migrationsDir, filename)
    const body = `${fresh.map(s => s.trim().replace(/;\s*$/, '')).join(';\n')};\n`
    // Stamped for the same reason regeneration stamps: this file came from the
    // models, so a later `migrate:regenerate` may replace it. Without the
    // marker it would be preserved as if hand-authored and end up duplicated
    // alongside the regenerated corpus (stacksjs/stacks#2234). The dedup above
    // compares normalized SQL statements, so a leading comment cannot match one.
    const content = `${GENERATED_MIGRATION_MARKER}\n${body}`
    guard?.beforeWrite(filePath)
    writeFileSync(filePath, ts ?? (getDialect() === 'postgres' ? normalizePostgresMigrationSql(content) : content), { flag: 'wx' })
    guard?.afterWrite(filePath)
    log.debug(`[migration] Wrote ${filename} (${fresh.length} stmt${fresh.length === 1 ? '' : 's'})`)
    taken.add(filename)
    written += 1
    cursor = nextFreeMigrationOrdinal(cursor + 1, reserved)
  }

  return written
}

export interface GeneratedGroup {
  label: string
  statements: string[]
}

interface GeneratedCreateStatement {
  statement: string
  table: string
}

interface GeneratedConstraintStatement {
  body: string
  references: string[]
  statement: string
  table: string
}

/**
 * bun-query-builder emits foreign keys as `ALTER TABLE ... ADD CONSTRAINT`
 * statements after its CREATE statements. For a brand-new model that used to
 * become a second `alter-*.sql` migration even though the relationship was
 * present when the table was first defined.
 *
 * Fold acyclic constraints into the owning CREATE TABLE and dependency-sort
 * those creates so referenced tables exist first. Cyclic relationships cannot
 * be declared inline before both tables exist, so retain only those constraints
 * as a final create-time constraint group.
 */
function normalizeCreateStatements(sqlStatements: string[]): string[] {
  const creates: GeneratedCreateStatement[] = []
  const constraints: GeneratedConstraintStatement[] = []
  const passthrough: string[] = []

  for (const raw of sqlStatements) {
    const statement = raw.trim()
    if (!statement)
      continue

    const create = statement.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?/i)

    if (create?.[1]) {
      creates.push({ statement, table: create[1] })
      continue
    }

    const constraint = statement.match(/^ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+ADD\s+CONSTRAINT\s+([\s\S]+?);?$/i)

    if (constraint?.[1] && constraint[2]) {
      const references = [...constraint[2].matchAll(/REFERENCES\s+["`]?(\w+)["`]?/gi)]
        .flatMap(match => match[1] ? [match[1]] : [])
      constraints.push({ body: `CONSTRAINT ${constraint[2].replace(/;\s*$/, '')}`, references, statement, table: constraint[1] })
      continue
    }

    passthrough.push(statement)
  }

  if (creates.length === 0)
    return sqlStatements.map(statement => statement.trim()).filter(Boolean)

  const createdTables = new Set(creates.map(create => create.table))
  const createOrder = new Map(creates.map((create, index) => [create.table, index]))
  const relevantConstraints = constraints.filter(constraint => createdTables.has(constraint.table))
  const unrelatedConstraints = constraints.filter(constraint => !createdTables.has(constraint.table))
  const dependencies = new Map(creates.map(create => [
    create.table,
    new Set(relevantConstraints
      .filter(constraint => constraint.table === create.table)
      .flatMap(constraint => constraint.references)
      .filter(reference => reference !== create.table && createdTables.has(reference))),
  ]))

  const sortTables = (ignoredEdges = new Set<string>()): string[] => {
    const remaining = new Set(createdTables)
    const sorted: string[] = []

    while (remaining.size > 0) {
      const ready = [...remaining]
        .filter(table => [...(dependencies.get(table) ?? [])].every((dependency) => {
          return !remaining.has(dependency) || ignoredEdges.has(`${table}->${dependency}`)
        }))
        .sort((a, b) => (createOrder.get(a) ?? 0) - (createOrder.get(b) ?? 0))
      if (ready.length === 0)
        break

      for (const table of ready) {
        remaining.delete(table)
        sorted.push(table)
      }
    }

    return sorted
  }

  const initiallySorted = sortTables()
  const cyclicTables = new Set([...createdTables].filter(table => !initiallySorted.includes(table)))
  const deferred = relevantConstraints.filter(constraint => constraint.references.some((reference) => {
    return reference !== constraint.table && cyclicTables.has(constraint.table) && cyclicTables.has(reference)
  }))
  const deferredStatements = new Set(deferred.map(constraint => constraint.statement))
  const ignoredEdges = new Set(deferred.flatMap(constraint => constraint.references.map(reference => `${constraint.table}->${reference}`)))
  const orderedTables = sortTables(ignoredEdges)
  const byTable = new Map(creates.map(create => [create.table, create]))

  const normalizedCreates = orderedTables.map((table) => {
    const create = byTable.get(table)!
    const inline = relevantConstraints.filter(constraint => constraint.table === table && !deferredStatements.has(constraint.statement))
    if (inline.length === 0)
      return create.statement

    const closing = create.statement.lastIndexOf(')')
    if (closing < 0)
      return create.statement

    const before = create.statement.slice(0, closing).trimEnd()
    const after = create.statement.slice(closing)
    return `${before},\n  ${inline.map(constraint => constraint.body).join(',\n  ')}\n${after}`
  })

  return [
    ...normalizedCreates,
    ...passthrough,
    ...unrelatedConstraints.map(constraint => constraint.statement),
    ...deferred.map(constraint => constraint.statement),
  ]
}

const INDEX_DROP_RE = /^\s*DROP\s+INDEX\s+(IF\s+EXISTS\s+)?(?:["`]?\w+["`]?\.)?["`]?(\w+)["`]?(?:\s+ON\s+["`]?(\w+)["`]?)?/i
const INDEX_CREATE_RE = /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?\s+ON\s+["`]?(\w+)["`]?/i
const COLUMN_CHANGE_RE = /^\s*ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+(?:DROP|MODIFY|ALTER|CHANGE|RENAME)\s+(?:COLUMN\s+)?["`]?(\w+)["`]?/i

/**
 * Move each dropped index behind the index that replaces it.
 *
 * The diff emits a table's index drops before anything else on that table, so
 * a model that swaps one index for another drops the old one first. On MySQL
 * that fails whenever a foreign key is using the old index - "Cannot drop
 * index ...: needed in a foreign key constraint" - and the run stops halfway,
 * with whatever earlier files did already applied. Creating the replacement
 * first gives the foreign key another index to use. On every other dialect the
 * order costs nothing but a moment with both indexes in place.
 *
 * A drop stays where the diff put it when moving it would be wrong:
 *
 * - the batch creates an index of the same name, which is a redefinition and
 *   has to free the name first;
 * - the batch drops, renames or changes a column the index covers, which the
 *   drop has to precede. When the plan does not say which columns those are,
 *   any column change on the table keeps it in place;
 * - nothing in the batch creates an index on its table (or, where the drop
 *   does not name its table, on any table), so there is nothing to wait for.
 *
 * Returns the reordered statements and, for each moved drop, the label of the
 * file it gets.
 */
export function withIndexDropsAfterReplacements(statements: string[], previousPlan?: MigrationPlan): { statements: string[], deferredDrops: Map<string, string> } {
  const deferredDrops = new Map<string, string>()
  const createdNames = new Set<string>()
  const lastCreateOnTable = new Map<string, number>()
  let lastCreate = -1
  const changedColumns = new Map<string, Set<string>>()

  statements.forEach((raw, position) => {
    for (const statement of sqlStatementsOf(raw)) {
      const create = INDEX_CREATE_RE.exec(statement)

      if (create?.[1] && create[2]) {
        createdNames.add(create[1].toLowerCase())
        lastCreateOnTable.set(create[2].toLowerCase(), position)
        lastCreate = position
        continue
      }

      const change = COLUMN_CHANGE_RE.exec(statement)

      if (change?.[1] && change[2] && !/^(?:INDEX|KEY|CONSTRAINT|FOREIGN|PRIMARY|UNIQUE|CHECK)$/i.test(change[2])) {
        const table = change[1].toLowerCase()
        const columns = changedColumns.get(table) ?? new Set<string>()
        columns.add(change[2].toLowerCase())
        changedColumns.set(table, columns)
      }
    }
  })

  if (lastCreate < 0)
    return { statements, deferredDrops }

  // The plan's indexes by name, as declared and as the driver qualifies them.
  const planned = new Map<string, { table: string, columns: string[] }>()

  for (const table of previousPlan?.tables ?? []) {
    for (const index of table.indexes ?? []) {
      const entry = { table: table.table.toLowerCase(), columns: (index.columns ?? []).map(column => String(column).toLowerCase()) }
      planned.set(index.name.toLowerCase(), entry)
      planned.set(`${table.table}_${index.name}`.toLowerCase(), entry)
    }
  }

  const after = new Map<number, string[]>()
  const kept: Array<string | undefined> = [...statements]

  statements.forEach((raw, position) => {
    const parts = sqlStatementsOf(raw)
    const drop = parts.length === 1 ? INDEX_DROP_RE.exec(parts[0]!) : null
    const name = drop?.[2]?.toLowerCase()
    if (!drop || !name || createdNames.has(name))
      return

    const known = planned.get(name)
    const table = drop[3]?.toLowerCase() ?? known?.table
    const target = table ? lastCreateOnTable.get(table) : (drop[1] ? lastCreate : undefined)
    if (target === undefined || target < position)
      return

    if (table) {
      const changed = changedColumns.get(table)
      if (changed && (!known || known.columns.some(column => changed.has(column))))
        return
    }

    kept[position] = undefined
    after.set(target, [...(after.get(target) ?? []), raw])
    deferredDrops.set(raw, table ? `drop-${name}-index-in-${table}` : `drop-${name}-index`)
  })

  if (deferredDrops.size === 0)
    return { statements, deferredDrops }

  const reordered: string[] = []
  kept.forEach((raw, position) => {
    if (raw !== undefined)
      reordered.push(raw)
    reordered.push(...(after.get(position) ?? []))
  })

  return { statements: reordered, deferredDrops }
}

/**
 * Group generated SQL by the migration filename style the runner already
 * uses for hand-written files: `create-<table>-table`,
 * `alter-<table>-<col>`, `create-<index>-index-in-<table>`, or
 * `drop-<table>-table`. A SQLite rebuild has its own transaction and file.
 * Anything we can't match falls back to `auto-misc`.
 */
export function groupGeneratedStatements(sqlStatements: string[], previousPlan?: MigrationPlan): GeneratedGroup[] {
  // A dry-run diff returns a comment when the schema has not changed. Extension
  // prerequisites can still reach the writer on that run; the comment must not
  // become an empty auto-misc migration after the prerequisite is deduplicated.
  const { statements: normalizedStatements, deferredDrops } = withIndexDropsAfterReplacements(
    normalizeCreateStatements(sqlStatements.filter(statement => sqlStatementsOf(statement).length > 0)),
    previousPlan,
  )
  const groups = new Map<string, string[]>()
  const push = (label: string, stmt: string): void => {
    const list = groups.get(label) ?? []
    list.push(stmt)
    groups.set(label, list)
  }

  const createdTables = new Set(normalizedStatements.flatMap((raw) => {
    const match = raw.trim().match(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?/i)
    return match?.[1] ? [match[1]] : []
  }))

  for (const raw of normalizedStatements) {
    const stmt = raw.trim()
    if (!stmt) continue

    if (/^PRAGMA\s+foreign_keys\s*=\s*OFF\s*;/i.test(stmt)) {
      // Each rebuild commits independently. Combining several in auto-misc
      // made a failure in a later rebuild replay already-committed changes.
      const rename = /^ALTER\s+TABLE\s+["`]?_qb_tmp_\w+["`]?\s+RENAME\s+TO\s+["`]?(\w+)["`]?$/i
      const table = sqlStatementsOf(stmt).map(statement => rename.exec(statement)?.[1]).find(Boolean)

      if (table) {
        push(`rebuild-${table}`, stmt)
        continue
      }
    }

    if (/^\s*CREATE\s+EXTENSION\b/i.test(stmt)) { push('create-database-extensions', stmt); continue }

    const create = stmt.match(/^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?/i)
    if (create) { push(`create-${create[1]}-table`, stmt); continue }

    // PostgreSQL enum types must exist before any CREATE TABLE that names
    // them. Keep all generated types (bare or `DO $stacks$ BEGIN CREATE TYPE`)
    // in a dedicated prerequisite migration; the priority sort below guarantees
    // it receives the first migration number even though bun-query-builder
    // emits type statements last.
    const createType = /^\s*CREATE\s+TYPE\s+/i.test(stmt)
      || (/\bCREATE\s+TYPE\b/i.test(stmt) && (() => {
        const described = describeMigrationContent(stmt)
        return !described.other
          && described.types.length > 0
          && described.droppedTypes.length === 0
          && described.droppedIndexes.length === 0
          && described.dataTables.length === 0
          && described.seedTables.length === 0
      })())
    if (createType) { push('create-database-types', stmt); continue }

    // A label added to an existing enum type (bun-query-builder's
    // `add_enum_value`) gets a file of its own, right after the type
    // declarations. Postgres refuses to use a new label in the transaction
    // that added it ("unsafe use of new value"), and the runner wraps each
    // file in one - so an ADD VALUE sharing `auto-misc` with the ALTER COLUMN
    // or default that uses the label failed the whole file.
    if (/^\s*ALTER\s+TYPE\s+\S+\s+ADD\s+VALUE\b/i.test(stmt)) { push('add-enum-values', stmt); continue }

    const alter = stmt.match(/^\s*ALTER\s+TABLE\s+["`]?(\w+)["`]?\s+(?:ADD\s+COLUMN\s+["`]?(\w+)["`]?|DROP\s+COLUMN\s+["`]?(\w+)["`]?|ADD\s+CONSTRAINT)/i)
    const alterTable = alter?.[1]

    if (alter && alterTable) {
      // One migration per TABLE, not per column. Ten new attributes on a model
      // is one edit and one schema change; it used to become ten numbered
      // migrations that only ever ran together. Grouping by table also makes
      // each file one transaction-sized unit, so a half-applied change is a
      // file that failed rather than a run that stopped in the middle of a set.
      //
      // `-columns`, not `-table`, on purpose: bun-query-builder's runner
      // treats a file matching `alter-*-table` as its own throwaway output —
      // replayed rather than recorded, then deleted from disk. Naming these
      // `alter-fields-table.sql` handed every generated migration to that
      // path and they vanished after their first run. The per-column names
      // this replaces never matched the pattern, so this keeps that property
      // while collapsing the files.
      const isCreateTimeConstraint = createdTables.has(alterTable) && !alter[2] && !alter[3]
      push(isCreateTimeConstraint ? 'create-foreign-key-constraints' : `alter-${alterTable}-columns`, stmt)
      continue
    }

    const idx = stmt.match(/^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?\s+ON\s+["`]?(\w+)["`]?/i)
    const idxName = idx?.[1]
    const idxTable = idx?.[2]

    if (idxName && idxTable) {
      push(createdTables.has(idxTable) ? `create-${idxTable}-table` : `create-${idxName}-index-in-${idxTable}`, stmt)
      continue
    }

    const drop = stmt.match(/^\s*DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?(\w+)["`]?/i)
    if (drop) { push(`drop-${drop[1]}-table`, stmt); continue }

    // A drop moved behind its replacement needs a file of its own: in the
    // catch-all it would run wherever that file's first statement put it.
    const deferred = deferredDrops.get(raw)
    if (deferred) { push(deferred, stmt); continue }

    push('auto-misc', stmt)
  }

  // Extensions first, then types, added enum labels, and everything else in
  // emission order (the sort is stable).
  const priority = (label: string): number => label === 'create-database-extensions' ? 0 : label === 'create-database-types' ? 1 : label === 'add-enum-values' ? 2 : 3
  const ordered = [...groups.entries()]
    .map(([label, statements]) => ({ label, statements }))
    .sort((a, b) => priority(a.label) - priority(b.label))

  return withTableDropsLast(ordered, previousPlan)
}

const DROP_TABLE_GROUP_RE = /^drop-(\w+)-table$/

/**
 * Move generated `DROP TABLE` migrations after everything else in the batch,
 * children before parents.
 *
 * bun-query-builder emits a model's removal as a DROP ahead of the rebuilds and
 * alters in the same diff, and a group's file number follows that order. So a
 * removed model's table was dropped while other tables still referenced it:
 * the SQLite rebuild that takes `delivery_routes.driver_id REFERENCES drivers`
 * away ran one file LATER than `DROP TABLE drivers`, whose implicit delete then
 * failed with "FOREIGN KEY constraint failed" wherever a route pointed at a
 * driver. MySQL and Postgres refuse the same drop outright.
 *
 * Dropping last is always at least as safe: nothing else in a diff can need a
 * table to be gone - except creating one of the same name, so a drop whose
 * table a later group creates keeps its place. Among the drops, a table that
 * references another dropped table goes first. The references come from
 * `previousPlan`, the snapshot the diff was taken against, which is the only
 * place a dropped table's columns are still described; without it drops run in
 * reverse emission order, since tables are created parents first.
 */
export function withTableDropsLast(groups: GeneratedGroup[], previousPlan?: MigrationPlan): GeneratedGroup[] {
  const dropOf = (group: GeneratedGroup): string | undefined => group.label.match(DROP_TABLE_GROUP_RE)?.[1]

  const recreated = new Set(groups.flatMap(group => group.statements.flatMap((statement) => {
    const table = createdTableName(statement)
    return table ? [table] : []
  })))

  const movable = groups.filter((group) => {
    const table = dropOf(group)
    return table !== undefined && !recreated.has(table.toLowerCase())
  })
  if (movable.length === 0)
    return groups

  const rest = groups.filter(group => !movable.includes(group))

  // Reverse emission order first, then pull each table ahead of any table it
  // references, so dependents are dropped before what they depend on.
  const drops = [...movable].reverse()
  const references = new Map<string, Set<string>>()

  for (const table of previousPlan?.tables ?? []) {
    references.set(table.table, new Set(table.columns.flatMap(column =>
      column.references?.table && column.references.table !== table.table ? [column.references.table] : [])))
  }

  const sorted: GeneratedGroup[] = []
  const visiting = new Set<GeneratedGroup>()
  const visit = (group: GeneratedGroup): void => {
    if (sorted.includes(group) || visiting.has(group))
      return

    visiting.add(group)
    // Anything dropped here that references this table must go before it.
    for (const other of drops) {
      if (other !== group && references.get(dropOf(other)!)?.has(dropOf(group)!))
        visit(other)
    }

    visiting.delete(group)
    sorted.push(group)
  }
  for (const group of drops)
    visit(group)

  return [...rest, ...sorted]
}

/**
 * Generate fresh migrations (full regeneration, ignoring previous state)
 */
export async function generateMigrations2(): Promise<Result<string, Error>> {
  // The app's config/database.ts, before anything reads the connection (see `dbConfig`).
  await ensureDatabaseConfigLoaded()

  try {
    log.info('Generating fresh migrations...')

    // Configure bun-query-builder with stacks database settings
    configureQueryBuilder()

    const dialect = getDialect()
    const { modelsDir, skip } = prepareMigrationModelsDir()

    if (skip) {
      log.info('No app/Models directory found; using committed framework migrations')
      return ok('Migrations generated')
    }

    // dryRun: true — see the comment on the equivalent call in
    // generateMigrations() above; bun-query-builder's own file writer
    // doesn't know about already-committed migration numbering.
    const qbDialect = getQbDialect()
    await generateFromMigrationModels(modelsDir, {
      dialect: qbDialect,
      vitessSharded: qbDialect === 'vitess' ? isVitessSharded(dbConfig.connections.vitess.sharded) : undefined,
      full: true,
      dryRun: true,
    })

    log.success('Migrations generated')
    return ok('Migrations generated')
  }
  catch (error) {
    return err(handleError('Fresh migration generation failed', error))
  }
}

/**
 * Migration result type for compatibility
 */
export interface MigrationResult {
  migrationName: string
  direction: 'Up' | 'Down'
  status: 'Success' | 'Error' | 'NotExecuted'
}

export type { MigrationResult as MigrationResultType }
