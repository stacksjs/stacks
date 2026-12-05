import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { retryDeadLetterJob } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

function readNumericId(request: RequestInstance): number | null {
  const raw = typeof request.getParam === 'function'
    ? request.getParam('id')
    : (request as unknown as { params?: Record<string, string> }).params?.id
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

export default new Action({
  name: 'QueueDlqRetryAction',
  description: 'Re-enqueues a dead-letter job back onto its active queue.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = readNumericId(request)
    if (id === null)
      return response.json({ success: false, message: 'Dead-letter job id must be a positive integer.' }, { status: 422 })

    try {
      const retried = await retryDeadLetterJob(id)
      if (!retried)
        return response.json({ success: false, message: `Dead-letter job ${id} was not found.` }, { status: 404 })

      return response.json({ success: true, id, retried: true })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Dead-letter job could not be retried.', 'QueueDlqRetryAction', 500)
    }
  },
})
