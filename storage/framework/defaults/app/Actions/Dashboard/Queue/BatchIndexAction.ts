import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { Batch } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from '../../Commerce/commerce-action'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

function batchStatus(record: { cancelled_at: string | null, finished_at: string | null, failed_jobs: number, pending_jobs: number, total_jobs: number }): string {
  if (record.cancelled_at)
    return 'cancelled'
  if (record.finished_at)
    return record.failed_jobs > 0 ? 'failed' : 'completed'
  if (record.pending_jobs < record.total_jobs)
    return 'processing'
  return 'pending'
}

export default new Action({
  name: 'BatchIndexAction',
  description: 'Lists dispatched job batches with bounded pagination.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const { page, perPage, offset } = resolveIndexPagination(request, 25)

    try {
      const batches = await Batch.all()
      const total = batches.length
      const pageSlice = batches.slice(offset, offset + perPage)
      const records = await Promise.all(pageSlice.map(async (batch) => {
        const record = await batch.fresh()
        if (!record)
          return null
        const completed = Math.max(0, record.total_jobs - record.pending_jobs)
        const progress = record.total_jobs > 0 ? Math.round((completed / record.total_jobs) * 100) : 0
        return {
          id: record.id,
          name: record.name,
          status: batchStatus(record),
          total_jobs: record.total_jobs,
          pending_jobs: record.pending_jobs,
          failed_jobs: record.failed_jobs,
          completed_jobs: completed,
          progress,
          cancelled_at: record.cancelled_at,
          finished_at: record.finished_at,
          created_at: record.created_at,
        }
      }))

      const data = records.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      return response.json({
        data,
        meta: {
          current_page: page,
          per_page: perPage,
          total,
          last_page: Math.max(1, Math.ceil(total / perPage)),
        },
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Job batches could not be loaded.', 'BatchIndexAction')
    }
  },
})
