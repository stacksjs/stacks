import type { RequestInstance } from '@stacksjs/types'
import { randomUUIDv7 } from 'bun'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { Action } from '@stacksjs/actions/runtime'
import { log } from '@stacksjs/logging'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, dashboardOperationalIssue, requireDashboardAdmin } from '../dashboard-response'

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export default new Action({
  name: 'UpdateDeployScript',
  description: 'Updates the deploy script.',
  method: 'PUT',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const content = String(request.get('content') || '')
    const expectedRevision = request.get('revision')
    if (!content.trim())
      return response.json({ success: false, message: 'Deploy script content is required.' }, { status: 422 })
    if (Buffer.byteLength(content, 'utf8') > 256 * 1024)
      return response.json({ success: false, message: 'Deploy script must be smaller than 256 KB.' }, { status: 422 })
    if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== '' && (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)))
      return response.json({ success: false, message: 'A valid deploy script revision is required.' }, { status: 422 })

    try {
      new Bun.Transpiler({ loader: 'ts' }).transformSync(content)
    }
    catch (error) {
      return response.json({
        success: false,
        message: error instanceof Error ? error.message : 'Deploy script syntax is invalid.',
      }, { status: 422 })
    }

    const filePath = join(process.cwd(), 'cloud', 'deploy-script.ts')
    if (typeof expectedRevision === 'string' && expectedRevision) {
      const existing = await readFile(filePath, 'utf8').catch(() => '')
      if (sha256(existing) !== expectedRevision) {
        return response.json({
          success: false,
          message: 'The deploy script changed on disk. Reload before saving your edits.',
        }, { status: 409 })
      }
    }

    const temporaryPath = `${filePath}.${randomUUIDv7()}.tmp`
    try {
      await mkdir(dirname(filePath), { recursive: true })
      await copyFile(filePath, `${filePath}.bak`).catch(() => {})
      await writeFile(temporaryPath, content, { encoding: 'utf8', mode: 0o644 })
      await rename(temporaryPath, filePath)
    }
    catch (error) {
      try {
        await rm(temporaryPath, { force: true })
      }
      catch (cleanupError) {
        dashboardOperationalIssue(cleanupError, 'Temporary deploy script could not be removed.', 'UpdateDeployScript.cleanup')
      }
      return dashboardOperationalError(error, 'Deploy script could not be saved.', 'UpdateDeployScript', 500)
    }

    const actor = await request.user?.().catch(() => null)
    const nextRevision = sha256(content)
    log.info('[dashboard/deployments] deploy script updated', { actorId: actor?.id ?? null, path: 'cloud/deploy-script.ts', revision: nextRevision })

    return {
      success: true,
      path: 'cloud/deploy-script.ts',
      revision: nextRevision,
    }
  },
})
