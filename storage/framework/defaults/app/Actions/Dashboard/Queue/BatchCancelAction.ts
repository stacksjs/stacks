import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { config } from '@stacksjs/config'
import { tableExists } from '@stacksjs/database/runtime'
import { Batch } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

function readBatchId(request: RequestInstance): string {
  const fromGetParam = typeof request.getParam === 'function' ? request.getParam('id') : undefined
  const fromParams = (request as unknown as { params?: Record<string, string> }).params?.id
  return String(fromGetParam ?? fromParams ?? '').trim()
}

export default new Action({
  name: 'BatchCancelAction',
  description: 'Cancels a running job batch so remaining pending jobs do not execute.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = readBatchId(request)
    if (!id)
      return response.json({ success: false, message: 'Batch id is required.' }, { status: 422 })

    try {
      const usesRedis = String(config.queue?.default || '').toLowerCase() === 'redis'
      if (!usesRedis && !(await tableExists('job_batches')))
        return response.json({ success: false, message: `Batch ${id} was not found.` }, { status: 404 })

      const batch = await Batch.find(id)
      if (!batch)
        return response.json({ success: false, message: `Batch ${id} was not found.` }, { status: 404 })

      await batch.cancel()
      return response.json({ success: true, id, cancelled: true })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Job batch could not be cancelled.', 'BatchCancelAction', 500)
    }
  },
})
