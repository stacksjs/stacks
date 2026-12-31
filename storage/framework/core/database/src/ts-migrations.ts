/**
 * TypeScript Migrations — Laravel-style `Schema` migrations with no `down()`
 * and no `up()` wrapper required.
 *
 * A `.ts` file placed in `database/migrations/` (alongside `.sql` migrations)
 * can be written in any of these styles:
 *
 * 1. Direct default function (scaffolded by `buddy make:migration --ts`):
 *    ```ts
 *    import { Schema } from '@stacksjs/database'
 *
 *    export default async () => {
 *      await Schema.create('invoices', (table) => {
 *        table.id()
 *        table.timestamps()
 *      })
 *    }
 *    ```
 *
 * 2. Top-level `await` (zero wrapper at all):
 *    ```ts
 *    import { Schema } from '@stacksjs/database'
 *
 *    await Schema.create('invoices', (table) => {
 *      table.id()
 *      table.timestamps()
 *    })
 *    ```
 *
 * 3. `defineMigration(async () => { ... }, { transaction?: boolean })`
 *
 * 4. Backwards-compatible `{ up() {} }` / `export async function up() {}`.
 */

import type { SchemaDialect } from './blueprint'
import type { SchemaBuilder, SchemaSnapshot, SchemaSqlExecutor } from './schema'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { toDialectPlaceholders } from '@stacksjs/query-builder'
import { activeSchemaContext, normalizeSchemaDialect, runWithSchemaContext, Schema, withModuleImportSchemaContext } from './schema'
import { db, getDatabaseDialect } from './utils'

export interface MigrationContext {
  /** Dialect-aware `Schema` builder bound to the active migration connection. */
  schema: SchemaBuilder
  /** Active database query builder handle for data backfills or raw queries. */
  db: typeof db
  /** Active SQL dialect (`sqlite` | `postgres` | `mysql`). */
  dialect: SchemaDialect
}

export type MigrationHandler = (ctx: MigrationContext) => void | Promise<void>

export interface SchemaMigrationOptions {
  /**
   * Wrap the migration in a database transaction when supported by the dialect.
   * Defaults to `true` on SQLite and PostgreSQL; set to `false` for statements
   * that cannot run inside a transaction (e.g. `CREATE INDEX CONCURRENTLY`).
   */
  transaction?: boolean
}

export interface SchemaMigrationObject extends SchemaMigrationOptions {
  up: MigrationHandler
}

export type SchemaMigrationFunction = MigrationHandler & SchemaMigrationOptions

export type SchemaMigration = SchemaMigrationFunction | SchemaMigrationObject

/**
 * Define a typed Stacks TypeScript migration. Neither `up()` nor `down()` is required.
 *
 * @example
 * ```ts
 * import { defineMigration, Schema } from '@stacksjs/database'
 *
 * export default defineMigration(async () => {
 *   await Schema.create('invoices', (table) => {
 *     table.id()
 *     table.foreignId('user_id').constrained().cascadeOnDelete()
 *     table.string('number').unique()
 *     table.integer('amount_cents')
 *     table.timestamps()
 *   })
 * })
 * ```
 */
export function defineMigration(handler: MigrationHandler, options?: SchemaMigrationOptions): SchemaMigrationFunction
export function defineMigration(migration: SchemaMigrationObject): SchemaMigrationObject
export function defineMigration(
  handlerOrObject: MigrationHandler | SchemaMigrationObject,
  options?: SchemaMigrationOptions,
): SchemaMigration {
  if (typeof handlerOrObject === 'function') {
    if (options && typeof options.transaction === 'boolean')
      (handlerOrObject as SchemaMigrationFunction).transaction = options.transaction
    return handlerOrObject
  }

  return handlerOrObject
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

interface ResolvedMigrationModule {
  handler?: MigrationHandler
  transaction?: boolean
}

function resolveMigrationExport(mod: Record<string, unknown>): ResolvedMigrationModule {
  const defaultExport = mod.default
  const moduleTx = typeof mod.transaction === 'boolean' ? mod.transaction : undefined

  if (typeof defaultExport === 'function') {
    const proto = (defaultExport as { prototype?: { up?: unknown } }).prototype

    if (proto && typeof proto.up === 'function') {
      const instance = new (defaultExport as new () => SchemaMigrationObject)()
      return {
        handler: ctx => instance.up(ctx),
        transaction: typeof instance.transaction === 'boolean' ? instance.transaction : moduleTx,
      }
    }

    const fnTx = typeof (defaultExport as SchemaMigrationFunction).transaction === 'boolean'
      ? (defaultExport as SchemaMigrationFunction).transaction
      : moduleTx
    return {
      handler: defaultExport as MigrationHandler,
      transaction: fnTx,
    }
  }

  if (defaultExport && typeof defaultExport === 'object' && typeof (defaultExport as { up?: unknown }).up === 'function') {
    const obj = defaultExport as SchemaMigrationObject
    return {
      handler: ctx => obj.up(ctx),
      transaction: typeof obj.transaction === 'boolean' ? obj.transaction : moduleTx,
    }
  }

  if (typeof mod.up === 'function') {
    return {
      handler: mod.up as MigrationHandler,
      transaction: moduleTx,
    }
  }

  return { transaction: moduleTx }
}

let importSequence = 0
const evaluatedTopLevelPaths = new Set<string>()

function migrationImportUrl(absPath: string): string {
  return pathToFileURL(absPath).href
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function rewriteRelativeSpecifiers(source: string, sourceDir: string): string {
  if (typeof Bun === 'undefined' || typeof Bun.Transpiler !== 'function')
    return source

  let relativeSpecs: string[] = []

  try {
    const scanned = new Bun.Transpiler({ loader: 'ts' }).scanImports(source)
    relativeSpecs = [...new Set(
      scanned
        .map(entry => entry.path)
        .filter(spec => spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')),
    )]
  }
  catch {
    return source
  }

  if (relativeSpecs.length === 0)
    return source

  let rewritten = source

  for (const spec of relativeSpecs) {
    const absTarget = resolve(sourceDir, spec).replace(/\\/g, '/')
    const escaped = escapeRegExp(spec)
    const pattern = new RegExp(`(\\b(?:from|import)\\s*(?:\\(\\s*)?)(['"])${escaped}\\2`, 'g')
    rewritten = rewritten.replace(pattern, (_match, prefix: string, quote: string) => `${prefix}${quote}${absTarget}${quote}`)
  }

  return rewritten
}

function isStaleDirectoryCacheImportError(error: unknown, absPath: string): boolean {
  if (!existsSync(absPath))
    return false

  const message = error instanceof Error ? error.message : String(error)
  const candidates = new Set<string>([absPath, migrationImportUrl(absPath)])

  try {
    const real = realpathSync(absPath)
    candidates.add(real)
    candidates.add(migrationImportUrl(real))
  }
  catch { /* ignore realpath errors */ }

  for (const candidate of candidates) {
    if (message.includes(`Cannot find module '${candidate}'`) || message.includes(`Cannot find module "${candidate}"`))
      return true
  }

  return false
}

async function importFreshMigrationCopy(
  absPath: string,
  runImport: (target: string) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const source = rewriteRelativeSpecifiers(readFileSync(absPath, 'utf8'), dirname(absPath))
  const prefix = `.__stacks_mig_eval_${process.pid}_${++importSequence}_`
  let evalDir: string

  try {
    evalDir = mkdtempSync(join(dirname(absPath), prefix))
  }
  catch {
    evalDir = mkdtempSync(join(tmpdir(), `stacks-mig-eval-${process.pid}-${importSequence}-`))
  }

  const tempPath = join(evalDir, basename(absPath))

  try {
    writeFileSync(tempPath, source, 'utf8')
    return await runImport(tempPath)
  }
  finally {
    try {
      rmSync(evalDir, { recursive: true, force: true })
    }
    catch { /* ignore cleanup failure */ }
  }
}

/**
 * Import a migration module inside `ctx`.
 *
 * Bun caches ESM modules by resolved path for the lifetime of the process,
 * which is fine for function exports (`export default async () => ...`) since
 * the exported function can be invoked repeatedly, but a top-level `await`
 * migration only evaluates once per path. If a top-level migration has already
 * been evaluated in this process (or Bun's per-directory resolver cache misses
 * a newly created sibling file), evaluate an ephemeral copy inside a fresh
 * unique subdirectory and preserve relative imports.
 */
async function importMigrationModule(absPath: string, ctx: ReturnType<typeof activeSchemaContext>): Promise<Record<string, unknown>> {
  const runImport = (target: string): Promise<Record<string, unknown>> =>
    ctx
      ? withModuleImportSchemaContext(ctx, () => import(migrationImportUrl(target)) as Promise<Record<string, unknown>>)
      : (import(migrationImportUrl(target)) as Promise<Record<string, unknown>>)

  if (!evaluatedTopLevelPaths.has(absPath)) {
    let mod: Record<string, unknown>

    try {
      mod = await runImport(absPath)
    }
    catch (error) {
      if (!isStaleDirectoryCacheImportError(error, absPath))
        throw error

      mod = await importFreshMigrationCopy(absPath, runImport)
    }

    const resolved = resolveMigrationExport(mod)
    if (!resolved.handler)
      evaluatedTopLevelPaths.add(absPath)
    return mod
  }

  // Re-evaluate a previously imported top-level migration via a fresh isolated
  // temp directory so Bun's per-directory resolver cache cannot hide the copy.
  return importFreshMigrationCopy(absPath, runImport)
}

function sourceDisablesTransaction(absPath: string): boolean {
  try {
    const src = readFileSync(absPath, 'utf8')
    return /\btransaction\s*(?::|=)\s*false\b/.test(src)
  }
  catch {
    return false
  }
}

function missingMigrationHandlerError(filePath: string): Error {
  return new Error(
    `[database] TypeScript migration "${basename(filePath)}" did not export a migration function or run any top-level Schema statements. `
    + 'Use `export default async () => { await Schema.create(...) }`, top-level `await Schema.create(...)`, or `defineMigration(async () => { ... })`.',
  )
}

/**
 * Dynamically import a TypeScript migration file and extract its handler.
 *
 * Note: for top-level `await Schema.create(...)` migrations, prefer
 * `compileTypeScriptMigrationSql()` or `executeTypeScriptMigration()` which
 * import inside an active `Schema` context.
 */
export async function loadTypeScriptMigration(filePath: string): Promise<SchemaMigrationObject> {
  const abs = resolve(filePath)
  const runImport = (target: string): Promise<Record<string, unknown>> =>
    import(migrationImportUrl(target)) as Promise<Record<string, unknown>>
  let mod: Record<string, unknown>

  try {
    mod = await runImport(abs)
  }
  catch (error) {
    if (!isStaleDirectoryCacheImportError(error, abs))
      throw error

    mod = await importFreshMigrationCopy(abs, runImport)
  }

  const resolved = resolveMigrationExport(mod)
  if (!resolved.handler)
    throw missingMigrationHandlerError(abs)

  return {
    up: resolved.handler,
    transaction: resolved.transaction,
  }
}

function sourceUsesTopLevelMigrationApi(absPath: string): boolean {
  try {
    const src = readFileSync(absPath, 'utf8')
    return /\bSchema\s*\./.test(src)
  }
  catch {
    return false
  }
}

/**
 * Compile a TypeScript migration's `Schema.*` operations into SQL statements
 * for `dialect` without executing them against any database.
 *
 * Supports direct default functions, `defineMigration(fn)`, top-level
 * `await Schema.*`, and legacy `{ up }` exports.
 */
export async function compileTypeScriptMigrationSql(
  filePath: string,
  dialect: SchemaDialect = normalizeSchemaDialect(getDatabaseDialect()),
  snapshot?: SchemaSnapshot,
): Promise<string[]> {
  const abs = resolve(filePath)
  const { statements } = await runWithSchemaContext({ mode: 'capture', dialect, snapshot }, () => db.pretend(async () => {
    const ctx = activeSchemaContext()!
    const mod = await importMigrationModule(abs, ctx)
    const resolved = resolveMigrationExport(mod)

    if (resolved.handler) {
      // Conditional and data-only handlers can legitimately emit no DDL.
      // Diagnose the unsupported Kysely API only when it is actually used.
      const captureDb = Object.create(db, {
        schema: {
          get() {
            throw new Error(`TypeScript migration "${basename(abs)}" uses Kysely db.schema. Use Stacks Schema.create or Schema.table.`)
          },
        },
      }) as typeof db
      await resolved.handler({ schema: Schema, db: captureDb, dialect })
      return
    }

    if (ctx.statements.length === 0 && !sourceUsesTopLevelMigrationApi(abs))
      throw missingMigrationHandlerError(abs)
  }))
  return statements
}

export interface ExecuteTypeScriptMigrationOptions {
  dialect?: SchemaDialect
  executor?: SchemaSqlExecutor
  /** Ensure the `migrations` ledger exists and insert `migrationName` after the migration succeeds. */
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
 *
 * Works with zero-wrapper top-level `await Schema.*`, `export default async () => {}`,
 * `defineMigration(async () => {})`, and legacy `{ up() {} }` exports.
 */
export async function executeTypeScriptMigration(
  filePath: string,
  options: ExecuteTypeScriptMigrationOptions = {},
): Promise<ExecuteTypeScriptMigrationResult> {
  const abs = resolve(filePath)
  const dialect = options.dialect ?? normalizeSchemaDialect(getDatabaseDialect())
  const executor = options.executor ?? (db as unknown as SchemaSqlExecutor)
  const migrationName = options.migrationName ?? basename(abs)

  // MySQL implicitly commits DDL statements so wrapping DDL in an explicit
  // transaction is neither atomic nor helpful there.
  const useTransaction = dialect !== 'mysql' && !sourceDisablesTransaction(abs)

  if (options.recordInLedger)
    await ensureMigrationsLedgerTable(executor, dialect)

  const runBody = async (activeExecutor: SchemaSqlExecutor): Promise<string[]> => {
    const activeDb = (activeExecutor as unknown as typeof db) ?? db
    const { statements } = await runWithSchemaContext(
      { mode: 'execute', dialect, executor: activeExecutor },
      async () => {
        const ctx = activeSchemaContext()!
        const mod = await importMigrationModule(abs, ctx)
        const resolved = resolveMigrationExport(mod)

        if (resolved.handler) {
          await resolved.handler({ schema: Schema, db: activeDb, dialect })
          return
        }

        if (ctx.statements.length === 0 && !sourceUsesTopLevelMigrationApi(abs))
          throw missingMigrationHandlerError(abs)
      },
    )
    if (options.recordInLedger)
      await recordLedgerEntry(activeExecutor, dialect, migrationName, options.batch)
    return statements
  }

  if (useTransaction) {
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
