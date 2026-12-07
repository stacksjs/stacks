import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { log } from '@stacksjs/logging'
import { isMalwareRefusal, restoreQuarantined } from '@stacksjs/malware'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

const QUARANTINE_ID_RE = /^[a-z0-9_-]{1,128}$/i

/**
 * `POST /api/dashboard/security/quarantine/{id}/restore`
 *
 * Re-scans a quarantined file and restores it only if clean, unless an
 * administrator explicitly passes `{ force: true }`.
 * See Guardian P8.08 (stacksjs/stacks#3330).
 */
export default new Action({
  name: 'QuarantineRestoreAction',
  description: 'Re-scan and restore a quarantined file',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = String(request.getParam?.('id') ?? request.get?.('id') ?? '').trim()
    if (!id || !QUARANTINE_ID_RE.test(id))
      return response.json({ message: 'A valid quarantine ID is required.', error: 'A valid quarantine ID is required.' }, 400)

    const forceRaw = request.get?.('force')
    const force = forceRaw === true || forceRaw === 'true' || forceRaw === '1'

    try {
      const restored = await restoreQuarantined(id, { force })
      if (!restored)
        return response.json({ message: 'Quarantined file not found.', error: 'Quarantined file not found.' }, 404)

      const actor = await request.user?.().catch(() => null)
      log.info('[dashboard/quarantine] file restored', {
        actorId: actor?.id ?? null,
        id: restored.id,
        forced: restored.forced,
        disk: restored.disk,
        path: restored.path,
        verdict: restored.verdict.verdict,
      })

      return {
        restored: true,
        id: restored.id,
        forced: restored.forced,
        disk: restored.disk,
        path: restored.path,
        verdict: restored.verdict.verdict,
      }
    }
    catch (error) {
      if (isMalwareRefusal(error)) {
        return response.json({
          message: error.message,
          error: error.message,
          verdict: error.result.verdict,
          signature: error.result.signature ?? null,
          refused: true,
        }, error.status)
      }
      return dashboardOperationalError(error, 'Quarantined file could not be restored.', 'QuarantineRestoreAction')
    }
  },
})
