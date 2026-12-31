import type { InventoryHoldStore } from '@stacksjs/commerce'
import { getInventoryHoldStore, releaseExpiredHolds } from '@stacksjs/commerce'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { jobDate, jobTablesExist, missingJobTable } from '../Support'

export interface ReleaseExpiredHoldsJobPayload {
  now?: number | Date
  store?: InventoryHoldStore
}

/**
 * Sweep expired checkout inventory holds and mark them `'expired'` so reserved
 * units immediately return to `availableStock()`.
 *
 * Does nothing without the table the holds are kept in. The framework schedules
 * it every five minutes while commerce is enabled.
 */
export default new Job({
  name: 'Commerce/ReleaseExpiredHoldsJob',
  description: 'Release expired checkout inventory stock holds',
  queue: 'default',
  tries: 2,
  backoff: [30],

  async handle(payload?: ReleaseExpiredHoldsJobPayload) {
    const store = payload?.store ?? getInventoryHoldStore()
    // Asked first, because the store creates its table when it is missing.
    if (store.table && !await jobTablesExist(store.table)) {
      log.debug(`[commerce] ReleaseExpiredHoldsJob skipped: ${store.table} table not migrated yet`)
      return { released: 0, holdIds: [], skipped: true }
    }

    try {
      const result = await releaseExpiredHolds(jobDate(payload?.now), { store })
      if (result.released > 0)
        log.info(`[commerce] released ${result.released} expired inventory hold(s)`)
      return result
    }
    catch (err) {
      if (missingJobTable(err, 'inventory_holds')) {
        log.debug('[commerce] ReleaseExpiredHoldsJob skipped: inventory_holds table not migrated yet')
        return { released: 0, holdIds: [], skipped: true }
      }

      throw err
    }
  },
})
