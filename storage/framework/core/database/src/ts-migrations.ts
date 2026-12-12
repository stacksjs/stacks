/**
 * TypeScript Migrations — Laravel-style `Schema` migrations with no `down()` required.
 *
 * A `.ts` file placed in `database/migrations/` (alongside `.sql` migrations)
 * can define its schema changes using `defineMigration({ up() { ... } })`,
 * `export default { up() { ... } }`, or `export async function up() { ... }`.
 */

import type { SchemaDialect } from './blueprint'
import type { SchemaBuilder, SchemaSqlExecutor } from './schema'
import { statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { toDialectPlaceholders } from '@stacksjs/query-builder'
import { normalizeSchemaDialect, recordSchemaSql, runWithSchemaContext, Schema } from './schema'
import { db, getDatabaseDialect } from './utils'

export interface MigrationContext {
  /** Dialect-aware `Schema` builder bound to the active migration connection. */
  schema: SchemaBuilder
  /** Active database query builder handle for data backfills or raw queries. */
  db: typeof db
  /** Active SQL dialect (`sqlite` | `postgres` | `mysql`). */
  dialect: SchemaDialect
}

export interface SchemaMigration {
  /**
   * Apply the migration. No `down()` method is needed in Stacks.
   *
   * You can either import `Schema` directly (Laravel-style) or destructure
   * `{ schema, db, dialect }` from the optional context argument.
   */
  up: (ctx: MigrationContext) => void | Promise<void>
  /**
   * Wrap `up()` in a database transaction when supported by the dialect.
   * Defaults to `true` on SQLite and PostgreSQL; set to `false` for statements
   * that cannot run inside a transaction (e.g. `CREATE INDEX CONCURRENTLY`).
   */
  transaction?: boolean
}

/**
 * Define a typed Stacks TypeScript migration. No `down()` method is required.
 *
 * @example
 * ```ts
 * import { defineMigration, Schema } from '@stacksjs/database'
 *
 * export default defineMigration({
 *   async up() {
 *     await Schema.create('invoices', (table) => {
 *       table.id()
 *       table.foreignId('user_id').constrained().cascadeOnDelete()
 *       table.string('number').unique()
 *       table.integer('amount_cents')
 *       table.timestamps()
 *     })
 *   },
 * })
 * ```
 */
export function defineMigration(migration: SchemaMigration): SchemaMigration {
  return migration
}

/**
 * Whether a filename is a TypeScript migration file (`.ts`, excluding
 * declarations `.d.ts` and test files `.test.ts` / `.spec.ts`).
 */
export function isTypeScriptMigrationFile(filename: string): boolean {
  const lower = filename.toLowerCase()
  if (!lower.endsWith('.ts'))
    return false
  if (lower.endsWith('.d.ts') || lower.endsWith('.test.ts') || lower.endsWith('.spec.ts'))
    return false
  return true
}

/**
 * Whether a filename is a runnable migration file (either `.sql` or `.ts`).
 */
export function isMigrationFile(filename: string): boolean {
  return filename.toLowerCase().endsWith('.sql') || isTypeScriptMigrationFile(filename)
}

function resolveMigrationExport(mod: Record<string, unknown>, filePath: string): SchemaMigration {
  const defaultExport = mod.default

  if (defaultExport && typeof defaultExport === 'object' && typeof (defaultExport as { up?: unknown }).up === 'function') {
    return defaultExport as SchemaMigration
  }

  if (typeof defaultExport === 'function') {
    // Support `export default class { up() {} }` as well as `export default () => ...`
    const proto = (defaultExport as { prototype?: { up?: unknown } }).prototype
    if (proto && typeof proto.up === 'function') {
      const instance = new (defaultExport as new () => SchemaMigration)()
      return instance
    }
    return { up: defaultExport as SchemaMigration['up'] }
  }

  if (typeof mod.up === 'function') {
    return {
      up: mod.up as SchemaMigration['up'],
      transaction: typeof mod.transaction === 'boolean' ? mod.transaction : undefined,
    }
  }

  throw new Error(
    `[database] TypeScript migration "${basename(filePath)}" must export an "up" function `
    + '(via `export default defineMigration({ up() { ... } })`, `export default { up() { ... } }`, or `export async function up() { ... }`).',
  )
}

/**
 * Dynamically import a TypeScript migration file and extract its `up()` handler.
 */
export async function loadTypeScriptMigration(filePath: string): Promise<SchemaMigration> {
  const abs = resolve(filePath)
  let cacheKey = ''
  try {
    const st = statSync(abs)
    cacheKey = `?mtime=${Math.trunc(st.mtimeMs)}&size=${st.size}`
  }
  catch {
    cacheKey = `?t=${Date.now()}`
  }

  const mod = await import(`${pathToFileURL(abs).href}${cacheKey}`) as Record<string, unknown>
  return resolveMigrationExport(mod, abs)
}

/**
 * Compile a TypeScript migration's `Schema.*` operations into SQL statements
 * for `dialect` without executing them against any database.
 */
export async function compileTypeScriptMigrationSql(
  filePath: string,
  dialect: SchemaDialect = normalizeSchemaDialect(getDatabaseDialect()),
): Promise<string[]> {
  const migration = await loadTypeScriptMigration(filePath)
  return recordSchemaSql(dialect, () => migration.up({ schema: Schema, db, dialect }))
}

export interface ExecuteTypeScriptMigrationOptions {
  dialect?: SchemaDialect
  executor?: SchemaSqlExecutor
  /** Ensure the `migrations` ledger exists and insert `migrationName` after `up()` succeeds. */
  recordInLedger?: boolean
  /** Ledger filename to record (defaults to `basename(filePath)`). */
  migrationName?: string
  /** Batch number to store on the ledger row (when `recordInLedger` is true). */
  batch?: number
}

export interface ExecuteTypeScriptMigrationResult {
  migration: string
  statements: string[]
}

async function ensureMigrationsLedgerTable(executor: SchemaSqlExecutor, dialect: SchemaDialect): Promise<void> {
  if (dialect === 'postgres') {
    await executor.unsafe(`CREATE TABLE IF NOT EXISTS "migrations" (
      "id" BIGSERIAL PRIMARY KEY,
      "migration" VARCHAR(255) NOT NULL UNIQUE,
      "batch" INTEGER NOT NULL DEFAULT 1,
      "executed_at" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`).execute()
    return
  }

  if (dialect === 'mysql') {
    await executor.unsafe(`CREATE TABLE IF NOT EXISTS \`migrations\` (
      \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      \`migration\` VARCHAR(255) NOT NULL UNIQUE,
      \`batch\` INT NOT NULL DEFAULT 1,
      \`executed_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`).execute()
    return
  }

  await executor.unsafe(`CREATE TABLE IF NOT EXISTS "migrations" (
    "id" INTEGER PRIMARY KEY AUTOINCREMENT,
    "migration" VARCHAR(255) NOT NULL UNIQUE,
    "batch" INTEGER NOT NULL DEFAULT 1,
    "executed_at" DATETIME DEFAULT CURRENT_TIMESTAMP
  )`).execute()
}

async function recordLedgerEntry(
  executor: SchemaSqlExecutor,
  dialect: SchemaDialect,
  migrationName: string,
  batch?: number,
): Promise<void> {
  if (typeof batch === 'number') {
    try {
      const sql = toDialectPlaceholders('INSERT INTO migrations (migration, batch) VALUES (?, ?)', dialect)
      await executor.unsafe(sql, [migrationName, batch]).execute()
      return
    }
    catch {
      // Fall back for legacy ledgers without a `batch` column.
    }
  }

  const sql = toDialectPlaceholders('INSERT INTO migrations (migration) VALUES (?)', dialect)
  await executor.unsafe(sql, [migrationName]).execute()
}

/**
 * Execute a single TypeScript migration file against the active database (or a
 * provided executor), optionally recording it in the `migrations` ledger.
 */
export async function executeTypeScriptMigration(
  filePath: string,
  options: ExecuteTypeScriptMigrationOptions = {},
): Promise<ExecuteTypeScriptMigrationResult> {
  const dialect = options.dialect ?? normalizeSchemaDialect(getDatabaseDialect())
  const executor = options.executor ?? (db as unknown as SchemaSqlExecutor)
  const migrationName = options.migrationName ?? basename(filePath)
  const migration = await loadTypeScriptMigration(filePath)

  // MySQL implicitly commits DDL statements so wrapping DDL in an explicit
  // transaction is neither atomic nor helpful there.
  const useTransaction = migration.transaction !== false && dialect !== 'mysql'

  if (options.recordInLedger)
    await ensureMigrationsLedgerTable(executor, dialect)

  const runBody = async (activeExecutor: SchemaSqlExecutor): Promise<string[]> => {
    const activeDb = (activeExecutor as unknown as typeof db) ?? db
    const { statements } = await runWithSchemaContext(
      { mode: 'execute', dialect, executor: activeExecutor },
      () => migration.up({ schema: Schema, db: activeDb, dialect }),
    )
    if (options.recordInLedger)
      await recordLedgerEntry(activeExecutor, dialect, migrationName, options.batch)
    return statements
  }

  if (useTransaction) {
    // Prefer the driver's native transaction wrapper when running against the
    // default `db` instance; fall back to explicit BEGIN/COMMIT/ROLLBACK for
    // custom executors.
    const txCapable = executor as unknown as {
      transaction?: <T>(fn: (tx: SchemaSqlExecutor) => Promise<T>) => Promise<T>
    }

    if (typeof txCapable.transaction === 'function') {
      const statements = await txCapable.transaction(async tx => runBody(tx))
      return { migration: migrationName, statements }
    }

    await executor.unsafe('BEGIN').execute()
    try {
      const statements = await runBody(executor)
      await executor.unsafe('COMMIT').execute()
      return { migration: migrationName, statements }
    }
    catch (error) {
      try {
        await executor.unsafe('ROLLBACK').execute()
      }
      catch { /* preserve original error */ }
      throw error
    }
  }

  const statements = await runBody(executor)
  return { migration: migrationName, statements }
}
