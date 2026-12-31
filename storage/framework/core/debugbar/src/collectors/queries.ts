import type { Collector, CollectorContext } from '../collectors'
import type { Collection } from '../context'
import type { QueryEntry } from '../types'
import { callerSource } from '../frames'
import { redactBindings, redactString } from '../redact'
import { analyzeQueries, isBookkeepingSql } from '../sql'

export interface QueryEvent {
  sql: string
  params?: unknown[]
  kind?: string
  durationMs?: number
  rowCount?: number
  error?: unknown
}

interface PendingSource {
  sql: string
  source?: string
}

/**
 * The application line that started a statement.
 *
 * It has to be read when the statement starts, while the caller is still on
 * the stack: by the time it ends, the stack is the driver's continuation.
 */
function rememberSource(collection: Collection, sql: string): void {
  let pending = collection.get<PendingSource[]>('queries:pending')

  if (!pending) {
    pending = []
    collection.set('queries:pending', pending)
  }

  if (pending.length < 200)
    pending.push({ sql, source: callerSource() })
}

function takeSource(collection: Collection, sql: string): string | undefined {
  const pending = collection.get<PendingSource[]>('queries:pending')
  if (!pending)
    return undefined

  for (let index = pending.length - 1; index >= 0; index--) {
    if (pending[index]!.sql === sql)
      return pending.splice(index, 1)[0]!.source
  }

  return undefined
}

export interface QueryHooks {
  // eslint-disable-next-line pickier/no-unused-vars
  onQueryStart?: (event: QueryEvent) => void
  // eslint-disable-next-line pickier/no-unused-vars
  onQueryEnd: (event: QueryEvent) => void
  // eslint-disable-next-line pickier/no-unused-vars
  onQueryError: (event: QueryEvent) => void
  /** A statement the model layer ran, reported once it has finished. */
  // eslint-disable-next-line pickier/no-unused-vars
  onModelQuery: (event: QueryEvent) => void
}

/** The hooks handed to the query builder. Separate so they can be driven directly. */
export function createQueryHooks({ current, config }: Pick<CollectorContext, 'current' | 'config'>): QueryHooks {
  const limit = config.queries.maxQueries

  const record = (event: QueryEvent, failed: boolean, source?: () => string | undefined): void => {
    const collection = current()
    if (!collection || typeof event?.sql !== 'string' || isBookkeepingSql(event.sql))
      return

    const duration = typeof event.durationMs === 'number' ? event.durationMs : 0
    const safeSql = redactString(event.sql)
    collection.push<QueryEntry>('queries', {
      sql: safeSql.length > 8000 ? `${safeSql.slice(0, 8000)} ...` : safeSql,
      params: redactBindings(event.params),
      start: Math.max(0, collection.elapsed() - duration),
      duration,
      rows: typeof event.rowCount === 'number' ? event.rowCount : undefined,
      kind: event.kind,
      source: source ? source() : takeSource(collection, event.sql),
      error: failed ? redactString(event.error instanceof Error ? event.error.message : String(event.error ?? 'failed')) : undefined,
    }, limit)
  }

  return {
    ...(config.queries.backtrace && {
      onQueryStart(event: QueryEvent) {
        const collection = current()
        if (collection && typeof event?.sql === 'string' && !isBookkeepingSql(event.sql))
          rememberSource(collection, event.sql)
      },
    }),
    onQueryEnd(event: QueryEvent) { record(event, false) },
    onQueryError(event: QueryEvent) { record(event, true) },
    // The model layer's SQLite executor is synchronous, so the caller is
    // still on the stack when its statement is reported.
    onModelQuery(event: QueryEvent) {
      record(event, event.error !== undefined, config.queries.backtrace ? callerSource : undefined)
    },
  }
}

export const queriesCollector: Collector = {
  name: 'queries',
  label: 'Queries',
  async install(context) {
    const { registerPersistentQueryHooks } = await import('@stacksjs/query-builder')
    const hooks = createQueryHooks(context)
    // bun-query-builder@0.6.5 routes both query-builder and ORM model
    // executors (SQLite, Postgres, MySQL, libSQL, standalone and inside
    // transactions) through config.hooks, so a single persistent hook
    // registration covers every statement without SQLite-only patching or
    // double-counting.
    return registerPersistentQueryHooks({
      ...(hooks.onQueryStart ? { onQueryStart: hooks.onQueryStart } : {}),
      onQueryEnd: hooks.onQueryEnd,
      onQueryError: hooks.onQueryError,
    } as Parameters<typeof registerPersistentQueryHooks>[0])
  },
  collect(collection) {
    return analyzeQueries(collection.list<QueryEntry>('queries'), {
      slowThresholdMs: collection.config.queries.slowThresholdMs,
      nPlusOneThreshold: collection.config.queries.nPlusOneThreshold,
      dropped: collection.dropped('queries'),
    })
  },
}
