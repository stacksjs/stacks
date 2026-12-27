import { upsells } from '@stacksjs/commerce'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { jobDate, jobTablesExist } from '../Support'

export interface ReleaseStaleUpsellsJobPayload {
  /** How long an acceptance may wait for its payment. Default 60. */
  olderThanMinutes?: number
  now?: Date | number
}

/**
 * Give up on post-purchase offers whose payment never finished and put their
 * stock back. Money that arrives later is recorded on the order and reported
 * with `order:payment_needs_refund`.
 *
 * Does nothing without the commerce tables. The framework schedules it every
 * ten minutes while commerce is enabled.
 */
export default new Job({
  name: 'Commerce/ReleaseStaleUpsellsJob',
  description: 'Release stock held by post-purchase offers that were never paid',
  queue: 'default',
  tries: 2,
  backoff: [30],

  async handle(payload?: ReleaseStaleUpsellsJobPayload) {
    if (!await jobTablesExist('post_purchase_offer_responses')) {
      log.debug('[commerce] ReleaseStaleUpsellsJob skipped: post_purchase_offer_responses table not migrated yet')
      return { released: 0, skipped: true }
    }

    const released = await upsells.releaseStalePending({
      olderThanMinutes: payload?.olderThanMinutes,
      now: jobDate(payload?.now),
    })
    if (released > 0)
      log.info(`[commerce] released ${released} post-purchase offer(s) that were never paid`)
    return { released }
  },
})
