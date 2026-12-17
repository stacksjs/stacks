import type { ConfiguredAIOptions } from '@stacksjs/ai'
import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { config } from '@stacksjs/config'
import { isLocalDeployment } from '@stacksjs/env'
import { projectPath } from '@stacksjs/path'
import { response } from '@stacksjs/router'
import { buddyProviderStatus } from '../Buddy/buddy-chat'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import {
  compilePageBuilderToStx,
  normalizeBuilderDocument,
  readProjectViewFile,
  scanProjectResources,
} from './page-builder'

/**
 * `GET /api/dashboard/page-builder`
 *
 * Returns the `./resources/{views,components,layouts,partials}` inventory,
 * AI provider availability status, local filesystem write capability, starter
 * visual page blueprint, and (when `?path=` is supplied) the requested `.stx`
 * template parsed into visual blocks or read-only hand-authored source.
 */
export default new Action({
  name: 'PageBuilderIndexAction',
  description: 'Inspect ./resources templates, components, and AI status for the Visual Page Builder',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const root = projectPath()
      const requestedPath = String(request.get?.('path') ?? request.get?.('viewPath') ?? '').trim()

      let activeView = null
      if (requestedPath) {
        const loaded = readProjectViewFile(root, requestedPath)
        if ('error' in loaded) {
          return response.json({ message: loaded.error }, loaded.status)
        }
        activeView = loaded
      }

      const resources = scanProjectResources(root)
      const aiConfig = (config.ai || {}) as ConfiguredAIOptions
      const ai = buddyProviderStatus(aiConfig)

      const starterDoc = normalizeBuilderDocument({
        title: 'Launch Landing Page',
        description: 'Modern responsive STX page built visually in the Stacks Admin Panel.',
        viewPath: 'launch.stx',
        palette: 'midnight',
        fontPair: 'modern',
      }, 'launch.stx')

      return response.json({
        canWriteFiles: isLocalDeployment(),
        ai,
        resources,
        activeView,
        starter: {
          document: starterDoc,
          stxSource: compilePageBuilderToStx(starterDoc),
        },
      }, {
        status: 200,
        headers: { 'Cache-Control': 'private, no-store' },
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Page Builder workspace could not be loaded.', 'PageBuilderIndexAction')
    }
  },
})
