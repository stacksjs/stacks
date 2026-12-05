/**
 * GDPR data retention & daily rollup helpers for `analytics_events`.
 *
 * - `pruneAnalyticsEvents()` deletes raw event rows older than the configured
 *   retention window (default 90 days).
 * - `rollupDailyAnalytics()` aggregates one UTC day of raw events into a
 *   compact, cookie-free daily summary (optionally persisting it into a rollup
 *   table before raw events are pruned).
 */

import { db, mutationCount, sqlDateTime } from '@stacksjs/database/runtime'

const MS_PER_DAY = 86_400_000
const SAFE_TABLE_NAME = /^[a-z_][a-z0-9_]*$/i

export interface PruneAnalyticsEventsOptions {
  /** Delete rows strictly older than this many days. Default 90. */
  olderThanDays?: number
  /** Injectable clock for deterministic tests. Defaults to `new Date()`. */
  now?: Date
  /** Injectable database client (defaults to `@stacksjs/database/runtime` `db`). */
  db?: typeof db
}

export interface PruneAnalyticsEventsResult {
  deleted: number
  cutoff: string
}

/**
 * Delete `analytics_events` rows older than `olderThanDays` (default 90 days)
 * to satisfy GDPR storage-limitation policies.
 */
export async function pruneAnalyticsEvents(
  options: PruneAnalyticsEventsOptions = {},
): Promise<PruneAnalyticsEventsResult> {
  const olderThanDays = options.olderThanDays ?? 90
  if (typeof olderThanDays !== 'number' || !Number.isFinite(olderThanDays) || olderThanDays < 0)
    throw new RangeError('[analytics] olderThanDays must be a non-negative finite number')

  const now = options.now ?? new Date()
  if (!Number.isFinite(now.getTime()))
    throw new RangeError('[analytics] now must be a valid Date')
  const cutoffDate = new Date(now.getTime() - olderThanDays * MS_PER_DAY)
  const cutoff = sqlDateTime(cutoffDate)
  const targetDb = options.db ?? db

  const result = await targetDb
    .deleteFrom('analytics_events')
    .where('created_at', '<', cutoff)
    .executeTakeFirst()

  const deleted = typeof result === 'number' ? result : mutationCount(result)
  return { deleted, cutoff }
}

export interface RollupDailyAnalyticsOptions {
  /** Target UTC day (`YYYY-MM-DD` or `Date`). Defaults to today (UTC). */
  date?: Date | string
  /** Persist the computed rollup into `tableName` (`analytics_daily_rollups`). Default false. */
  persist?: boolean
  /** Destination table name when `persist: true`. Default `'analytics_daily_rollups'`. */
  tableName?: string
  /** Cursor pagination batch size when scanning `analytics_events`. Default 5,000. */
  batchSize?: number
  /** Injectable database client (defaults to `@stacksjs/database/runtime` `db`). */
  db?: typeof db
}

export interface DailyAnalyticsRollup {
  date: string
  totalEvents: number
  pageviews: number
  customEvents: number
  uniqueVisitors: number
  topPages: Array<{ path: string, count: number }>
  topReferrers: Array<{ referrer: string, count: number }>
  devices: Record<string, number>
  browsers: Record<string, number>
  eventsByName: Record<string, number>
  utmSources: Record<string, number>
  utmCampaigns: Record<string, number>
}

function normalizeUtcDay(date?: Date | string): string {
  if (!date)
    return new Date().toISOString().slice(0, 10)
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    const trimmed = date.trim()
    const check = new Date(`${trimmed}T00:00:00.000Z`)
    if (!Number.isFinite(check.getTime()) || check.toISOString().slice(0, 10) !== trimmed)
      throw new RangeError('[analytics] date must be a valid Date or YYYY-MM-DD string')
    return trimmed
  }
  const parsed = date instanceof Date ? date : new Date(date)
  if (!Number.isFinite(parsed.getTime()))
    throw new RangeError('[analytics] date must be a valid Date or YYYY-MM-DD string')
  return parsed.toISOString().slice(0, 10)
}

function parseProperties(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw))
    return raw as Record<string, unknown>
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        return parsed as Record<string, unknown>
    }
    catch {
      return {}
    }
  }
  return {}
}

function increment(map: Record<string, number>, key: string | null | undefined): void {
  if (!key)
    return
  const current = Object.hasOwn(map, key) ? map[key]! : 0
  Object.defineProperty(map, key, {
    value: current + 1,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

const DEFAULT_ROLLUP_BATCH_SIZE = 5_000

/**
 * Compute a daily analytics rollup from `analytics_events` for a single UTC
 * calendar day using cursor-paginated batches, and optionally persist the
 * aggregate summary row atomically inside a transaction.
 */
export async function rollupDailyAnalytics(
  options: RollupDailyAnalyticsOptions = {},
): Promise<DailyAnalyticsRollup> {
  const day = normalizeUtcDay(options.date)
  const dayStart = `${day} 00:00:00`
  const nextDayDate = new Date(`${day}T00:00:00.000Z`)
  nextDayDate.setUTCDate(nextDayDate.getUTCDate() + 1)
  const nextDayStart = `${nextDayDate.toISOString().slice(0, 10)} 00:00:00`
  const targetDb = options.db ?? db

  const tableName = options.tableName ?? 'analytics_daily_rollups'
  if (options.persist && !SAFE_TABLE_NAME.test(tableName))
    throw new RangeError(`[analytics] Invalid rollup table name '${tableName}'`)

  const rawBatchSize = options.batchSize ?? DEFAULT_ROLLUP_BATCH_SIZE
  if (typeof rawBatchSize !== 'number' || !Number.isFinite(rawBatchSize) || rawBatchSize < 1)
    throw new RangeError('[analytics] batchSize must be a finite number >= 1')
  const batchSize = Math.floor(rawBatchSize)

  let totalEvents = 0
  let pageviews = 0
  let customEvents = 0
  const visitors = new Set<string>()
  const pageCounts: Record<string, number> = {}
  const referrerCounts: Record<string, number> = {}
  const devices: Record<string, number> = {}
  const browsers: Record<string, number> = {}
  const eventsByName: Record<string, number> = {}
  const utmSources: Record<string, number> = {}
  const utmCampaigns: Record<string, number> = {}

  let lastId = 0
  while (true) {
    const baseQuery = targetDb
      .selectFrom('analytics_events')
      .select(['id', 'name', 'category', 'path', 'properties', 'created_at'])
      .where('created_at', '>=', dayStart)
      .where('created_at', '<', nextDayStart) as unknown as {
      where?: (col: string, op: string, val: unknown) => {
        orderBy?: (col: string, dir: string) => {
          limit?: (n: number) => { execute: () => Promise<unknown[]> }
        }
      }
      execute: () => Promise<unknown[]>
    }

    let paginated = false
    let batch: Array<{
      id?: number | string | null
      name: string
      category?: string | null
      path?: string | null
      properties?: string | Record<string, unknown> | null
      created_at?: string | null
    }>

    if (typeof baseQuery.where === 'function') {
      const afterWhere = baseQuery.where('id', '>', lastId)
      if (typeof afterWhere?.orderBy === 'function') {
        const afterOrder = afterWhere.orderBy('id', 'asc')
        if (typeof afterOrder?.limit === 'function') {
          paginated = true
          batch = await afterOrder.limit(batchSize).execute() as typeof batch
        }
        else {
          batch = await baseQuery.execute() as typeof batch
        }
      }
      else {
        batch = await baseQuery.execute() as typeof batch
      }
    }
    else {
      batch = await baseQuery.execute() as typeof batch
    }

    if (batch.length === 0)
      break

    totalEvents += batch.length

    for (const row of batch) {
      const props = parseProperties(row.properties)
      increment(eventsByName, row.name)

      if (row.name === 'pageview') {
        pageviews++
        if (row.path)
          increment(pageCounts, row.path)
      }
      else {
        customEvents++
      }

      if (typeof props.visitorHash === 'string' && props.visitorHash.trim())
        visitors.add(props.visitorHash.trim())
      if (typeof props.referrer === 'string' && props.referrer.trim())
        increment(referrerCounts, props.referrer.trim())
      if (typeof props.device === 'string' && props.device.trim())
        increment(devices, props.device.trim())
      if (typeof props.browser === 'string' && props.browser.trim())
        increment(browsers, props.browser.trim())
      if (typeof props.utm_source === 'string' && props.utm_source.trim())
        increment(utmSources, props.utm_source.trim())
      if (typeof props.utm_campaign === 'string' && props.utm_campaign.trim())
        increment(utmCampaigns, props.utm_campaign.trim())
    }

    if (!paginated || batch.length < batchSize)
      break

    const tailId = Number(batch[batch.length - 1]!.id)
    if (!Number.isFinite(tailId) || tailId <= lastId)
      break
    lastId = tailId
  }

  const topPages = Object.entries(pageCounts)
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))

  const topReferrers = Object.entries(referrerCounts)
    .map(([referrer, count]) => ({ referrer, count }))
    .sort((a, b) => b.count - a.count || a.referrer.localeCompare(b.referrer))

  const rollup: DailyAnalyticsRollup = {
    date: day,
    totalEvents,
    pageviews,
    customEvents,
    uniqueVisitors: visitors.size,
    topPages,
    topReferrers,
    devices,
    browsers,
    eventsByName,
    utmSources,
    utmCampaigns,
  }

  if (options.persist) {
    await targetDb.unsafe(`
      CREATE TABLE IF NOT EXISTS ${tableName} (
        date VARCHAR(10) PRIMARY KEY,
        total_events INTEGER NOT NULL DEFAULT 0,
        pageviews INTEGER NOT NULL DEFAULT 0,
        custom_events INTEGER NOT NULL DEFAULT 0,
        unique_visitors INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        created_at TIMESTAMP,
        updated_at TIMESTAMP
      )
    `).execute()

    const now = sqlDateTime()
    interface RollupExecutor {
      deleteFrom: (table: never) => { where: (col: never, op: '=', val: string) => { execute: () => Promise<unknown> } }
      insertInto: (table: never) => { values: (data: never) => { execute: () => Promise<unknown> } }
    }
    const persistRow = async (executor: RollupExecutor): Promise<void> => {
      await executor.deleteFrom(tableName as never).where('date' as never, '=', day).execute()
      await executor
        .insertInto(tableName as never)
        .values({
          date: day,
          total_events: rollup.totalEvents,
          pageviews: rollup.pageviews,
          custom_events: rollup.customEvents,
          unique_visitors: rollup.uniqueVisitors,
          summary: JSON.stringify(rollup),
          created_at: now,
          updated_at: now,
        } as never)
        .execute()
    }

    if (typeof targetDb.transaction === 'function')
      await targetDb.transaction(async tx => persistRow(tx as unknown as RollupExecutor))
    else
      await persistRow(targetDb as unknown as RollupExecutor)
  }

  return rollup
}
