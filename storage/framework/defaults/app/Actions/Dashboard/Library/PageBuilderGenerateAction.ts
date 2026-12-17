import type { ConfiguredAIOptions } from '@stacksjs/ai'
import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { config } from '@stacksjs/config'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { generatePageWithAI, validateRelativeViewPath } from './page-builder'

/**
 * `POST /api/dashboard/page-builder/generate`
 *
 * Generates a complete multi-section visual page document and `.stx` source
 * from a natural-language brief via `@stacksjs/ai` (with instant Smart Blueprint
 * synthesis when no external AI key is configured locally).
 */
export default new Action({
  name: 'PageBuilderGenerateAction',
  description: 'Generate a visual STX page from a natural-language prompt',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const prompt = String(request.get?.('prompt') ?? '').trim()
    if (prompt.length < 3) {
      return response.json({ message: 'Describe the page you want to generate (at least 3 characters).' }, 422)
    }
    if (prompt.length > 2_000) {
      return response.json({ message: 'Prompt must be 2,000 characters or fewer.' }, 422)
    }

    const pageType = String(request.get?.('pageType') ?? '').trim().slice(0, 40)
    const palette = String(request.get?.('palette') ?? '').trim().slice(0, 40)
    const title = String(request.get?.('title') ?? '').trim().slice(0, 140)
    const viewPath = String(request.get?.('viewPath') ?? '').trim().slice(0, 120)

    if (viewPath) {
      const validated = validateRelativeViewPath(viewPath)
      if ('error' in validated) {
        return response.json({ message: validated.error }, 422)
      }
    }

    try {
      const aiConfig = (config.ai || {}) as ConfiguredAIOptions
      const generated = await generatePageWithAI({
        prompt,
        ...(pageType ? { pageType } : {}),
        ...(palette ? { palette } : {}),
        ...(title ? { title } : {}),
        ...(viewPath ? { viewPath } : {}),
      }, aiConfig)

      return response.json(generated, {
        status: 200,
        headers: { 'Cache-Control': 'private, no-store' },
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Page generation failed.', 'PageBuilderGenerateAction', 502)
    }
  },
})
