import type { RollupDailyAnalyticsOptions } from '@stacksjs/analytics'
import { rollupDailyAnalytics } from '@stacksjs/analytics'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'

function isMissingTableError(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = String(e?.message ?? err ?? '').toLowerCase()
  return e?.code === '42P01'
    || e?.code === 'ER_NO_SUCH_TABLE'
    || msg.includes('no such table')
    || msg.includes("doesn't exist")
    || /relation "[^"]*" does not exist/i.test(msg)
}

function previousUtcDate(): string {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

export type RollupDailyAnalyticsJobPayload = RollupDailyAnalyticsOptions

/**
 * Aggregate a UTC day of raw `analytics_events` into `analytics_daily_rollups`
 * (defaults to yesterday UTC with `persist: true`).
 *
 * Cleanly no-ops when `analytics_events` has not been migrated yet.
 */
export default new Job({
  name: 'Analytics/RollupDailyAnalyticsJob',
  description: 'Roll up raw analytics events into daily summary rows',
  queue: 'default',
  tries: 2,
  backoff: [60],

  async handle(payload?: RollupDailyAnalyticsJobPayload) {
    const targetDate = payload?.date ?? previousUtcDate()
    try {
      const rollup = await rollupDailyAnalytics({
        date: targetDate,
        persist: payload?.persist ?? true,
        tableName: payload?.tableName,
        db: payload?.db,
      })
      if (rollup.totalEvents > 0)
        log.info(`[analytics] rolled up ${rollup.totalEvents} event(s) for ${rollup.date}`)
      return rollup
    }
    catch (err) {
      if (isMissingTableError(err)) {
        log.debug('[analytics] RollupDailyAnalyticsJob skipped: analytics_events table not migrated yet')
        return {
          date: typeof targetDate === 'string' ? targetDate : targetDate.toISOString().slice(0, 10),
          totalEvents: 0,
          pageviews: 0,
          customEvents: 0,
          uniqueVisitors: 0,
          skipped: true,
        }
      }
      throw err
    }
  },
})
