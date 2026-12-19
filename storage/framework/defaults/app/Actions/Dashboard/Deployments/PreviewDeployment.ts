import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { deploymentPreviewCommandArgs } from './deployment-input'
import { runDeploymentPreview } from './deployment-preview'

export default new Action({
  name: 'PreviewDeployment',
  description: 'Builds a non-mutating deployment plan from the native Buddy deploy pipeline.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    let args: string[]
    try {
      args = deploymentPreviewCommandArgs({
        environment: request.get('environment'),
        env: request.get('env'),
        domain: request.get('domain'),
      })
    }
    catch (error) {
      return response.json({
        success: false,
        message: error instanceof Error ? error.message : 'Deployment preview input is invalid.',
      }, { status: 422 })
    }

    try {
      return {
        success: true,
        plan: await runDeploymentPreview(args),
      }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Deployment preview could not be generated.', 'PreviewDeployment', 500)
    }
  },
})
