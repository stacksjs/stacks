import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { pruneFailedJobs } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

export default new Action({
  name: 'QueueFlushFailedAction',
  description: 'Flushes failed jobs (all failed jobs by default, or older than `hours`).',
  method: 'DELETE',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const rawHours = dashboardRequestValue(request, 'hours').trim()
    let hours = 0
    if (rawHours) {
      const parsed = Number(rawHours)
      if (!Number.isFinite(parsed) || parsed < 0)
        return response.json({ success: false, message: 'hours must be a non-negative number.' }, { status: 422 })
      hours = parsed
    }

    try {
      const deleted = await pruneFailedJobs(hours)
      return response.json({ success: true, deleted, hours })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Failed jobs could not be flushed.', 'QueueFlushFailedAction', 500)
    }
  },
})
