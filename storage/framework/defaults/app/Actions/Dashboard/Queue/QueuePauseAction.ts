import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { pauseQueue } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

const MAX_PAUSE_SECONDS = 86_400

export function queuePauseSeconds(raw: string): number {
  const seconds = Number(raw)
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(MAX_PAUSE_SECONDS, Math.ceil(seconds))
    : 300
}

export default new Action({
  name: 'QueuePauseAction',
  description: 'Pauses job processing for a named queue via the circuit breaker.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const queue = dashboardRequestValue(request, 'queue').trim() || 'default'
    const rawPause = dashboardRequestValue(request, 'pauseSeconds') || dashboardRequestValue(request, 'pause_seconds')
    const pauseSeconds = queuePauseSeconds(rawPause)

    try {
      await pauseQueue(queue, pauseSeconds)
      return response.json({
        success: true,
        queue,
        paused: true,
        pause_seconds: pauseSeconds,
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Queue could not be paused.', 'QueuePauseAction', 500)
    }
  },
})
