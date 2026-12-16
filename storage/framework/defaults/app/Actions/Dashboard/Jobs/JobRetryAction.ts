import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { retryFailedJob } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { parseJobReference } from './job-records'

export default new Action({
  name: 'JobRetryAction',
  description: 'Retries a single failed job by its failed_jobs id.',
  method: 'POST',
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const reference = request.getParam('id')
    const parsed = parseJobReference(reference)
    const id = Number(parsed.id)
    if (parsed.source === 'job') {
      return response.json({ message: 'Only failed jobs can be retried.' }, 409)
    }
    if (!Number.isSafeInteger(id) || id <= 0) {
      return response.json({ message: 'Job id must identify a failed job.' }, 422)
    }

    try {
      await retryFailedJob(id)
      return { success: true, message: `Job ${id} re-queued` }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : ''
      if (message.toLowerCase().includes('not found'))
        return response.json({ message: 'Failed job not found.' }, 404)
      return dashboardOperationalError(error, 'Failed job could not be retried.', 'JobRetryAction', 500)
    }
  },
})
