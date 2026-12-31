import type { PruneAnalyticsEventsOptions } from '@stacksjs/analytics'
import { pruneAnalyticsEvents } from '@stacksjs/analytics'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { jobConfig, jobDate, jobTablesExist } from '../Support'

export type PruneAnalyticsEventsJobPayload = PruneAnalyticsEventsOptions

/** For an app that runs the job itself without setting `analytics.retentionDays`. */
const DEFAULT_RETENTION_DAYS = 90

async function configuredRetention(): Promise<number | false> {
  const analytics = await jobConfig<{ retentionDays?: number | false }>('analytics', 'how long to keep analytics events')
  const days = analytics?.retentionDays ?? DEFAULT_RETENTION_DAYS
  if (days !== false && (typeof days !== 'number' || !Number.isFinite(days) || days < 1))
    throw new RangeError(`analytics.retentionDays must be false or a number of days from 1 up; got ${JSON.stringify(days)}`)

  return days
}

/**
 * Delete raw `analytics_events` older than `analytics.retentionDays` days.
 * `false` keeps every event.
 *
 * Does nothing without the `analytics_events` table. The framework schedules it
 * daily at 02:30 UTC once the app sets `analytics.retentionDays`.
 */
export default new Job({
  name: 'Analytics/PruneAnalyticsEventsJob',
  description: 'Prune raw analytics events older than the retention window',
  queue: 'default',
  tries: 2,
  backoff: [60],

  async handle(payload?: PruneAnalyticsEventsJobPayload) {
    const olderThanDays = payload?.olderThanDays ?? await configuredRetention()

    if (olderThanDays === false) {
      log.debug('[analytics] PruneAnalyticsEventsJob skipped: analytics.retentionDays is false')
      return { deleted: 0, cutoff: '', skipped: true }
    }

    if (!payload?.db && !await jobTablesExist('analytics_events')) {
      log.debug('[analytics] PruneAnalyticsEventsJob skipped: analytics_events table not migrated yet')
      return { deleted: 0, cutoff: '', skipped: true }
    }

    const result = await pruneAnalyticsEvents({
      olderThanDays,
      now: jobDate(payload?.now),
      db: payload?.db,
    })
    if (result.deleted > 0)
      log.info(`[analytics] pruned ${result.deleted} analytics event(s) older than ${result.cutoff}`)
    return result
  },
})
