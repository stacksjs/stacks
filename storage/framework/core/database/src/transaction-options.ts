import { db, getDatabaseDialect } from './utils'

/** Acquire SQLite's writer lock before reading; other providers reject sqliteMode. */
export function sqliteWriteOptions(dialect: ReturnType<typeof getDatabaseDialect> = getDatabaseDialect()): { sqliteMode?: 'immediate' } {
  return dialect === 'sqlite' ? { sqliteMode: 'immediate' } : {}
}

/**
 * Run a database write transaction that automatically acquires SQLite's
 * `IMMEDIATE` writer lock before reading, avoiding `SQLITE_BUSY_SNAPSHOT`
 * failures under multi-process concurrency with `retries: 0`.
 */
export function writeTransaction<T>(
  fn: (trx: typeof db) => Promise<T>,
  options: Record<string, unknown> = {},
): Promise<T> {
  return db.transaction(fn as never, { ...sqliteWriteOptions(), ...options } as never) as Promise<T>
}

/**
 * Use statement snapshots for short operations whose locks serialize writers.
 * MySQL cannot change isolation inside Bun's transaction callback; SQLite
 * instead reserves its sole writer. Savepoints inherit the parent's isolation.
 */
export function readCommittedTransactionOptions(dialect: ReturnType<typeof getDatabaseDialect> = getDatabaseDialect()): { isolation?: 'read committed' | 'serializable', sqliteMode?: 'immediate' } {
  if (dialect === 'postgres') return { isolation: 'read committed' }
  if (dialect === 'sqlite') return { isolation: 'serializable', sqliteMode: 'immediate' }
  // Explicitly clear a configured isolation override that Bun cannot apply.
  return { isolation: undefined }
}
