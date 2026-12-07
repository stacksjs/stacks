import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { unquarantineJob } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

export default new Action({
  name: 'QueueQuarantineDestroyAction',
  description: 'Removes a job class from queue quarantine.',
  method: 'DELETE',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const jobName = String(
      (typeof request.getParam === 'function' ? request.getParam('jobName') : undefined)
      ?? dashboardRequestValue(request, 'jobName')
      ?? dashboardRequestValue(request, 'job_name')
      ?? '',
    ).trim()
    if (!jobName)
      return response.json({ success: false, message: 'jobName is required.' }, { status: 422 })

    try {
      const removed = await unquarantineJob(jobName)
      return response.json({ success: true, removed, jobName })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Queue quarantine could not be updated.', 'QueueQuarantineDestroyAction')
    }
  },
})
