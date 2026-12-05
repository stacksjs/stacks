import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { resumeQueue } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

export default new Action({
  name: 'QueueResumeAction',
  description: 'Resumes job processing for a paused queue.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const queue = dashboardRequestValue(request, 'queue').trim() || 'default'

    try {
      await resumeQueue(queue)
      return response.json({
        success: true,
        queue,
        paused: false,
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Queue could not be resumed.', 'QueueResumeAction', 500)
    }
  },
})
