/**
 * Per-connection SQLite safety PRAGMAs helper.
 *
 * Applies `foreign_keys = ON`, `busy_timeout`, `journal_mode = WAL`, and
 * `synchronous = NORMAL` per handle (tracked via WeakSet rather than a
 * process-wide boolean) so new or reopened connections always receive safety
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

const appliedHandles = new WeakSet<object>()
const inFlightHandles = new WeakMap<object, Promise<void>>()

export function buildSqliteSafetyPragmas(options: SqliteSafetyPragmaOptions = {}): string[] {
  const busyMs = Number.isFinite(options.busyTimeoutMs) ? Math.max(0, Math.floor(options.busyTimeoutMs!)) : 5000
  const sync = options.synchronous ?? 'NORMAL'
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
  if (appliedHandles.has(handle)) return
  const existing = inFlightHandles.get(handle)
  if (existing) {
    await existing
    return
  }

  const runPromise = (async () => {
    const statements = buildSqliteSafetyPragmas(options)
    for (const sql of statements) {
      if (typeof handle.run === 'function') {
        handle.run(sql)
      }
      else if (typeof handle.exec === 'function') {
        handle.exec(sql)
      }
      else if (typeof handle.unsafe === 'function') {
        await handle.unsafe(sql)
      }
    }
    appliedHandles.add(handle)
  })()

  inFlightHandles.set(handle, runPromise)
  try {
    await runPromise
  }
  finally {
    inFlightHandles.delete(handle)
  }
}
