import type { RecoverableCartDispatchPayload } from '@stacksjs/commerce'
import process from 'node:process'
import { dispatchAbandonedCartRecovery } from '@stacksjs/commerce'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { deliverJobEvent, jobDate, missingJobTable } from '../Support'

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
 * Scan for idle, non-converted shopping carts and emit signed recovery tokens.
 *
 * Cleanly no-ops when the `carts` table is not migrated yet or when no signing
 * secret (`CART_RECOVERY_SECRET` / `APP_KEY`) is configured.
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

    try {
      const result = await dispatchAbandonedCartRecovery({
        olderThanMinutes: payload?.olderThanMinutes,
        maxAgeHours: payload?.maxAgeHours,
        limit: payload?.limit,
        requireItems: payload?.requireItems,
        ttlHours: payload?.ttlHours,
        secret,
        now: jobDate(payload?.now),
        onRecoverable: payload?.onRecoverable ?? defaultOnRecoverable,
      })

      if (result.dispatched > 0)
        log.info(`[commerce] dispatched ${result.dispatched} abandoned cart recovery token(s) (scanned=${result.scanned}, failed=${result.failed})`)
      return result
    }
    catch (err) {
      if (missingJobTable(err, 'carts')) {
        log.debug('[commerce] DispatchAbandonedCartRecoveryJob skipped: carts table not migrated yet')
        return { scanned: 0, dispatched: 0, failed: 0, results: [], skipped: true }
      }
      throw err
    }
  },
})
