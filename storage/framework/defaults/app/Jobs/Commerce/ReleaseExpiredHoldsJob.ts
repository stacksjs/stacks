import type { InventoryHoldStore } from '@stacksjs/commerce'
import { releaseExpiredHolds } from '@stacksjs/commerce'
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

export interface ReleaseExpiredHoldsJobPayload {
  now?: number | Date
  store?: InventoryHoldStore
}

/**
 * Sweep expired checkout inventory holds and mark them `'expired'` so reserved
 * units immediately return to `availableStock()`.
 *
 * Cleanly no-ops when the `inventory_holds` table has not been migrated yet.
 */
export default new Job({
  name: 'Commerce/ReleaseExpiredHoldsJob',
  description: 'Release expired checkout inventory stock holds',
  queue: 'default',
  tries: 2,
  backoff: [30],

  async handle(payload?: ReleaseExpiredHoldsJobPayload) {
    try {
      const result = await releaseExpiredHolds(
        payload?.now,
        payload?.store ? { store: payload.store } : {},
      )
      if (result.released > 0)
        log.info(`[commerce] released ${result.released} expired inventory hold(s)`)
      return result
    }
    catch (err) {
      if (isMissingTableError(err)) {
        log.debug('[commerce] ReleaseExpiredHoldsJob skipped: inventory_holds table not migrated yet')
        return { released: 0, holdIds: [], skipped: true }
      }
      throw err
    }
  },
})
