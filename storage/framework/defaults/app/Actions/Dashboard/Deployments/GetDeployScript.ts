import type { RequestInstance } from '@stacksjs/types'
import { createHash } from 'node:crypto'
import { Action } from '@stacksjs/actions/runtime'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

function revisionFor(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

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
      const content = await readFile(filePath, 'utf8')
      return {
        path: 'cloud/deploy-script.ts',
        content,
        revision: revisionFor(content),
        exists: true,
      }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        return dashboardOperationalError(error, 'Deploy script could not be read.', 'GetDeployScript', 500)

      return {
        path: 'cloud/deploy-script.ts',
        content: '',
        revision: revisionFor(''),
        exists: false,
      }
    }
  },
})
