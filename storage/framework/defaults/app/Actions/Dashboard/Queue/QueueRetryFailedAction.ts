import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { retryFailedJob } from '@stacksjs/queue'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

// Count acknowledgements, since concurrent inserts and removals change the table size.
export async function retryFailedRecords(
  rows: readonly { id: unknown }[],
  retry: (id: number) => Promise<void>,
): Promise<number> {
  let count = 0
  for (const row of rows) {
    const id = Number(row.id)
    if (!Number.isSafeInteger(id) || id <= 0)
      throw new TypeError('Invalid failed job id.')
    try {
      await retry(id)
      count++
    }
    catch (error) {
      // Another operator can claim or forget this row between listing and locking.
      if (!(error instanceof Error && error.message === `Failed job ${id} not found`))
        throw error
    }
  }
  return count
}

export default new Action({
  name: 'QueueRetryFailedAction',
  description: 'Re-queues every failed job recorded in the failed_jobs table.',
  method: 'POST',
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const rows = await db.selectFrom('failed_jobs').select(['id']).execute()
      const requeued = await retryFailedRecords(rows, retryFailedJob)

      return { success: true, message: `Re-queued ${requeued} failed job${requeued === 1 ? '' : 's'}`, count: requeued }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Failed jobs could not be retried.', 'QueueRetryFailedAction', 500)
    }
  },
})
