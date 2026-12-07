import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { open } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import process from 'node:process'
import { logging } from '@stacksjs/config'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { tailLines } from './deployment-input'

const MAX_LOG_TAIL_BYTES = 256 * 1024

async function readTailSlice(filePath: string, maxBytes = MAX_LOG_TAIL_BYTES): Promise<string> {
  const handle = await open(filePath, 'r')
  try {
    const { size } = await handle.stat()
    if (size === 0)
      return ''
    const length = Math.min(size, maxBytes)
    const offset = Math.max(0, size - length)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    // Drop a partial leading line when reading mid-file.
    if (offset > 0) {
      const nl = text.indexOf('\n')
      return nl >= 0 ? text.slice(nl + 1) : text
    }
    return text
  }
  finally {
    await handle.close()
  }
}

export default new Action({
  name: 'GetDeploymentLiveTerminalOutput',
  description: 'Gets the live terminal output of the deployment.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const configuredPath = logging.deploymentsPath || 'storage/logs/deployments.log'
    const filePath = resolve(process.cwd(), configuredPath)
    const relativePath = relative(process.cwd(), filePath)
    const publicPath = relativePath && relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath)
      ? relativePath
      : 'deployments.log'
    try {
      return {
        path: publicPath,
        output: tailLines(await readTailSlice(filePath)),
        exists: true,
      }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        return dashboardOperationalError(error, 'Deployment output could not be read.', 'GetDeploymentLiveTerminalOutput', 500)

      return {
        path: publicPath,
        output: '',
        exists: false,
      }
    }
  },
})
