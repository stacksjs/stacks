import type { RequestInstance } from '@stacksjs/types'
import { config } from '@stacksjs/config'
import { db, mutationCount, sql, sqlDateTime } from '@stacksjs/database/runtime'
import { Controller } from '@stacksjs/server/controllers/base'
import { requireDashboardAdmin } from '../Actions/Dashboard/dashboard-response'
import { dashboardQueryColumns } from '../Actions/Dashboard/Queries/query-dashboard'

const MAX_PER_PAGE = 100

function isRequestLike(input: unknown): input is RequestInstance {
  if (!input || typeof input !== 'object')
    return false

  const candidate = input as Record<string, unknown>
  return typeof candidate.get === 'function'
    || typeof candidate.getParamAsInt === 'function'
    || typeof candidate.getParam === 'function'
    || input instanceof Request
}

function clampPage(value: unknown, fallback = 1): number {
  const n = Number(value)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback
}

function clampPerPage(value: unknown, fallback = 10): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 1)
    return fallback

  return Math.min(MAX_PER_PAGE, Math.floor(n))
}

function readRequestParam(request: RequestInstance, key: string): unknown {
  if (typeof request.get === 'function')
    return request.get(key)

  try {
    return new URL(request.url).searchParams.get(key) ?? undefined
  }
  catch {
    return undefined
  }
}

const DAY_MS = 86_400_000
/** `2026-09-10T11` - the stored timestamp truncated to its hour. */
const HOUR_PREFIX = 13
/** `2026-09-10` - truncated to its day. */
const DAY_PREFIX = 10

/**
 * The hour bucket as the dashboard reads it: `2026-09-10 11:00:00`.
 *
 * Buckets are prefixes of the stored timestamp rather than the output of a
 * date function, because `strftime` and `datetime` exist only on SQLite. The
 * stored format is fixed (see `sqlDateTime`), so a prefix is exact, and the
 * label is restored here rather than in SQL.
 */
function hourLabel(bucket: string): string {
  return `${String(bucket).replace('T', ' ')}:00:00`
}

/**
 * The query type is the first element of the JSON array in `tags`, written by
 * the query logger. Read here rather than in SQL: the JSON functions differ
 * per dialect and PostgreSQL has none by these names.
 */
function queryTypeFromTags(tags: string | null | undefined): string {
  if (!tags)
    return 'unknown'

  try {
    const parsed = JSON.parse(tags) as unknown
    const first = Array.isArray(parsed) ? parsed[0] : undefined
    return typeof first === 'string' && first ? first : 'unknown'
  }
  catch {
    return 'unknown'
  }
}

export default class QueryController extends Controller {
  /**
   * Get query statistics for the dashboard
   */
  async getStats() {
    try {
      // Get the total number of queries
      const totalQueries = await db
        .selectFrom('query_logs')
        .select(db.fn.count('id').as('count'))
        .executeTakeFirstOrThrow()

      // `tags` is a string column holding a JSON array whose first element is
      // the query type. Grouping by the whole column keeps this portable:
      // `json_extract` is SQLite and MySQL only, and PostgreSQL has no such
      // function, so the previous projection made this endpoint fail there.
      // The distinct tag sets are few, so folding them by type here is cheap.
      const tagStats = await db
        .selectFrom('query_logs')
        .select([
          'tags',
          db.fn.count('id').as('count'),
          db.fn.avg('duration').as('avg_duration'),
        ])
        .groupBy('tags')
        .execute() as Array<{ tags: string | null, count: number | string, avg_duration: number | string | null }>

      const byType = new Map<string, { count: number, durationTotal: number }>()

      for (const row of tagStats) {
        const type = queryTypeFromTags(row.tags)
        const count = Number(row.count) || 0
        const entry = byType.get(type) ?? { count: 0, durationTotal: 0 }
        entry.count += count
        entry.durationTotal += Number(row.avg_duration ?? 0) * count
        byType.set(type, entry)
      }

      // Get counts by status
      const statusStats = await db
        .selectFrom('query_logs')
        .select(['status', db.fn.count('id').as('count')])
        .groupBy('status')
        .execute()

      // Get count of slow queries over time (last 24 hours)
      const slowQueriesTimeline = await db
        .selectFrom('query_logs')
        .select([
          sql`substr(executed_at, 1, 13)`.as('hour'),
          db.fn.count('id').as('count'),
        ])
        .where('status', '=', 'slow')
        .where('executed_at', '>=', sqlDateTime(new Date(Date.now() - 86_400_000)))
        .groupBy('hour')
        .orderBy('hour')
        .execute() as Array<{ hour: string, count: number | string }>

      return {
        totalQueries: totalQueries.count,
        byType: [...byType].map(([type, entry]) => ({ type, count: entry.count })),
        byStatus: statusStats,
        avgDuration: [...byType].map(([type, entry]) => ({
          type,
          avg_duration: entry.count === 0 ? 0 : entry.durationTotal / entry.count,
        })),
        slowQueriesTimeline: slowQueriesTimeline.map(row => ({
          hour: hourLabel(row.hour),
          count: Number(row.count) || 0,
        })),
        // Include system settings for reference
        settings: {
          slowThreshold: config.database?.queryLogging?.slowThreshold || 100,
        },
      }
    }
    catch (error: unknown) {
      console.error('[dashboard/api] QueryController.getStats failed:', error)
      throw new Error('Failed to fetch query statistics.')
    }
  }

  /**
   * Get a paginated list of recent queries
   */
  async getRecentQueries(
    input: RequestInstance | {
      page?: number
      perPage?: number
      connection?: string
      type?: string
      status?: string
      search?: string
    } = {},
  ) {
    const req = isRequestLike(input) ? input : null
    const opts = req ? {} : (input as {
      page?: number
      perPage?: number
      connection?: string
      type?: string
      status?: string
      search?: string
    })
    const page = clampPage(req ? readRequestParam(req, 'page') : opts.page, 1)
    const perPage = clampPerPage(req ? (readRequestParam(req, 'perPage') ?? readRequestParam(req, 'per_page')) : opts.perPage, 10)
    const connection = String((req ? readRequestParam(req, 'connection') : opts.connection) ?? 'all') || 'all'
    const type = String((req ? readRequestParam(req, 'type') : opts.type) ?? 'all') || 'all'
    const status = String((req ? readRequestParam(req, 'status') : opts.status) ?? 'all') || 'all'
    const search = String((req ? readRequestParam(req, 'search') : opts.search) ?? '')

    try {
      // The wrapped builder is mutable: every chained call rewrites the
      // same statement text, so a count projection would clobber the
      // data projection on a shared instance. Route both queries
      // through one filter helper over independent builders instead.
      const applyFilters = (q: ReturnType<typeof db.selectFrom<'query_logs'>>): ReturnType<typeof db.selectFrom<'query_logs'>> => {
        if (connection !== 'all')
          q = q.where('connection', '=', connection)

        if (status !== 'all')
          q = q.where('status', '=', status as 'completed' | 'failed' | 'slow')

        if (type !== 'all')
          q = q.where('tags', 'like', `%"${type}"%`)

        if (search) {
          // Parenthesized OR-group with bound parameters.
          q = q.whereAny(['query', 'model', 'method', 'affected_tables'], 'like', `%${search}%`)
        }

        return q
      }

      // Get total count for pagination
      const totalResult = await applyFilters(db.selectFrom('query_logs'))
        .select(db.fn.count('id').as('count'))
        .executeTakeFirstOrThrow()
      const total = Number(totalResult.count)

      // Apply pagination
      const offset = (page - 1) * perPage

      // Execute paginated query
      const results = await applyFilters(db.selectFrom('query_logs'))
        .select([
          'id',
          'query',
          'normalized_query',
          'duration',
          'connection',
          'status',
          'executed_at',
          'model',
          'method',
          'rows_affected',
          'tags',
        ])
        .orderBy('executed_at', 'desc')
        .limit(perPage)
        .offset(offset)
        .execute()

      return {
        data: results,
        meta: {
          current_page: page,
          per_page: perPage,
          total,
          last_page: Math.ceil(total / perPage),
        },
      }
    }
    catch (error: unknown) {
      console.error('[dashboard/api] QueryController.getRecentQueries failed:', error)
      throw new Error('Failed to fetch recent queries.')
    }
  }

  /**
   * Get a list of slow queries
   */
  async getSlowQueries(
    input: RequestInstance | {
      page?: number
      perPage?: number
      threshold?: number
      connection?: string
      search?: string
    } = {},
  ) {
    const req = isRequestLike(input) ? input : null
    const opts = req ? {} : (input as {
      page?: number
      perPage?: number
      threshold?: number
      connection?: string
      search?: string
    })
    const page = clampPage(req ? readRequestParam(req, 'page') : opts.page, 1)
    const perPage = clampPerPage(req ? (readRequestParam(req, 'perPage') ?? readRequestParam(req, 'per_page')) : opts.perPage, 10)
    const rawThreshold = req ? readRequestParam(req, 'threshold') : opts.threshold
    const parsedThreshold = Number(rawThreshold)
    const threshold = rawThreshold !== undefined && rawThreshold !== '' && Number.isFinite(parsedThreshold)
      ? parsedThreshold
      : 0
    const connection = String((req ? readRequestParam(req, 'connection') : opts.connection) ?? 'all') || 'all'
    const search = String((req ? readRequestParam(req, 'search') : opts.search) ?? '')

    try {
      let slowThreshold = threshold
      if (slowThreshold < 0)
        slowThreshold = config.database?.queryLogging?.slowThreshold || 100

      // Mutable builder: see getRecentQueries for why count and data
      // queries are independent builders sharing one filter helper.
      const applyFilters = (q: ReturnType<typeof db.selectFrom<'query_logs'>>): ReturnType<typeof db.selectFrom<'query_logs'>> => {
        q = q.where('duration', '>=', slowThreshold)

        if (connection !== 'all')
          q = q.where('connection', '=', connection)

        if (search) {
          q = q.whereAny(['query', 'model', 'method', 'affected_tables'], 'like', `%${search}%`)
        }

        return q
      }

      const totalResult = await applyFilters(db.selectFrom('query_logs'))
        .select(db.fn.count('id').as('count'))
        .executeTakeFirstOrThrow()
      const total = Number(totalResult.count)

      const offset = (page - 1) * perPage

      const results = await applyFilters(db.selectFrom('query_logs'))
        .select([
          'id',
          'query',
          'normalized_query',
          'duration',
          'connection',
          'status',
          'executed_at',
          'model',
          'method',
          'rows_affected',
          'optimization_suggestions',
          'affected_tables',
          'indexes_used',
          'missing_indexes',
        ])
        .orderBy('duration', 'desc')
        .limit(perPage)
        .offset(offset)
        .execute()

      return {
        data: results,
        meta: {
          current_page: page,
          per_page: perPage,
          total,
          last_page: Math.ceil(total / perPage),
          threshold: slowThreshold,
        },
      }
    }
    catch (error: unknown) {
      console.error('[dashboard/api] QueryController.getSlowQueries failed:', error)
      throw new Error('Failed to fetch slow queries.')
    }
  }

  /**
   * Get a single query by ID
   */
  async getQuery(input: RequestInstance | number) {
    let id: number

    if (isRequestLike(input)) {
      const fromMethod = typeof input.getParamAsInt === 'function'
        ? input.getParamAsInt('id')
        : Number((input as unknown as { params?: Record<string, string> }).params?.id)
      id = Number(fromMethod)
    }
    else {
      id = Number(input)
    }

    if (!Number.isInteger(id) || id <= 0)
      throw new Error('Invalid query id')

    try {
      const query = await db
        .selectFrom('query_logs')
        .select([...dashboardQueryColumns])
        .where('id', '=', id)
        .executeTakeFirst()

      if (!query)
        throw new Error('Query not found')

      // Parse JSON fields (safely — data may be corrupted)
      /*
       * The row's fields arrive `unknown` - the query builder has no schema for
       * this table - so this takes what it is given and decides. Reading a JSON
       * column is exactly the place a value has to be checked rather than
       * trusted: it is text somebody else wrote.
       */
      const safeParse = (val: unknown, fallback: unknown = []): unknown => {
        if (typeof val !== 'string' || !val)
          return fallback

        try { return JSON.parse(val) }
        catch { return fallback }
      }

      return {
        ...query,
        tags: safeParse(query.tags),
        affected_tables: safeParse(query.affected_tables),
        indexes_used: safeParse(query.indexes_used),
        missing_indexes: safeParse(query.missing_indexes),
        optimization_suggestions: safeParse(query.optimization_suggestions),
      }
    }
    catch (error: unknown) {
      if (error instanceof Error && error.message === 'Query not found')
        throw error

      console.error('[dashboard/api] QueryController.getQuery failed:', error)
      throw new Error('Failed to fetch query.')
    }
  }

  /**
   * Get query timeline data for charts
   */
  async getQueryTimeline(
    input: RequestInstance | {
      timeframe?: string
      type?: string
    } = {},
  ) {
    const req = isRequestLike(input) ? input : null
    const opts = req ? {} : (input as { timeframe?: string, type?: string })
    const timeframe = String((req ? readRequestParam(req, 'timeframe') : opts.timeframe) ?? 'day') || 'day'
    const type = String((req ? readRequestParam(req, 'type') : opts.type) ?? 'all') || 'all'

    try {
      let bucketWidth: number
      let windowMs: number

      // Set the bucket width and how far back to look, per timeframe.
      switch (timeframe) {
        case 'week':
          bucketWidth = DAY_PREFIX
          windowMs = 7 * DAY_MS
          break
        case 'month':
          bucketWidth = DAY_PREFIX
          windowMs = 30 * DAY_MS
          break
        case 'day':
        default:
          bucketWidth = HOUR_PREFIX
          windowMs = DAY_MS
          break
      }

      let query = db
        .selectFrom('query_logs')
        .select([
          // Timestamps are stored in one canonical format, so the bucket is a
          // prefix of the stored text: 13 characters for an hour, 10 for a
          // day. `strftime` and `datetime` are SQLite-only, and the value in
          // `sql`...`` was interpolated as a quoted `'${interval}'`, which the
          // tag rendered as a literal `'?'`, so this returned nothing at all,
          // on every dialect.
          // Two fixed fragments rather than one interpolated width: a value
          // inside the tag is bound as a parameter, and a parameter here
          // throws the builder's own count off.
          (bucketWidth === HOUR_PREFIX ? sql`substr(executed_at, 1, 13)` : sql`substr(executed_at, 1, 10)`).as('time_interval'),
          db.fn.count('id').as('count'),
          db.fn.avg('duration').as('avg_duration'),
        ])
        .where('executed_at', '>=', sqlDateTime(new Date(Date.now() - windowMs)))
        .groupBy('time_interval')
        .orderBy('time_interval')

      // Apply type filter if specified
      if (type !== 'all')
        query = query.where('tags', 'like', `%"${type}"%`)

      const results = await query.execute() as Array<{ time_interval: string, count: number | string, avg_duration: number | string | null }>

      return {
        data: results.map(row => ({
          ...row,
          time_interval: bucketWidth === HOUR_PREFIX ? hourLabel(row.time_interval) : row.time_interval,
        })),
        meta: {
          timeframe,
          type,
        },
      }
    }
    catch (error: unknown) {
      console.error('[dashboard/api] QueryController.getQueryTimeline failed:', error)
      throw new Error('Failed to fetch query timeline.')
    }
  }

  /**
   * Get the most frequently run normalized queries
   */
  async getFrequentQueries(): Promise<Array<{
    normalized_query: string
    count: string | number | bigint
    avg_duration: string | number
    max_duration: number | undefined
  }>> {
    try {
      const results = await db
        .selectFrom('query_logs')
        .select([
          'normalized_query',
          db.fn.count('id').as('count'),
          db.fn.avg('duration').as('avg_duration'),
          db.fn.max('duration').as('max_duration'),
        ])
        .groupBy('normalized_query')
        .orderBy('count', 'desc')
        .limit(10)
        .execute()

      /*
       * An aggregate select's rows are named by its aliases rather than by the
       * table, so they arrive unknown-valued. Read out here, once, rather than
       * asserted: `count` really can be a string, a number or a bigint
       * depending on the driver, which is why the return type says so.
       */
      /*
       * Annotated rather than inferred.
       *
       * `results` comes back from an aggregate select, whose rows are named by
       * their aliases rather than by the table, so each row is
       * `Record<string, unknown>` - and the mapped literal collapses to the
       * same thing rather than to the shape this method promises. Naming the
       * element type is what makes the compiler check the mapping against the
       * signature instead of widening past it.
       */
      return results.map((row): {
        normalized_query: string
        count: string | number | bigint
        avg_duration: string | number
        max_duration: number | undefined
      } => ({
        normalized_query: String(row.normalized_query ?? ''),
        count: (typeof row.count === 'number' || typeof row.count === 'bigint' ? row.count : String(row.count ?? '0')),
        avg_duration: (typeof row.avg_duration === 'number' ? row.avg_duration : String(row.avg_duration ?? '0')),
        max_duration: typeof row.max_duration === 'number' ? row.max_duration : undefined,
      }))
    }
    catch (error: unknown) {
      console.error('[dashboard/api] QueryController.getFrequentQueries failed:', error)
      throw new Error('Failed to fetch frequent queries.')
    }
  }

  /**
   * Prune old query logs
   */
  async pruneQueryLogs(): Promise<{ pruned: number, retentionDays: number }>
  async pruneQueryLogs(request: RequestInstance): Promise<{ pruned: number, retentionDays: number } | Response>
  async pruneQueryLogs(request?: RequestInstance): Promise<{ pruned: number, retentionDays: number } | Response> {
    if (request && isRequestLike(request)) {
      const denied = await requireDashboardAdmin(request)
      if (denied)
        return denied
    }

    try {
      const retentionDays = config.database?.queryLogging?.retention || 7

      // The cutoff is computed here rather than in SQL. `datetime("now", ?)`
      // is SQLite syntax, so this statement was a syntax error on PostgreSQL
      // and MySQL and pruned nothing there. It was not right on SQLite either:
      // `datetime()` renders `2026-09-10 11:00:00` while the logger writes
      // `sqlDateTime()`'s `2026-09-10T11:00:00.000`, and comparing those as
      // text keeps rows up to a day past their retention, because 'T' > ' '.
      // A bound cutoff in the stored format compares correctly everywhere.
      const cutoff = sqlDateTime(new Date(Date.now() - retentionDays * 86_400_000))
      const result = await db
        .deleteFrom('query_logs')
        .where('executed_at', '<', cutoff)
        .executeTakeFirst()

      return {
        // Each driver names the affected-row count differently, and the pair
        // read here covered only SQLite.
        pruned: mutationCount(result),
        retentionDays,
      }
    }
    catch (error: unknown) {
      console.error('[dashboard/api] QueryController.pruneQueryLogs failed:', error)
      throw new Error('Failed to prune query logs.')
    }
  }
}
