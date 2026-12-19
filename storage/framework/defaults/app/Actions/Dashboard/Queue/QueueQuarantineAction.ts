import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { listQuarantined, quarantineJob, unquarantineJob } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { quarantineJobName } from './quarantine-name'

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

      const jobName = quarantineJobName(request)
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
