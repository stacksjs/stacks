import type { PruneAnalyticsEventsOptions } from '@stacksjs/analytics'
import { pruneAnalyticsEvents } from '@stacksjs/analytics'
import { config } from '@stacksjs/config'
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

export type PruneAnalyticsEventsJobPayload = PruneAnalyticsEventsOptions

/**
 * Prune raw `analytics_events` rows older than the configured retention window
 * (defaults to `config.analytics.retentionDays` or 90 days) for GDPR compliance.
 *
 * Cleanly no-ops when `analytics_events` has not been migrated yet.
 */
export default new Job({
  name: 'Analytics/PruneAnalyticsEventsJob',
  description: 'Prune raw analytics events older than the retention window',
  queue: 'default',
  tries: 2,
  backoff: [60],

  async handle(payload?: PruneAnalyticsEventsJobPayload) {
    const configuredDays = (config as { analytics?: { retentionDays?: number } } | undefined)?.analytics?.retentionDays
    const olderThanDays = payload?.olderThanDays ?? (typeof configuredDays === 'number' ? configuredDays : 90)

    try {
      const result = await pruneAnalyticsEvents({
        olderThanDays,
        now: payload?.now,
        db: payload?.db,
      })
      if (result.deleted > 0)
        log.info(`[analytics] pruned ${result.deleted} analytics event(s) older than ${result.cutoff}`)
      return result
    }
    catch (err) {
      if (isMissingTableError(err)) {
        log.debug('[analytics] PruneAnalyticsEventsJob skipped: analytics_events table not migrated yet')
        return { deleted: 0, cutoff: '', skipped: true }
      }
      throw err
    }
  },
})
