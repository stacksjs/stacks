/**
 * Lazy accessor for `@stacksjs/query-builder` so importing
 * `@stacksjs/database/runtime` does not eagerly parse and initialize
 * `bun-query-builder` + `bunfig` before the first query or config write.
 *
 * `db` is already a lazy Proxy whose real query-builder instance is created
 * on first property access; deferring the underlying module load keeps the
 * request-time database barrel lean with zero overhead after the first call.
 */

type QueryBuilderModule = typeof import('@stacksjs/query-builder')

let cachedQueryBuilder: QueryBuilderModule | undefined

export function loadQueryBuilder(): QueryBuilderModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedQueryBuilder ??= require('@stacksjs/query-builder') as QueryBuilderModule
}

/**
 * Per-connection SQLite bootstrap pragmas applied by `@stacksjs/query-builder`.
 * Mirrored as a leaf constant so `@stacksjs/database/runtime` exports it
 * without eagerly loading `bun-query-builder` (verified for exact parity by
 * `core/database/tests/sqlite-pragmas.test.ts`).
 */
export const SQLITE_BOOTSTRAP_PRAGMAS = [
  'PRAGMA journal_mode = WAL',
  'PRAGMA synchronous = NORMAL',
  'PRAGMA foreign_keys = ON',
  'PRAGMA busy_timeout = 5000',
  'PRAGMA temp_store = MEMORY',
  'PRAGMA cache_size = -16000',
  'PRAGMA wal_autocheckpoint = 100',
] as const
