/**
 * Laravel-inspired `Schema` facade and `SchemaBuilder` for Stacks migrations.
 *
 * Works both inside TypeScript migrations (`export default defineMigration({ up() { ... } })`)
 * and directly at runtime (`await Schema.create('posts', (table) => { ... })`).
 */

import type { BlueprintColumnName, SchemaDialect } from './blueprint'
import type { DatabaseConnectionName } from './index'
import type { TableName } from './utils'
import { AsyncLocalStorage } from 'node:async_hooks'
import { toDialectPlaceholders } from '@stacksjs/query-builder'
import { Blueprint, compileBlueprint, quoteSchemaIdentifier } from './blueprint'
import { namedConnection, namedConnectionConfig } from './named-connections'
import { isPretending, recordPretendedQuery } from './pretend'
import { tableExists, tableHasColumn } from './table-exists'
import { db, getDatabaseDialect } from './utils'

export interface SchemaSqlExecutor {
  unsafe: (sql: string, params?: unknown[]) => { execute: () => Promise<unknown> }
}

/** Lowercase catalog names for evaluating migration guards without live queries. */
export interface SchemaSnapshot {
  tables: ReadonlySet<string>
  columns: ReadonlyMap<string, ReadonlySet<string>>
}

export interface SchemaContext {
  snapshot?: SchemaSnapshot
  mode: 'execute' | 'capture'
  dialect: SchemaDialect
  executor?: SchemaSqlExecutor
  statements: string[]
  queue: Promise<void>
}

const SCHEMA_CONTEXT_KEY = Symbol.for('stacks.database.schemaContext')
const SCHEMA_CONTEXT_STACK_KEY = Symbol.for('stacks.database.schemaContextStack')

function getSchemaContextStorage(): AsyncLocalStorage<SchemaContext> {
  const host = globalThis as unknown as Record<symbol, AsyncLocalStorage<SchemaContext> | undefined>
  return host[SCHEMA_CONTEXT_KEY] ??= new AsyncLocalStorage<SchemaContext>()
}

function getSchemaContextStack(): SchemaContext[] {
  const host = globalThis as unknown as Record<symbol, SchemaContext[] | undefined>
  return host[SCHEMA_CONTEXT_STACK_KEY] ??= []
}

export function activeSchemaContext(): SchemaContext | undefined {
  const fromAls = getSchemaContextStorage().getStore()
  if (fromAls)
    return fromAls

  const stack = getSchemaContextStack()
  return stack.length > 0 ? stack[stack.length - 1] : undefined
}

/**
 * Push/pop a `SchemaContext` on the global fallback stack around dynamic
 * `import()` calls, because Bun's ESM module loader does not always propagate
 * `AsyncLocalStorage` into top-level module evaluation.
 */
export async function withModuleImportSchemaContext<T>(
  context: SchemaContext,
  callback: () => Promise<T>,
): Promise<T> {
  const stack = getSchemaContextStack()
  stack.push(context)

  try {
    return await callback()
  }
  finally {
    const idx = stack.lastIndexOf(context)
    if (idx !== -1)
      stack.splice(idx, 1)
  }
}

export function normalizeSchemaDialect(raw: string | undefined): SchemaDialect {
  const value = (raw ?? 'sqlite').toLowerCase()
  if (value === 'postgres' || value === 'postgresql' || value === 'pg')
    return 'postgres'
  if (value === 'mysql' || value === 'mariadb' || value === 'singlestore' || value === 'vitess')
    return 'mysql'

  return 'sqlite'
}

/**
 * Run `callback` inside an active schema execution or capture context.
 *
 * All `Schema.*` operations queued during `callback` are drained in exact call
 * order before returning — so both `async up() { await Schema.create(...) }`
 * and `up() { Schema.create(...) }` work cleanly.
 */
export async function runWithSchemaContext<T>(
  options: {
    mode: 'execute' | 'capture'
    dialect?: SchemaDialect
    executor?: SchemaSqlExecutor
    snapshot?: SchemaSnapshot
  },
  callback: () => T | Promise<T>,
): Promise<{ result: T, statements: string[] }> {
  const context: SchemaContext = {
    mode: options.mode,
    dialect: options.dialect ?? normalizeSchemaDialect(getDatabaseDialect()),
    executor: options.executor,
    snapshot: options.snapshot,
    statements: [],
    queue: Promise.resolve(),
  }

  const result = await getSchemaContextStorage().run(context, async () => {
    const out = await callback()
    await context.queue
    return out
  })

  return { result, statements: context.statements }
}

/**
 * Capture all SQL statements emitted by `Schema.*` calls inside `callback`
 * for `dialect` without executing them against any database.
 */
export async function recordSchemaSql(
  dialect: SchemaDialect,
  callback: () => unknown | Promise<unknown>,
): Promise<string[]> {
  const { statements } = await runWithSchemaContext({ mode: 'capture', dialect }, callback)
  return statements
}

function normalizeRows(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw))
    return raw as Record<string, unknown>[]
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rows?: unknown[] }).rows))
    return (raw as { rows: Record<string, unknown>[] }).rows

  return []
}

export type BlueprintCallback = (table: Blueprint) => void

export class SchemaBuilder {
  private readonly fixedDialect?: SchemaDialect
  private readonly fixedExecutor?: SchemaSqlExecutor
  private readonly connectionName?: string

  constructor(options: { dialect?: SchemaDialect, executor?: SchemaSqlExecutor, connectionName?: string } = {}) {
    this.fixedDialect = options.dialect
    this.fixedExecutor = options.executor
    this.connectionName = options.connectionName
  }

  /** Return a `SchemaBuilder` targeting a named connection from `config/database.ts`. */
  public connection(name: DatabaseConnectionName): SchemaBuilder {
    const cfg = namedConnectionConfig(name)
    const conn = namedConnection(name) as unknown as SchemaSqlExecutor
    return new SchemaBuilder({
      dialect: normalizeSchemaDialect(cfg.driver),
      executor: conn,
      connectionName: name,
    })
  }

  /** Create a new database table. */
  public create(table: TableName, callback: BlueprintCallback): Promise<void> {
    const blueprint = new Blueprint(table, 'create')
    callback(blueprint)
    return this.dispatch(dialect => compileBlueprint(blueprint, dialect))
  }

  /** Create a new database table only if it does not already exist. */
  public createIfNotExists(table: TableName, callback: BlueprintCallback): Promise<void> {
    const blueprint = new Blueprint(table, 'createIfNotExists')
    callback(blueprint)
    return this.dispatch(dialect => compileBlueprint(blueprint, dialect))
  }

  /** Backwards-compatible alias for `Schema.create(...)`. */
  public createTable(table: TableName, callback: BlueprintCallback): Promise<void> {
    return this.create(table, callback)
  }

  /** Modify an existing database table. */
  public table(table: TableName, callback: BlueprintCallback): Promise<void> {
    const blueprint = new Blueprint(table, 'alter')
    callback(blueprint)
    return this.dispatch(dialect => compileBlueprint(blueprint, dialect))
  }

  /** Drop a database table. */
  public drop(table: TableName): Promise<void> {
    return this.dispatch(dialect => [`DROP TABLE ${quoteSchemaIdentifier(table, dialect)}`])
  }

  /** Drop a database table if it exists. */
  public dropIfExists(table: TableName): Promise<void> {
    return this.dispatch(dialect => [`DROP TABLE IF EXISTS ${quoteSchemaIdentifier(table, dialect)}`])
  }

  /** Rename a database table. */
  public rename(from: TableName, to: string): Promise<void> {
    return this.dispatch(dialect => [
      `ALTER TABLE ${quoteSchemaIdentifier(from, dialect)} RENAME TO ${quoteSchemaIdentifier(to, dialect)}`,
    ])
  }

  /** Execute a raw SQL statement through the schema runner. */
  public raw(sql: string, bindings: unknown[] = []): Promise<void> {
    return this.dispatch(() => [sql], bindings)
  }

  /** Disable foreign key constraint checks on the active connection. */
  public disableForeignKeyConstraints(): Promise<void> {
    return this.dispatch((dialect) => {
      if (dialect === 'mysql') return ['SET FOREIGN_KEY_CHECKS=0']
      if (dialect === 'postgres') return ['SET session_replication_role = \'replica\'']

      return ['PRAGMA foreign_keys = OFF']
    })
  }

  /** Re-enable foreign key constraint checks on the active connection. */
  public enableForeignKeyConstraints(): Promise<void> {
    return this.dispatch((dialect) => {
      if (dialect === 'mysql') return ['SET FOREIGN_KEY_CHECKS=1']
      if (dialect === 'postgres') return ['SET session_replication_role = \'origin\'']

      return ['PRAGMA foreign_keys = ON']
    })
  }

  /** Run `callback` with foreign key constraints temporarily disabled. */
  public async withoutForeignKeyConstraints<T>(callback: () => T | Promise<T>): Promise<T> {
    await this.disableForeignKeyConstraints()
    try {
      return await callback()
    }
    finally {
      await this.enableForeignKeyConstraints()
    }
  }

  /** Check whether a table exists in the database. */
  public async hasTable(table: TableName): Promise<boolean> {
    const ctx = activeSchemaContext()
    if (ctx?.mode === 'capture')
      return ctx.snapshot?.tables.has(table.toLowerCase()) ?? false

    const dialect = this.resolveDialect()
    const executor = this.resolveExecutor()
    return tableExists(table, executor, dialect)
  }

  /** Check whether a column exists on `table`. */
  public async hasColumn<T extends TableName>(table: T, column: BlueprintColumnName<T>): Promise<boolean> {
    const ctx = activeSchemaContext()
    if (ctx?.mode === 'capture')
      return ctx.snapshot?.columns.get(table.toLowerCase())?.has(column.toLowerCase()) ?? false

    const dialect = this.resolveDialect()
    const executor = this.resolveExecutor()
    return tableHasColumn(table, column, executor, dialect)
  }

  /** Check whether every listed column exists on `table`. */
  public async hasColumns<T extends TableName>(table: T, columns: readonly BlueprintColumnName<T>[]): Promise<boolean> {
    for (const col of columns) {
      if (!(await this.hasColumn(table, col)))
        return false
    }

    return true
  }

  /** List column names for `table`. */
  public async getColumnListing(table: TableName): Promise<string[]> {
    const ctx = activeSchemaContext()
    if (ctx?.mode === 'capture')
      return Array.from(ctx.snapshot?.columns.get(table.toLowerCase()) ?? [])

    const dialect = this.resolveDialect()
    const executor = this.resolveExecutor()

    if (dialect === 'sqlite') {
      const rows = normalizeRows(await executor.unsafe('SELECT name FROM pragma_table_info(?) ORDER BY cid', [table]).execute())
      return rows.map(row => String(row.name ?? '')).filter(Boolean)
    }

    if (dialect === 'postgres') {
      const sql = toDialectPlaceholders(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position',
        'postgres',
      )
      const rows = normalizeRows(await executor.unsafe(sql, [table]).execute())
      return rows.map(row => String(row.column_name ?? '')).filter(Boolean)
    }

    const sql = 'SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position'
    const rows = normalizeRows(await executor.unsafe(sql, [table]).execute())
    return rows.map(row => String(row.column_name ?? row.COLUMN_NAME ?? '')).filter(Boolean)
  }

  /** Capture compiled SQL for a callback without executing against any database. */
  public toSql(dialect: SchemaDialect, callback: () => unknown | Promise<unknown>): Promise<string[]> {
    return recordSchemaSql(dialect, callback)
  }

  private resolveDialect(): SchemaDialect {
    const ctx = activeSchemaContext()
    if (this.fixedDialect)
      return this.fixedDialect
    if (ctx)
      return ctx.dialect

    return normalizeSchemaDialect(getDatabaseDialect())
  }

  private resolveExecutor(): SchemaSqlExecutor {
    const ctx = activeSchemaContext()
    if (this.fixedExecutor)
      return this.fixedExecutor
    if (ctx?.executor)
      return ctx.executor

    return db as unknown as SchemaSqlExecutor
  }

  private dispatch(buildSql: (dialect: SchemaDialect) => string[], bindings: unknown[] = []): Promise<void> {
    const ctx = activeSchemaContext()
    const dialect = this.resolveDialect()
    const statements = buildSql(dialect).map(s => s.trim()).filter(Boolean)

    if (ctx?.mode === 'capture') {
      ctx.statements.push(...statements)
      return Promise.resolve()
    }

    if (isPretending()) {
      for (const sql of statements)
        recordPretendedQuery(sql, bindings)
      return Promise.resolve()
    }

    const executor = this.resolveExecutor()
    const run = async (): Promise<void> => {
      for (const sql of statements) {
        const adapted = bindings.length > 0 ? toDialectPlaceholders(sql, dialect) : sql
        await executor.unsafe(adapted, bindings.length > 0 ? bindings : undefined).execute()
        if (ctx)
          ctx.statements.push(sql)
      }
    }

    // Queue onto the active migration context so even unawaited `Schema.create(...)`
    // calls inside `up()` run sequentially and finish before `up()` returns.
    if (ctx) {
      const next = ctx.queue.then(run)
      ctx.queue = next
      return next
    }

    return run()
  }
}

/**
 * Laravel-style Schema facade for defining and modifying database tables in
 * TypeScript migrations.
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
export const Schema: SchemaBuilder = new SchemaBuilder()
