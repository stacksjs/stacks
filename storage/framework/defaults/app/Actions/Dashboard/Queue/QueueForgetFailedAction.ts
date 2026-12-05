import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { forgetFailedJob } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

function readRouteId(request: RequestInstance): string {
  const fromGetParam = typeof request.getParam === 'function' ? request.getParam('id') : undefined
  const fromParams = (request as unknown as { params?: Record<string, string> }).params?.id
  return String(fromGetParam ?? fromParams ?? '').trim()
}

export default new Action({
  name: 'QueueForgetFailedAction',
  description: 'Permanently removes a single failed job record by id or uuid.',
  method: 'DELETE',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = readRouteId(request)
    if (!id)
      return response.json({ success: false, message: 'Failed job id is required.' }, { status: 422 })

    try {
      const removed = await forgetFailedJob(id)
      if (!removed)
        return response.json({ success: false, message: `Failed job ${id} was not found.` }, { status: 404 })

      return response.json({ success: true, id, deleted: true })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Failed job could not be removed.', 'QueueForgetFailedAction', 500)
    }
  },
})
