import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { requireDashboardFileDiskAccess } from './file-manager'
import { dashboardFileFailure } from './file-response'
import { inspectDashboardMediaAsset } from './file-transform'

export default new Action({
  name: 'FileInspectAction',
  description: 'Inspects a stored media asset for pixel dimensions, aspect ratio, dominant color, and generated derivatives.',
  method: 'GET',
  async handle(request: RequestInstance) {
    try {
      const disk = String(request.get('disk', 'public'))
      const denied = await requireDashboardFileDiskAccess(request, disk)
      if (denied)
        return denied
      const inspected = await inspectDashboardMediaAsset({
        disk,
        path: request.get('path'),
      })
      return response.json(inspected)
    }
    catch (error) {
      return dashboardFileFailure(error, 'The media asset could not be inspected.', 'FileInspectAction')
    }
  },
})
