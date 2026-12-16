import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { requireDashboardAdmin } from '../dashboard-response'
import { getDashboardFileSnapshot, normalizeDashboardFileLimit, requireDashboardFileDiskAccess } from './file-manager'
import { dashboardFileFailure } from './file-response'

export default new Action({
  name: 'FileIndexAction',
  description: 'Returns real storage data for the dashboard file manager.',
  method: 'GET',
  apiResponse: true,
  async handle(request: RequestInstance) {
    try {
      const disk = request.get('disk', 'public')
      const denied = await requireDashboardFileDiskAccess(request, disk)
      if (denied)
        return denied
      const allowPrivateDisks = (await requireDashboardAdmin(request)) === null
      return await getDashboardFileSnapshot({
        disk,
        maxEntries: normalizeDashboardFileLimit(request.get('limit')),
        allowPrivateDisks,
      })
    }
    catch (error) {
      return dashboardFileFailure(error, 'Files could not be loaded.', 'FileIndexAction')
    }
  },
})
