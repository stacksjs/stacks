import type { RollupDailyAnalyticsOptions } from '@stacksjs/analytics'
import { rollupDailyAnalytics } from '@stacksjs/analytics'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { jobTablesExist } from '../Support'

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
 * Does nothing without the `analytics_events` table. The framework schedules it
 * daily at 01:00 UTC while `analytics.capturePageviews` is on, or
 * `analytics.retentionDays` is set.
 */
export default new Job({
  name: 'Analytics/RollupDailyAnalyticsJob',
  description: 'Roll up raw analytics events into daily summary rows',
  queue: 'default',
  tries: 2,
  backoff: [60],

  async handle(payload?: RollupDailyAnalyticsJobPayload) {
    const targetDate = payload?.date ?? previousUtcDate()

    if (!payload?.db && !await jobTablesExist('analytics_events')) {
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

    const rollup = await rollupDailyAnalytics({
      date: targetDate,
      persist: payload?.persist ?? true,
      tableName: payload?.tableName,
      batchSize: payload?.batchSize,
      maxCardinality: payload?.maxCardinality,
      maxUniqueVisitors: payload?.maxUniqueVisitors,
      db: payload?.db,
    })
    if (rollup.totalEvents > 0)
      log.info(`[analytics] rolled up ${rollup.totalEvents} event(s) for ${rollup.date}`)
    return rollup
  },
})
