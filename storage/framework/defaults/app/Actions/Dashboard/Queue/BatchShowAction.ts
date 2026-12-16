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
  name: 'BatchShowAction',
  description: 'Returns status, progress, and failure details for a single job batch.',
  method: 'GET',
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
      const record = batch ? await batch.fresh() : null
      if (!batch || !record)
        return response.json({ success: false, message: `Batch ${id} was not found.` }, { status: 404 })

      const completed = Math.max(0, record.total_jobs - record.pending_jobs)
      const progress = record.total_jobs > 0 ? Math.round((completed / record.total_jobs) * 100) : 0
      const failedJobIds = await batch.failedJobIds()

      return response.json({
        id: record.id,
        name: record.name,
        total_jobs: record.total_jobs,
        pending_jobs: record.pending_jobs,
        failed_jobs: record.failed_jobs,
        completed_jobs: completed,
        progress,
        failed_job_ids: failedJobIds,
        cancelled: record.cancelled_at !== null,
        finished: record.finished_at !== null,
        cancelled_at: record.cancelled_at,
        finished_at: record.finished_at,
        created_at: record.created_at,
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Job batch could not be loaded.', 'BatchShowAction')
    }
  },
})
