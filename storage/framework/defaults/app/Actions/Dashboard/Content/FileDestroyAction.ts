import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { deleteDashboardFile, requireDashboardFileDiskAccess } from './file-manager'
import { dashboardFileFailure } from './file-response'

export default new Action({
  name: 'FileDestroyAction',
  description: 'Deletes a file or directory from a configured storage disk.',
  method: 'DELETE',
  async handle(request: RequestInstance) {
    try {
      const disk = String(request.get('disk', 'public'))
      const denied = await requireDashboardFileDiskAccess(request, disk)
      if (denied)
        return denied
      const deleted = await deleteDashboardFile({
        disk,
        path: request.get('path'),
      })
      return response.json(deleted)
    }
    catch (error) {
      return dashboardFileFailure(error, 'The file could not be deleted.', 'FileDestroyAction')
    }
  },
})
