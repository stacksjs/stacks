/**
 * The statements the model layer runs.
 *
 * `registerPersistentQueryHooks` hears the query builder (`db.selectFrom`)
 * and nothing else: `User.find(1)` and every other model call go through
 * bun-query-builder's model executor, which talks to its own connection and
 * calls no hook. So a tool that listed a request's queries listed none of the
 * ones an application mostly writes.
 *
 * For SQLite that connection is a `bun:sqlite` `Database` this package can
 * reach (it already bootstraps its pragmas), so its `query` and `run` are
 * wrapped here and each statement is published on a
 * `node:diagnostics_channel`. Nothing is wrapped until somebody observes, and
 * a wrapped call with no subscriber left is one property read.
 *
 * MySQL and Postgres model statements are not observed: their executor is
 * private to bun-query-builder and offers no seam. Neither are model
 * statements inside a transaction, which run on the transaction's connection.
 */
import { channel, subscribe, unsubscribe } from 'node:diagnostics_channel'

export const MODEL_QUERY_CHANNEL = 'stacks:orm:query'

export interface ModelQuery {
  sql: string
  params: unknown[]
  durationMs: number
  /** Rows returned by a read, or rows changed by a write. */
  rowCount?: number
  /** Set when the statement threw. The error is rethrown to the caller untouched. */
  error?: unknown
}

// eslint-disable-next-line pickier/no-unused-vars
type ModelQueryListener = (query: ModelQuery) => void

export const modelQueryChannel: ReturnType<typeof channel> = channel(MODEL_QUERY_CHANNEL)

interface SqliteStatement {
  [method: string]: unknown
}

interface SqliteDatabase {
  query: (sql: string) => SqliteStatement
  run: (sql: string, ...params: unknown[]) => { changes?: number }
}

const instrumented = new WeakSet<object>()
let lastDatabase: WeakRef<object> | undefined
let observers = 0
let resolveModelDatabase: (() => unknown) | undefined

/**
 * How to find the model executor's SQLite handle, supplied by this package's
 * entry so this module stays free of the query builder itself. It answers
 * undefined until the application's connection has been configured: asking
 * bun-query-builder for its handle before then would open its default
 * database, a file the application may not use at all.
 */
export function setModelDatabaseResolver(resolver: () => unknown): void {
  resolveModelDatabase = resolver
}

/**
 * Make sure the executor's current handle is being observed. A no-op without
 * observers. Cheap enough to call per request, which is what catches a handle
 * that was opened, or replaced, after the observer attached.
 */
export function ensureModelQueryObservation(): void {
  if (observers === 0 || !resolveModelDatabase)
    return

  try {
    noteModelDatabase(resolveModelDatabase())
  }
  catch {
    // No handle to observe: another dialect, or a connection not yet open.
  }
}

const EXECUTING = new Set(['all', 'get', 'run', 'values'])

function publish(sql: string, params: unknown[], started: number, rowCount?: number, error?: unknown): void {
  // Both prepared statements and direct writes accept a single array of bindings.
  const bound = params.length === 1 && Array.isArray(params[0]) ? params[0].slice() : params
  modelQueryChannel.publish({ sql, params: bound, durationMs: performance.now() - started, rowCount, ...(error !== undefined && { error }) } satisfies ModelQuery)
}

function timed<T>(sql: string, params: unknown[], method: string, run: () => T): T {
  const started = performance.now()
  let result: T

  try {
    result = run()
  }
  catch (error) {
    publish(sql, params, started, undefined, error)
    throw error
  }

  const rowCount = method === 'run'
    ? (result as { changes?: number } | undefined)?.changes
    : Array.isArray(result) ? result.length : result == null ? 0 : 1
  publish(sql, params, started, rowCount)
  return result
}

function observedStatement(statement: SqliteStatement, sql: string): SqliteStatement {
  return new Proxy(statement, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function')
        return value

      if (typeof property === 'string' && EXECUTING.has(property)) {
        return (...params: unknown[]) => modelQueryChannel.hasSubscribers
          ? timed(sql, params, property, () => value.apply(target, params))
          : value.apply(target, params)
      }

      return value.bind(target)
    },
  })
}

/**
 * Publish every statement `database` runs. Idempotent per handle.
 *
 * The handle's own `query` and `run` are replaced on the instance, so no
 * other connection is touched and the prototype stays as Bun ships it.
 */
export function instrumentSqliteDatabase(database: unknown): void {
  const raw = database as SqliteDatabase | undefined
  if (!raw || typeof raw.query !== 'function' || typeof raw.run !== 'function' || instrumented.has(raw))
    return

  instrumented.add(raw)

  const query = raw.query
  const run = raw.run
  raw.query = function observedQuery(sql: string): SqliteStatement {
    if (!modelQueryChannel.hasSubscribers)
      return query.call(raw, sql)
    const started = performance.now()
    try {
      return observedStatement(query.call(raw, sql), sql)
    }
    catch (error) {
      publish(sql, [], started, undefined, error)
      throw error
    }
  }
  raw.run = function observedRun(sql: string, ...params: unknown[]): { changes?: number } {
    if (!modelQueryChannel.hasSubscribers)
      return run.call(raw, sql, ...params)
    return timed(sql, params, 'run', () => run.call(raw, sql, ...params))
  }
}

/**
 * Called wherever this package learns the model executor's SQLite handle.
 * Remembers it, and wraps it at once when somebody is already observing.
 */
export function noteModelDatabase(database: unknown): void {
  if (!database || typeof database !== 'object')
    return

  lastDatabase = new WeakRef(database)
  if (observers > 0)
    instrumentSqliteDatabase(database)
}

/**
 * Observe the model layer's statements (SQLite). Returns a function that
 * stops observing.
 *
 * @example
 * ```ts
 * const stop = observeModelQueries(({ sql, durationMs }) => console.log(durationMs, sql))
 * ```
 */
export function observeModelQueries(listener: ModelQueryListener): () => void {
  const handle = (message: unknown): void => {
    try {
      listener(message as ModelQuery)
    }
    catch {
      // An observer must never change the result of the query it observes.
    }
  }
  subscribe(MODEL_QUERY_CHANNEL, handle)
  observers++
  // The handle may predate the first observer.
  const known = lastDatabase?.deref()
  if (known)
    instrumentSqliteDatabase(known)
  ensureModelQueryObservation()

  let stopped = false
  return () => {
    if (stopped)
      return

    stopped = true
    observers--
    unsubscribe(MODEL_QUERY_CHANNEL, handle)
  }
}
