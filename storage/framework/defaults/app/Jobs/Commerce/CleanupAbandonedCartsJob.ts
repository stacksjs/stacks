import { cleanupAbandonedCarts } from '@stacksjs/commerce'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { jobConfig, jobTablesExist } from '../Support'

export interface CleanupAbandonedCartsJobPayload {
  /** Overrides `commerce.cartRetentionDays`. */
  olderThanDays?: number | false
  /** Carts deleted per transaction. Default 1000. */
  batchSize?: number
  /** Transactions per run; the next run carries on. Default 100. */
  maxBatches?: number
}

/** Long enough that a returning shopper, or a recovery email, still finds the cart. */
const DEFAULT_RETENTION_DAYS = 90

async function configuredRetention(): Promise<number | false> {
  const commerce = await jobConfig<{ cartRetentionDays?: number | false }>('commerce', 'how long to keep carts')
  return commerce?.cartRetentionDays ?? DEFAULT_RETENTION_DAYS
}

/**
 * Delete carts nobody has touched for `commerce.cartRetentionDays` days, with
 * their lines. `false` keeps every cart. Anything but a number of days from 1
 * up is an error, never a guess, since what this deletes is gone.
 *
 * Does nothing without the commerce tables. The framework schedules it nightly
 * at 04:15 while commerce is enabled.
 */
export default new Job({
  name: 'Commerce/CleanupAbandonedCartsJob',
  description: 'Delete carts older than the configured retention',
  queue: 'default',
  tries: 2,
  backoff: [60],

  async handle(payload?: CleanupAbandonedCartsJobPayload) {
    const olderThanDays = payload?.olderThanDays ?? await configuredRetention()

    if (olderThanDays === false) {
      log.debug('[commerce] CleanupAbandonedCartsJob skipped: commerce.cartRetentionDays is false')
      return { deleted: 0, skipped: true }
    }

    if (typeof olderThanDays !== 'number' || !Number.isFinite(olderThanDays) || olderThanDays < 1)
      throw new RangeError(`commerce.cartRetentionDays must be false or a number of days from 1 up; got ${JSON.stringify(olderThanDays)}`)

    if (!await jobTablesExist('carts', 'cart_items')) {
      log.debug('[commerce] CleanupAbandonedCartsJob skipped: cart tables not migrated yet')
      return { deleted: 0, skipped: true }
    }

    const limit = payload?.batchSize ?? 1000
    const maxBatches = payload?.maxBatches ?? 100
    let deleted = 0

    for (let batch = 0; batch < maxBatches; batch++) {
      const result = await cleanupAbandonedCarts({ olderThanDays, limit })
      deleted += result.deleted
      if (result.deleted < limit)
        break
    }

    if (deleted > 0)
      log.info(`[commerce] deleted ${deleted} cart(s) untouched for ${olderThanDays} days`)
    return { deleted }
  },
})
