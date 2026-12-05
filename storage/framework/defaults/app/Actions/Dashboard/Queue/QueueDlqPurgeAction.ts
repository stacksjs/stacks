import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { purgeDeadLetterJobs } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

export default new Action({
  name: 'QueueDlqPurgeAction',
  description: 'Purges dead-letter queue entries older than the specified retention window (days).',
  method: 'DELETE',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const rawDays = dashboardRequestValue(request, 'olderThanDays') || dashboardRequestValue(request, 'older_than_days')
    let olderThanDays = 30
    if (rawDays.trim()) {
      const parsed = Number(rawDays)
      if (!Number.isFinite(parsed) || parsed < 0)
        return response.json({ success: false, message: 'olderThanDays must be a non-negative number.' }, { status: 422 })
      olderThanDays = parsed
    }

    try {
      const purged = await purgeDeadLetterJobs(olderThanDays)
      return response.json({ success: true, purged, older_than_days: olderThanDays })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Dead-letter queue could not be purged.', 'QueueDlqPurgeAction', 500)
    }
  },
})
