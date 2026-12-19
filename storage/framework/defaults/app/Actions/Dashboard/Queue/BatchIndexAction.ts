import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, tableExists } from '@stacksjs/database/runtime'
import { Batch } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from '../../Commerce/commerce-action'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { batchStore } from './batch-store'

interface BatchRow {
  id: string
  name: string
  total_jobs: number
  pending_jobs: number
  failed_jobs: number
  cancelled_at: string | null
  finished_at: string | null
  created_at: string
}

function batchStatus(record: Pick<BatchRow, 'cancelled_at' | 'finished_at' | 'failed_jobs' | 'pending_jobs' | 'total_jobs'>): string {
  if (record.cancelled_at)
    return 'cancelled'
  if (record.finished_at)
    return record.failed_jobs > 0 ? 'failed' : 'completed'
  if (record.pending_jobs < record.total_jobs)
    return 'processing'
  return 'pending'
}

function serializeBatch(record: BatchRow) {
  const totalJobs = Number(record.total_jobs || 0)
  const pendingJobs = Number(record.pending_jobs || 0)
  const failedJobs = Number(record.failed_jobs || 0)
  const completed = Math.max(0, totalJobs - pendingJobs)
  const progress = totalJobs > 0 ? Math.round((completed / totalJobs) * 100) : 0
  return {
    id: record.id,
    name: record.name,
    status: batchStatus({
      cancelled_at: record.cancelled_at,
      finished_at: record.finished_at,
      failed_jobs: failedJobs,
      pending_jobs: pendingJobs,
      total_jobs: totalJobs,
    }),
    total_jobs: totalJobs,
    pending_jobs: pendingJobs,
    failed_jobs: failedJobs,
    completed_jobs: completed,
    progress,
    cancelled_at: record.cancelled_at,
    finished_at: record.finished_at,
    created_at: record.created_at,
  }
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
      let total = 0
      let data: ReturnType<typeof serializeBatch>[] = []

      const usesRedis = batchStore() === 'redis'
      if (!usesRedis && await tableExists('job_batches')) {
        const [countRow, rows] = await Promise.all([
          db.selectFrom('job_batches').select(db.fn.count('id').as('total')).executeTakeFirst() as Promise<{ total?: unknown } | undefined>,
          db.selectFrom('job_batches')
            .select(['id', 'name', 'total_jobs', 'pending_jobs', 'failed_jobs', 'cancelled_at', 'finished_at', 'created_at'])
            .orderBy('created_at', 'desc')
            .limit(perPage)
            .offset(offset)
            .execute() as Promise<BatchRow[]>,
        ])
        total = Number(countRow?.total ?? 0) || 0
        data = (Array.isArray(rows) ? rows : []).map(serializeBatch)
      }
      else if (usesRedis) {
        const batches = await Batch.all()
        total = batches.length
        const pageSlice = batches.slice(offset, offset + perPage)
        const records = await Promise.all(pageSlice.map(batch => batch.fresh()))
        data = records
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
          .map(record => serializeBatch(record as unknown as BatchRow))
      }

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
