import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { reprocessDashboardFile, requireDashboardFileDiskAccess } from './file-manager'
import { dashboardFileFailure } from './file-response'

export default new Action({
  name: 'FileReprocessAction',
  description: 'Re-runs the background processing for a file: image variants, video renditions, AI tags, previews.',
  method: 'POST',
  async handle(request: RequestInstance) {
    try {
      const disk = String(request.get('disk', 'public'))
      const denied = await requireDashboardFileDiskAccess(request, disk)
      if (denied)
        return denied
      const result = await reprocessDashboardFile({
        disk,
        path: request.get('path'),
        // Omit to run every kind the file's content type calls for; name kinds
        // to re-run just one, which is what a failed transcode beside a
        // successful tagging wants.
        kinds: request.get('kinds'),
        // A transcode derives its ladder from the source dimensions, so it only
        // runs when the caller supplies them.
        videoProfile: request.get('profile'),
      })
      return response.json(result)
    }
    catch (error) {
      return dashboardFileFailure(error, 'The file could not be reprocessed.', 'FileReprocessAction')
    }
  },
})
