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

function normalizeDialectName(value: unknown): SqlDialect | null {
  if (typeof value !== 'string')
    return null

  const lower = value.trim().toLowerCase()
  if (lower === 'sqlite' || lower === 'sqlite3' || lower === 'better-sqlite3')
    return 'sqlite'
  if (lower === 'postgres' || lower === 'postgresql' || lower === 'pg')
    return 'postgres'
  if (lower === 'mysql' || lower === 'mysql2' || lower === 'mariadb')
    return 'mysql'

  return null
}

function dialectFromClientMetadata(client: SqlClient): SqlDialect | null {
  const meta = client as SqlClient & {
    dialect?: unknown
    driver?: unknown
    options?: { adapter?: unknown, dialect?: unknown }
  }
  return normalizeDialectName(meta.dialect)
    ?? normalizeDialectName(meta.driver)
    ?? normalizeDialectName(meta.options?.adapter)
    ?? normalizeDialectName(meta.options?.dialect)
}

function firstStringValue(row: Record<string, unknown> | undefined): string | null {
  if (!row)
    return null

  for (const value of Object.values(row)) {
    if (typeof value === 'string' && value.length > 0)
      return value
  }

  return null
}

/**
 * Ask the database which dialect it speaks using authoritative engine/version
 * metadata instead of collation-dependent string comparisons.
 *
 * 1. Honor explicit driver metadata if the client exposes it.
 * 2. Probe `SELECT version() AS version` (PostgreSQL and MySQL/MariaDB),
 *    confirming bare MySQL version strings via `SELECT @@version_comment`.
 * 3. Fall back to dialect-specific probes (`sqlite_version()`, `@@version`,
 *    `current_setting('server_version')`) for SQLite and minimal adapters.
 *
 * A database that cannot be reached rejects with the underlying connection error.
 */
export async function detectSqlDialect(client: SqlClient): Promise<SqlDialect> {
  const fromMeta = dialectFromClientMetadata(client)
  if (fromMeta)
    return fromMeta

  let firstError: unknown
  let gotEmptyRow = false

  try {
    const rows = await runSql(client, 'SELECT version() AS version')
    const version = firstStringValue(rows[0])

    if (version !== null) {
      if (/postgres|cockroach/i.test(version))
        return 'postgres'
      if (/mysql|mariadb/i.test(version))
        return 'mysql'
      // Bare numeric MySQL version strings (e.g. "8.0.36") may omit the engine name;
      // verify authoritatively via MySQL's @@version_comment or PostgreSQL's current_setting.
      try {
        const commentRows = await runSql(client, 'SELECT @@version_comment AS comment')
        if (firstStringValue(commentRows[0]) !== null)
          return 'mysql'
      }
      catch {}

      try {
        const pgRows = await runSql(client, 'SELECT current_setting(\'server_version\') AS version')
        if (firstStringValue(pgRows[0]) !== null)
          return 'postgres'
      }
      catch {}
    }
    else {
      gotEmptyRow = true
    }
  }
  catch (error) {
    firstError = error
  }

  try {
    const rows = await runSql(client, 'SELECT sqlite_version() AS version')
    if (firstStringValue(rows[0]) !== null)
      return 'sqlite'

    gotEmptyRow = true
  }
  catch (error) {
    firstError ??= error
  }

  try {
    const rows = await runSql(client, 'SELECT @@version AS version')
    if (firstStringValue(rows[0]) !== null)
      return 'mysql'

    gotEmptyRow = true
  }
  catch (error) {
    firstError ??= error
  }

  try {
    const rows = await runSql(client, 'SELECT current_setting(\'server_version\') AS version')
    if (firstStringValue(rows[0]) !== null)
      return 'postgres'

    gotEmptyRow = true
  }
  catch (error) {
    firstError ??= error
  }

  if (!gotEmptyRow && firstError !== undefined)
    throw firstError

  throw new HqSchemaError('Could not tell the database\'s SQL dialect: the probe returned no row. Pass `dialect` explicitly.')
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
