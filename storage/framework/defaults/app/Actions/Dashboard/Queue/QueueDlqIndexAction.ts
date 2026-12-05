import type { DeadLetterReason } from '@stacksjs/queue'
import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { listDeadLetterJobs } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

const ALLOWED_REASONS = new Set<DeadLetterReason>([
  'repeat-failure',
  'poison-detected',
  'circuit-broken',
  'manual',
])

export default new Action({
  name: 'QueueDlqIndexAction',
  description: 'Lists dead-letter queue jobs with optional queue, reason, and limit filters.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const queue = dashboardRequestValue(request, 'queue').trim() || undefined
    const rawReason = dashboardRequestValue(request, 'reason').trim()
    const reason = ALLOWED_REASONS.has(rawReason as DeadLetterReason)
      ? rawReason as DeadLetterReason
      : undefined
    const rawLimit = dashboardRequestValue(request, 'limit').trim()
    const parsedLimit = rawLimit ? Number(rawLimit) : 50
    const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1
      ? Math.min(100, Math.floor(parsedLimit))
      : 50

    try {
      const jobs = await listDeadLetterJobs({ queue, reason, limit })
      return response.json({ data: jobs, total: jobs.length, limit })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Dead-letter jobs could not be loaded.', 'QueueDlqIndexAction')
    }
  },
})
