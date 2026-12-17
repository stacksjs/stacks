export interface SqliteSafetyPragmaOptions {
  /** Enforce foreign key constraints at runtime. Default `true`. */
  foreignKeys?: boolean
  /** Enable write-ahead logging for concurrent web/API access. Default `true`. */
  wal?: boolean
  /** Busy timeout in milliseconds. Default `5000`. */
  busyTimeoutMs?: number
  /** Synchronization mode. Default `'NORMAL'`. */
  synchronous?: 'NORMAL' | 'FULL'
  /**
   * Zero freed pages on delete (`PRAGMA secure_delete = ON`) so purged PII,
   * expired clips, and revoked tokens are not left in SQLite freelist pages.
   * Default `true`.
   */
  secureDelete?: boolean
}

/** Build the ordered list of runtime SQLite safety PRAGMA statements. */
export function sqliteSafetyPragmas(options: SqliteSafetyPragmaOptions = {}): string[] {
  const statements: string[] = []
  if (options.foreignKeys !== false)
    statements.push('PRAGMA foreign_keys = ON')
  if (options.wal !== false)
    statements.push('PRAGMA journal_mode = WAL')
  const timeout = Number.isFinite(options.busyTimeoutMs) ? Math.max(0, Math.floor(options.busyTimeoutMs!)) : 5000
  statements.push(`PRAGMA busy_timeout = ${timeout}`)
  statements.push(`PRAGMA synchronous = ${options.synchronous === 'FULL' ? 'FULL' : 'NORMAL'}`)
  if (options.secureDelete !== false)
    statements.push('PRAGMA secure_delete = ON')
  return statements
}

/** Execute runtime SQLite safety PRAGMAs against any driver exposing `unsafe(sql).execute()`. */
export async function applySqliteSafetyPragmas(
  database: { unsafe: (sql: string) => { execute: () => Promise<unknown> } },
  options: SqliteSafetyPragmaOptions = {},
): Promise<string[]> {
  const statements = sqliteSafetyPragmas(options)
  for (const sql of statements)
    await database.unsafe(sql).execute()
  return statements
}
