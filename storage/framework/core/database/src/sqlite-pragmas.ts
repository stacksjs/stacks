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

const VALID_SYNCHRONOUS = new Set(['OFF', 'NORMAL', 'FULL', 'EXTRA'])
const appliedHandles = new WeakMap<object, Set<string>>()
const inFlightHandles = new WeakMap<object, Map<string, Promise<void>>>()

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
  const applied = appliedHandles.get(handle)
  if (applied?.has(signature)) return

  let inflightMap = inFlightHandles.get(handle)
  const existing = inflightMap?.get(signature)
  if (existing) {
    await existing
    return
  }

  const runPromise = (async () => {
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
    let set = appliedHandles.get(handle)
    if (!set) {
      set = new Set<string>()
      appliedHandles.set(handle, set)
    }
    set.add(signature)
  })()

  if (!inflightMap) {
    inflightMap = new Map()
    inFlightHandles.set(handle, inflightMap)
  }
  inflightMap.set(signature, runPromise)
  try {
    await runPromise
  }
  finally {
    inflightMap.delete(signature)
  }
}
