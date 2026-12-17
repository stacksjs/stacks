import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { isLocalDeployment } from '@stacksjs/env'
import { projectPath } from '@stacksjs/path'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { deleteProjectViewDocument, scanProjectResources } from './page-builder'

/**
 * `DELETE /api/dashboard/page-builder`
 *
 * Deletes a Page Builder-managed `.stx` file under `./resources/views/`.
 * Hand-authored `.stx` templates without `@stacks-page-builder` metadata are
 * never deleted through this endpoint.
 */
export default new Action({
  name: 'PageBuilderDeleteAction',
  description: 'Delete a Page Builder-managed view under ./resources/views',
  method: 'DELETE',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    if (!isLocalDeployment()) {
      return response.json({
        message: 'Deleting source files under ./resources/views is only enabled on local deployments.',
      }, 403)
    }

    try {
      const viewPath = String(request.get?.('viewPath') ?? request.get?.('path') ?? '').trim()
      const root = projectPath()
      const result = deleteProjectViewDocument(root, viewPath)
      if ('error' in result) {
        return response.json({ message: result.error }, result.status)
      }

      return response.json({
        ...result,
        resources: scanProjectResources(root),
      }, {
        status: 200,
        headers: { 'Cache-Control': 'private, no-store' },
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'The STX page could not be deleted.', 'PageBuilderDeleteAction')
    }
  },
})
