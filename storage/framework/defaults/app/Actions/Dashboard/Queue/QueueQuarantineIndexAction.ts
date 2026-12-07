import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { listQuarantined } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

export default new Action({
  name: 'QueueQuarantineIndexAction',
  description: 'Lists quarantined poison queue job classes.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const entries = await listQuarantined()
      return response.json({ data: entries, total: entries.length })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Queue quarantine could not be loaded.', 'QueueQuarantineIndexAction')
    }
  },
})
