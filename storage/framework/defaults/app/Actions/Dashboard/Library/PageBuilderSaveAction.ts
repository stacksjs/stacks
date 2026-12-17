import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { isLocalDeployment } from '@stacksjs/env'
import { projectPath } from '@stacksjs/path'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { normalizeBuilderDocument, saveProjectViewDocument, scanProjectResources } from './page-builder'

/**
 * `POST /api/dashboard/page-builder/save`
 *
 * Compiles and writes a visual page builder document directly into
 * `./resources/views/<viewPath>` (local deployments only), protecting existing
 * hand-authored `.stx` templates against accidental overwrite unless confirmed.
 */
export default new Action({
  name: 'PageBuilderSaveAction',
  description: 'Compile and save a visual page document to ./resources/views',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    if (!isLocalDeployment()) {
      return response.json({
        message: 'Writing source files under ./resources/views is only enabled on local deployments.',
      }, 403)
    }

    try {
      const rawDoc = request.get?.('document')
      if (!rawDoc || typeof rawDoc !== 'object') {
        return response.json({ message: 'A valid page document is required.' }, 422)
      }

      const overwrite = Boolean(request.get?.('overwrite'))
      const viewPathInput = String((rawDoc as { viewPath?: unknown }).viewPath ?? '').trim()
      const doc = normalizeBuilderDocument(rawDoc, viewPathInput)
      doc.viewPath = viewPathInput

      const root = projectPath()
      const result = saveProjectViewDocument(root, doc, { overwrite })
      if ('error' in result) {
        return response.json({
          message: result.error,
          ...(result.requiresOverwriteConfirmation ? { requiresOverwriteConfirmation: true } : {}),
        }, result.status)
      }

      const resources = scanProjectResources(root)
      return response.json({
        ...result,
        resources,
      }, {
        status: 200,
        headers: { 'Cache-Control': 'private, no-store' },
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'The STX page could not be written to ./resources/views.', 'PageBuilderSaveAction')
    }
  },
})
