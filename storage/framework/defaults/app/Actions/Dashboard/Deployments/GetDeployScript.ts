import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

export default new Action({
  name: 'GetDeployScript',
  description: 'Gets the deploy script used by the application.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const filePath = join(process.cwd(), 'cloud', 'deploy-script.ts')
    try {
      return {
        path: 'cloud/deploy-script.ts',
        content: await readFile(filePath, 'utf8'),
        exists: true,
      }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        return dashboardOperationalError(error, 'Deploy script could not be read.', 'GetDeployScript', 500)

      return {
        path: 'cloud/deploy-script.ts',
        content: '',
        exists: false,
      }
    }
  },
})
