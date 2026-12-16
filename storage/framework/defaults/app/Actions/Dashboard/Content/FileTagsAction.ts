import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { requireDashboardFileDiskAccess, setDashboardFileTags } from './file-manager'
import { dashboardFileFailure } from './file-response'

export default new Action({
  name: 'FileTagsAction',
  description: 'Replaces the tags on a file or directory on a configured storage disk.',
  method: 'PUT',
  async handle(request: RequestInstance) {
    try {
      const disk = String(request.get('disk', 'public'))
      const denied = await requireDashboardFileDiskAccess(request, disk)
      if (denied)
        return denied
      const result = await setDashboardFileTags({
        disk,
        path: request.get('path'),
        // The whole set, not a delta: a UI that can add a tag can also remove
        // one, and there is no separate signal for a removal.
        tags: request.get('tags'),
      })
      return response.json(result)
    }
    catch (error) {
      return dashboardFileFailure(error, 'The tags could not be saved.', 'FileTagsAction')
    }
  },
})
