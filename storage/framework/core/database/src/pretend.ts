/**
 * Dry-run query capture (`DB.pretend(callback)`).
 *
 * Mirrors Laravel's `DB::pretend(fn)`: uses `AsyncLocalStorage` so any query
 * issued inside `callback` (through `db.selectFrom`, `db.insertInto`,
 * `db.updateTable`, `db.deleteFrom`, `db.unsafe`, or ORM model queries) is
 * captured as `{ sql, bindings, time: 0 }` without executing against or
 * mutating the underlying database.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

export interface PretendedQuery {
  sql: string
  bindings: unknown[]
  time: number
}

const PRETEND_STORAGE_KEY = Symbol.for('stacks.database.pretendStorage')

function getPretendStorage(): AsyncLocalStorage<PretendedQuery[]> {
  const host = globalThis as unknown as Record<symbol, AsyncLocalStorage<PretendedQuery[]> | undefined>
  return host[PRETEND_STORAGE_KEY] ??= new AsyncLocalStorage<PretendedQuery[]>()
}

/** Whether the current async execution context is inside `DB.pretend(...)`. */
export function isPretending(): boolean {
  return getPretendStorage().getStore() !== undefined
}

/** Record a dry-run query in the active `DB.pretend(...)` scope, if any. */
export function recordPretendedQuery(sql: string, bindings: unknown[] = []): void {
  const store = getPretendStorage().getStore()
  if (!store) return

  store.push({
    sql: String(sql),
    bindings: Array.isArray(bindings) ? [...bindings] : [],
    time: 0,
  })
}

/**
 * Execute `callback` in pretend (dry-run) mode, capturing all SQL statements
 * and bound parameters without executing them against the database.
 *
 * @example
 * ```ts
 * import { DB } from '@stacksjs/database'
 *
 * const queries = await DB.pretend(async () => {
 *   await DB.selectFrom('users').where('active', '=', 1).get()
 *   await DB.insertInto('users').values({ name: 'Ada' }).execute()
 * })
 * // queries => [{ sql: 'SELECT ...', bindings: [1], time: 0 }, ...]
 * ```
 */
export async function pretend(callback: () => unknown | Promise<unknown>): Promise<PretendedQuery[]> {
  const queries: PretendedQuery[] = []
  await getPretendStorage().run(queries, async () => {
    await callback()
  })
  return queries
}

/**
 * Extract `{ sql, bindings }` from a bun-query-builder fluent chain or raw handle.
 */
export function extractBuilderSql(builder: unknown, fallbackBindings: unknown[] = []): { sql: string, bindings: unknown[] } {
  if (!builder || typeof builder !== 'object')
    return { sql: '', bindings: [...fallbackBindings] }

  const obj = builder as Record<string, unknown>
  const builderParams = typeof obj.toParams === 'function' ? (obj.toParams as () => unknown[])() : undefined
  const resolvedFallback = Array.isArray(builderParams) && builderParams.length > 0
    ? builderParams
    : fallbackBindings

  if (typeof obj.toSQL === 'function') {
    const rawSql = (obj.toSQL as () => unknown)()
    if (typeof rawSql === 'string') {
      return { sql: rawSql, bindings: [...resolvedFallback] }
    }

    if (rawSql && typeof rawSql === 'object') {
      const record = rawSql as { sql?: unknown, params?: unknown[], bindings?: unknown[] }
      const bindings = Array.isArray(record.bindings)
        ? record.bindings
        : Array.isArray(record.params)
          ? record.params
          : resolvedFallback
      return {
        sql: String(record.sql ?? ''),
        bindings: [...bindings],
      }
    }
  }

  if (typeof obj.toSql === 'function') {
    const raw = (obj.toSql as () => unknown)()
    if (typeof raw === 'string') {
      return { sql: raw, bindings: [...resolvedFallback] }
    }

    if (raw && typeof raw === 'object') {
      const record = raw as { sql?: unknown, params?: unknown[], bindings?: unknown[] }
      const bindings = Array.isArray(record.bindings)
        ? record.bindings
        : Array.isArray(record.params)
          ? record.params
          : resolvedFallback
      return {
        sql: String(record.sql ?? ''),
        bindings: [...bindings],
      }
    }
  }

  if (typeof obj.toText === 'function') {
    const sql = String((obj.toText as () => unknown)() ?? '')
    return { sql, bindings: [...resolvedFallback] }
  }

  return { sql: '', bindings: [...resolvedFallback] }
}
