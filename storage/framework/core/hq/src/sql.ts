import type { SqlClient, SqlDialect, SqlDialectOption } from './types'

export class HqSchemaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HqSchemaError'
  }
}

/** Table names are interpolated into DDL, so they are held to an identifier. */
export function tableName(table: string): string {
  if (!/^[A-Z_]\w*$/i.test(table))
    throw new HqSchemaError(`Invalid table name '${table}'.`)
  return table
}

/** The nth bound parameter (1-based) in this dialect's spelling. */
export function placeholder(dialect: SqlDialect, n: number): string {
  return dialect === 'postgres' ? `$${n}` : '?'
}

/**
 * Run one statement and answer its rows.
 *
 * Clients disagree on what `unsafe` returns: a promise of rows, a lazy
 * statement with `execute()`, or an object carrying `rows`. All three are
 * accepted so an adapter never has to wrap its client to use these stores.
 */
export async function runSql(client: SqlClient, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const statement = client.unsafe(sql, params) as { execute?: () => Promise<unknown> } | PromiseLike<unknown> | null | undefined
  const result = statement && typeof (statement as { execute?: unknown }).execute === 'function'
    ? await (statement as { execute: () => Promise<unknown> }).execute()
    : await statement
  if (Array.isArray(result))
    return result as Record<string, unknown>[]
  const rows = (result as { rows?: unknown } | null | undefined)?.rows
  return Array.isArray(rows) ? rows as Record<string, unknown>[] : []
}

/**
 * Ask the database which dialect it speaks.
 *
 * One statement valid on all three that answers differently on each, so
 * nothing fails and nothing is logged as a failed query:
 *
 *   loose = (1 = '1')    SQLite compares an integer with text and says no;
 *                        PostgreSQL and MySQL coerce the literal and say yes.
 *   ci    = ('a' = 'A')  MySQL's default collation ignores case; the other
 *                        two do not.
 *
 * A database that cannot be reached rejects, as the statement after it would.
 */
export async function detectSqlDialect(client: SqlClient): Promise<SqlDialect> {
  const row = (await runSql(client, 'SELECT (1 = \'1\') AS loose, (\'a\' = \'A\') AS ci'))[0]
  if (!row || !('loose' in row))
    throw new HqSchemaError('Could not tell the database\'s SQL dialect: the probe returned no row. Pass `dialect` explicitly.')
  const truthy = (value: unknown): boolean => value === true || value === 1 || value === 1n || value === '1' || value === 't' || value === 'true'
  if (!truthy(row.loose))
    return 'sqlite'
  return truthy(row.ci) ? 'mysql' : 'postgres'
}

/**
 * The dialect a store should use, as a function it awaits per statement: the
 * one given, or with `'auto'` the database's answer, asked once. A failed
 * probe is not remembered, so the next statement asks again.
 */
export function dialectOf(client: SqlClient, option: SqlDialectOption | undefined): () => Promise<SqlDialect> {
  if (option !== 'auto') {
    const fixed = Promise.resolve(option ?? 'sqlite')
    return () => fixed
  }
  let detected: Promise<SqlDialect> | undefined
  return () => (detected ??= detectSqlDialect(client).catch((error) => {
    detected = undefined
    throw error
  }))
}
