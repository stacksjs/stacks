/**
 * Per-connection SQLite safety PRAGMAs helper.
 *
 * Applies `foreign_keys = ON`, `busy_timeout`, `journal_mode = WAL`, and
 * `synchronous = NORMAL` per handle so new or reopened connections always receive safety
 * PRAGMAs without race conditions.
 */

export interface SqliteSafetyPragmaOptions {
  busyTimeoutMs?: number
  walMode?: boolean
  foreignKeys?: boolean
  secureDelete?: boolean
  synchronous?: 'OFF' | 'NORMAL' | 'FULL' | 'EXTRA'
}

export interface SqliteExecutable {
  run?: (sql: string) => unknown
  exec?: (sql: string) => unknown
  unsafe?: (sql: string) => Promise<unknown> | unknown
}

const VALID_SYNCHRONOUS = new Set(['OFF', 'NORMAL', 'FULL', 'EXTRA'])
// Only adjacent equal requests share work. A later change can supersede any
// previous configuration, including one still in flight.
const latest = new WeakMap<object, { signature: string, done: Promise<void> }>()

export function buildSqliteSafetyPragmas(options: SqliteSafetyPragmaOptions = {}): string[] {
  const busyMs = Number.isFinite(options.busyTimeoutMs) ? Math.max(0, Math.floor(options.busyTimeoutMs!)) : 5000
  const rawSync = String(options.synchronous ?? 'NORMAL').trim().toUpperCase()
  const sync = VALID_SYNCHRONOUS.has(rawSync) ? rawSync : 'NORMAL'
  const statements: string[] = []
  if (options.foreignKeys !== false) statements.push('PRAGMA foreign_keys = ON;')
  statements.push(`PRAGMA busy_timeout = ${busyMs};`)
  if (options.walMode !== false) statements.push('PRAGMA journal_mode = WAL;')
  statements.push(`PRAGMA synchronous = ${sync};`)
  if (options.secureDelete) statements.push('PRAGMA secure_delete = ON;')
  return statements
}

export async function applySqliteSafetyPragmas(
  handle: SqliteExecutable,
  options: SqliteSafetyPragmaOptions = {},
): Promise<void> {
  if (!handle || typeof handle !== 'object') return

  const canExecute = typeof handle.run === 'function' || typeof handle.exec === 'function' || typeof handle.unsafe === 'function'
  if (!canExecute) return

  const statements = buildSqliteSafetyPragmas(options)
  const signature = statements.join('|')
  const previous = latest.get(handle)
  if (previous?.signature === signature)
    return previous.done

  const apply = async (): Promise<void> => {
    for (const sql of statements) {
      if (typeof handle.run === 'function') {
        await handle.run(sql)
      }
      else if (typeof handle.exec === 'function') {
        await handle.exec(sql)
      }
      else if (typeof handle.unsafe === 'function') {
        await handle.unsafe(sql)
      }
    }
  }

  // A failed request rejects for its caller. The next must still run every
  // statement, since the previous request may have changed only some settings.
  const done = previous ? previous.done.then(apply, apply) : apply()
  latest.set(handle, { signature, done })

  try {
    await done
  }
  catch (error) {
    if (latest.get(handle)?.done === done)
      latest.delete(handle)
    throw error
  }
}
