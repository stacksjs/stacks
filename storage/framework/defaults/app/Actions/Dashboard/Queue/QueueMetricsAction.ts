import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import {
  checkQueueHealth,
  getGlobalMetrics,
  listCircuitState,
  listQuarantined,
} from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

export default new Action({
  name: 'QueueMetricsAction',
  description: 'Returns queue health, throughput metrics, circuit breaker state, and quarantined jobs.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const [health, circuits, quarantined] = await Promise.all([
        checkQueueHealth(),
        listCircuitState(),
        listQuarantined(),
      ])
      const rawMetrics = getGlobalMetrics().getMetrics()

      return response.json({
        health,
        metrics: {
          counts: rawMetrics.counts,
          average_duration_ms: rawMetrics.averageDuration,
          throughput_per_minute: rawMetrics.throughputPerMinute,
          recent_error_count: rawMetrics.recentErrors.length,
        },
        circuits,
        quarantined,
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Queue metrics could not be loaded.', 'QueueMetricsAction')
    }
  },
})
