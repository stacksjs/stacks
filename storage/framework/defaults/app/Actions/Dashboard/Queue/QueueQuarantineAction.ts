import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { listQuarantined, quarantineJob, unquarantineJob } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

function readJobNameParam(request: RequestInstance): string {
  const fromGetParam = typeof request.getParam === 'function' ? request.getParam('jobName') : undefined
  const fromParams = (request as unknown as { params?: Record<string, string> }).params?.jobName
  return String(fromGetParam ?? fromParams ?? dashboardRequestValue(request, 'jobName') ?? dashboardRequestValue(request, 'job_name')).trim()
}

export default new Action({
  name: 'QueueQuarantineAction',
  description: 'Lists, quarantines, or unquarantines poison queue job classes.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const method = String((request as unknown as { method?: string }).method ?? 'POST').toUpperCase()

    try {
      if (method === 'GET') {
        const entries = await listQuarantined()
        return response.json({ data: entries, total: entries.length })
      }

      const jobName = readJobNameParam(request)
      if (!jobName)
        return response.json({ success: false, message: 'jobName is required.' }, { status: 422 })

      if (method === 'DELETE') {
        await unquarantineJob(jobName)
        return response.json({ success: true, job_name: jobName, quarantined: false })
      }

      const payload = typeof request.get === 'function' ? request.get('payload') : undefined
      await quarantineJob(jobName, payload === undefined || payload === '' ? undefined : payload)
      return response.json({ success: true, job_name: jobName, quarantined: true })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Queue quarantine operation failed.', 'QueueQuarantineAction', 500)
    }
  },
})
