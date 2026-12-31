import type { AbandonedCartDispatchResult, RecoverableCartDispatchPayload } from '@stacksjs/commerce'
import process from 'node:process'
import { CartRecoveryNotMigratedError, dispatchAbandonedCartRecovery } from '@stacksjs/commerce'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { deliverJobEvent, jobDate, jobTablesExist } from '../Support'

export interface DispatchAbandonedCartRecoveryJobPayload {
  olderThanMinutes?: number
  maxAgeHours?: number
  limit?: number
  requireItems?: boolean
  ttlHours?: number
  secret?: string
  now?: Date | number
  onRecoverable?: (payload: RecoverableCartDispatchPayload) => Promise<void> | void
}

async function defaultOnRecoverable(recoverable: RecoverableCartDispatchPayload): Promise<void> {
  await deliverJobEvent('commerce:cart.abandoned', recoverable)
}

/**
 * Emit `commerce:cart.abandoned`, with a signed recovery token, for every cart
 * idle for an hour and not yet for 72.
 *
 * Each cart is announced once, whichever server gets to it first, and again
 * only after the shopper has changed it and left it idle once more. When a
 * listener fails, the next run announces that cart again, to every listener.
 *
 * Does nothing without the `carts` table or a signing secret
 * (`CART_RECOVERY_SECRET` / `APP_KEY`), and warns instead of announcing while
 * the table lacks the column that remembers it. The framework schedules it
 * hourly once the app sets `commerce.cartRecovery`.
 */
export default new Job({
  name: 'Commerce/DispatchAbandonedCartRecoveryJob',
  description: 'Discover abandoned carts and dispatch signed recovery tokens',
  queue: 'default',
  tries: 2,
  backoff: [60],

  async handle(payload?: DispatchAbandonedCartRecoveryJobPayload) {
    const secret = payload?.secret ?? process.env.CART_RECOVERY_SECRET ?? process.env.APP_KEY ?? ''

    if (!secret) {
      log.debug('[commerce] DispatchAbandonedCartRecoveryJob skipped: no CART_RECOVERY_SECRET or APP_KEY configured')
      return { scanned: 0, dispatched: 0, failed: 0, results: [], skipped: true }
    }

    if (!await jobTablesExist('carts')) {
      log.debug('[commerce] DispatchAbandonedCartRecoveryJob skipped: carts table not migrated yet')
      return { scanned: 0, dispatched: 0, failed: 0, results: [], skipped: true }
    }

    let result: AbandonedCartDispatchResult

    try {
      result = await dispatchAbandonedCartRecovery({
        olderThanMinutes: payload?.olderThanMinutes,
        maxAgeHours: payload?.maxAgeHours,
        limit: payload?.limit,
        requireItems: payload?.requireItems,
        ttlHours: payload?.ttlHours,
        secret,
        now: jobDate(payload?.now),
        onRecoverable: payload?.onRecoverable ?? defaultOnRecoverable,
      })
    }
    catch (error) {
      if (!(error instanceof CartRecoveryNotMigratedError))
        throw error

      log.warn(`[commerce] abandoned carts are not announced: ${error.message}`)
      return { scanned: 0, dispatched: 0, failed: 0, results: [], skipped: true }
    }

    if (result.dispatched > 0)
      log.info(`[commerce] dispatched ${result.dispatched} abandoned cart recovery token(s) (scanned=${result.scanned}, failed=${result.failed})`)
    // Nothing else reports these: a missing listener would otherwise be silence.
    const failure = result.results.find(cart => !cart.ok)
    if (failure && !failure.ok)
      log.warn(`[commerce] could not announce ${result.failed} abandoned cart(s): ${failure.error}`)
    return result
  },
})
