import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { FailedJob } from '@stacksjs/orm'
import { executeFailedJobs } from '@stacksjs/queue'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

export default new Action({
  name: 'QueueRetryFailedAction',
  description: 'Re-queues every failed job recorded in the failed_jobs table.',
  method: 'POST',
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const before = await FailedJob.count()
      await executeFailedJobs()
      const after = await FailedJob.count()
      const requeued = Math.max(0, before - after)

      return { success: true, message: `Re-queued ${requeued} failed job${requeued === 1 ? '' : 's'}`, count: requeued }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Failed jobs could not be retried.', 'QueueRetryFailedAction', 500)
    }
  },
})
