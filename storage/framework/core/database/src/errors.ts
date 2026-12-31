/**
 * Normalized cross-dialect database error classification, transient retry helper,
 * and lexer-safe SQL placeholder compilation.
 */

export type NormalizedDatabaseErrorCode =
  | 'UNIQUE_VIOLATION'
  | 'FOREIGN_KEY_VIOLATION'
  | 'NOT_NULL_VIOLATION'
  | 'CHECK_VIOLATION'
  | 'BUSY'
  | 'SERIALIZATION_FAILURE'
  | 'DEADLOCK'
  | 'LOCK_TIMEOUT'
  | 'CONNECTION_ERROR'
  | 'UNKNOWN'

export class NormalizedDatabaseError extends Error {
  readonly code: NormalizedDatabaseErrorCode
  readonly retryable: boolean
  readonly original: unknown

  constructor(code: NormalizedDatabaseErrorCode, message: string, original: unknown) {
    super(message)
    this.name = 'NormalizedDatabaseError'
    this.code = code
    this.retryable = code === 'BUSY' || code === 'SERIALIZATION_FAILURE' || code === 'DEADLOCK' || code === 'LOCK_TIMEOUT'
    this.original = original
  }
}

/** Classify SQLite, PostgreSQL, and MySQL driver errors into one portable code set. */
export function normalizeDatabaseError(error: unknown): NormalizedDatabaseError {
  if (error instanceof NormalizedDatabaseError)
    return error

  const rec = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>
  const rawCode = String(rec.code ?? rec.errno ?? rec.sqlState ?? '').toUpperCase()
  const message = error instanceof Error ? error.message : String(error ?? 'Database error')
  const lower = message.toLowerCase()

  if (rawCode === '23505' || rawCode === 'SQLITE_CONSTRAINT_UNIQUE' || rawCode === 'SQLITE_CONSTRAINT_PRIMARYKEY' || rawCode === '1062' || lower.includes('unique constraint') || lower.includes('duplicate key'))
    return new NormalizedDatabaseError('UNIQUE_VIOLATION', message, error)
  if (rawCode === '23503' || rawCode === 'SQLITE_CONSTRAINT_FOREIGNKEY' || rawCode === '1451' || rawCode === '1452' || lower.includes('foreign key constraint'))
    return new NormalizedDatabaseError('FOREIGN_KEY_VIOLATION', message, error)
  if (rawCode === '23502' || rawCode === 'SQLITE_CONSTRAINT_NOTNULL' || rawCode === '1048' || lower.includes('not null constraint'))
    return new NormalizedDatabaseError('NOT_NULL_VIOLATION', message, error)
  if (rawCode === '23514' || rawCode === 'SQLITE_CONSTRAINT_CHECK' || lower.includes('check constraint'))
    return new NormalizedDatabaseError('CHECK_VIOLATION', message, error)
  if (rawCode === '40001' || lower.includes('could not serialize access'))
    return new NormalizedDatabaseError('SERIALIZATION_FAILURE', message, error)
  if (rawCode === '40P01' || rawCode === '1213' || lower.includes('deadlock'))
    return new NormalizedDatabaseError('DEADLOCK', message, error)
  if (rawCode === '55P03' || rawCode === '1205' || lower.includes('lock timeout') || lower.includes('lock wait timeout'))
    return new NormalizedDatabaseError('LOCK_TIMEOUT', message, error)
  if (rawCode.startsWith('SQLITE_BUSY') || rawCode.startsWith('SQLITE_LOCKED') || lower.includes('database is locked') || lower.includes('database is busy'))
    return new NormalizedDatabaseError('BUSY', message, error)
  if (rawCode.startsWith('08') || lower.includes('econnrefused') || lower.includes('connection terminated') || lower.includes('connection closed'))
    return new NormalizedDatabaseError('CONNECTION_ERROR', message, error)

  return new NormalizedDatabaseError('UNKNOWN', message, error)
}

/** Convenience predicate over {@link normalizeDatabaseError} for portable error-code checks. */
export function isDatabaseError(error: unknown, code: NormalizedDatabaseErrorCode): boolean {
  return normalizeDatabaseError(error).code === code
}

export interface DatabaseRetryOptions {
  maxAttempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
}

/** Retry a database operation on transient lock/serialization/busy errors with jittered backoff. */
export async function withDatabaseRetry<T>(work: () => Promise<T>, options: DatabaseRetryOptions = {}): Promise<T> {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 4))
  const baseDelayMs = Math.max(1, Math.floor(options.baseDelayMs ?? 15))
  const maxDelayMs = Math.max(baseDelayMs, Math.floor(options.maxDelayMs ?? 500))

  let attempt = 0

  for (;;) {
    attempt++

    try {
      return await work()
    }
    catch (error) {
      const normalized = normalizeDatabaseError(error)
      if (!normalized.retryable || attempt >= maxAttempts)
        throw error

      const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)))
      const jittered = Math.floor(delay * (0.75 + Math.random() * 0.5))
      await new Promise(resolve => setTimeout(resolve, jittered))
    }
  }
}

/**
 * Compile `?` positional placeholders to `$1..$N` for PostgreSQL while ignoring
 * `?` inside single-quoted string literals, double-quoted identifiers, `--`
 * line comments, `/* ... *\/` block comments, and PostgreSQL JSONB operators
 * (`?`, `?|`, `?&` preceded by an expression token rather than an operator).
 */
export function compileSqlPlaceholders(sql: string, dialect: 'sqlite' | 'postgres' | 'mysql'): string {
  if (dialect !== 'postgres')
    return sql

  let index = 0
  let out = ''
  let i = 0

  while (i < sql.length) {
    const ch = sql[i]!
    const next = sql[i + 1]
    // Single-quoted string literal (handles '' escapes)
    if (ch === '\'') {
      out += ch
      i++

      while (i < sql.length) {
        const c = sql[i]!
        out += c
        i++

        if (c === '\'') {
          if (sql[i] === '\'') {
            out += sql[i]!
            i++
          }
          else {
            break
          }
        }
      }
      continue
    }
    // Double-quoted identifier (handles "" escapes)
    if (ch === '"') {
      out += ch
      i++

      while (i < sql.length) {
        const c = sql[i]!
        out += c
        i++

        if (c === '"') {
          if (sql[i] === '"') {
            out += sql[i]!
            i++
          }
          else {
            break
          }
        }
      }
      continue
    }
    // Line comment
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') {
        out += sql[i]!
        i++
      }
      continue
    }
    // Block comment
    if (ch === '/' && next === '*') {
      out += '/*'
      i += 2

      while (i < sql.length) {
        if (sql[i] === '*' && sql[i + 1] === '/') {
          out += '*/'
          i += 2
          break
        }

        out += sql[i]!
        i++
      }
      continue
    }
    // Escaped Postgres JSONB operator `??`, `?|`, `?&`
    if (ch === '?' && (next === '|' || next === '&')) {
      out += ch + next
      i += 2
      continue
    }

    if (ch === '?' && next === '?') {
      out += '?'
      i += 2
      continue
    }

    if (ch === '?') {
      out += `$${++index}`
      i++
      continue
    }

    out += ch
    i++
  }

  return out
}
