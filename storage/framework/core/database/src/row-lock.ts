import { sqlHelpers } from './sql-helpers'
import type { RowOf, TableName } from './utils'
import { getDatabaseDialect } from './utils'

/** Check trusted table/column names before composing a scoped operation. */
export function assertSqlIdentifier(name: string): void {
  if (!/^[a-z_][a-z_0-9]*$/i.test(name)) throw new Error(`Invalid SQL identifier: ${name}`)
}

export interface RowLockOptions {
  /** PostgreSQL non-key parent updates can coexist with child inserts' FK key-share locks. */
  mode?: 'update' | 'no_key_update'
}

/** Lock a scoped row until the caller's transaction commits. SQLite transactions serialize writers. */
export async function lockRow<T extends TableName = TableName>(connection: { unsafe?: (query: string, params?: unknown[]) => PromiseLike<Record<string, unknown>[]> }, table: T, filters: Record<string, string | number | null>, options: RowLockOptions = {}): Promise<RowOf<T> | undefined> {
  const dialect = sqlHelpers(getDatabaseDialect())
  const quote = dialect.isMysql ? '`' : '"'
  const identifier = (name: string) => {
    assertSqlIdentifier(name)
    return `${quote}${name}${quote}`
  }
  const values: Array<string | number> = []
  const conditions = Object.entries(filters).map(([name, value]) => {
    if (value === null) return `${identifier(name)} IS NULL`
    values.push(value)
    return `${identifier(name)} = ${dialect.param(values.length)}`
  })
  if (!conditions.length) throw new Error('A row lock requires a scope')
  const mode = options.mode ?? 'update'
  if (mode !== 'update' && mode !== 'no_key_update') throw new Error('Unsupported row lock mode')
  const suffix = dialect.isPostgres && mode === 'no_key_update' ? ' FOR NO KEY UPDATE' : dialect.isPostgres || dialect.isMysql ? ' FOR UPDATE' : ''
  if (!connection.unsafe) throw new Error('Row locks require a database connection')
  const rows = await connection.unsafe(`SELECT * FROM ${identifier(table)} WHERE ${conditions.join(' AND ')}${suffix}`, values)
  if (rows.length > 1) throw new Error('A row lock requires a unique scope')
  return rows[0] as RowOf<T> | undefined
}


export interface RowLockGroupOptions extends RowLockOptions {
  /** One application-selected numeric primary key column. */
  key?: string
  /** Shared ownership filters, applied to every row. */
  scope?: Record<string, string | number | null>
}

/** Lock a group in one deterministic order, independent of the request's ordering. */
export async function lockRows<T extends TableName = TableName>(connection: Parameters<typeof lockRow>[0], table: T, ids: readonly (string | number)[], options: RowLockGroupOptions = {}): Promise<Map<string, RowOf<T> | undefined>> {
  const key = options.key ?? 'id'
  assertSqlIdentifier(table)
  assertSqlIdentifier(key)
  if (Object.prototype.hasOwnProperty.call(options.scope ?? {}, key)) throw new Error('The group scope cannot replace its primary key')
  const unique = new Map<string, number>()
  for (const id of ids) {
    if (typeof id !== 'number' && (typeof id !== 'string' || !/^\d+$/.test(id))) throw new Error('Group locks require numeric primary keys')
    const number = Number(id)
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Invalid row key')
    unique.set(String(number), number)
  }
  const rows = new Map<string, RowOf<T> | undefined>()
  for (const [name, numericId] of [...unique.entries()].sort((a, b) => a[1] - b[1])) {
    rows.set(name, await lockRow<T>(connection, table, { ...options.scope, [key]: numericId }, { mode: options.mode }))
  }
  return rows
}
