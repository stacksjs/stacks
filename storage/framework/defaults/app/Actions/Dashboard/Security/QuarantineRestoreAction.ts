import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { isMalwareRefusal, restoreQuarantined } from '@stacksjs/malware'
import { dashboardOperationalError } from '../dashboard-response'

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
    const id = String(request.getParam?.('id') ?? request.get?.('id') ?? '').trim()
    if (!id) {
      return new Response(JSON.stringify({ error: 'Quarantine ID is required.' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    }

    const forceRaw = request.get?.('force')
    const force = forceRaw === true || forceRaw === 'true' || forceRaw === '1'

    try {
      const restored = await restoreQuarantined(id, { force })
      if (!restored) {
        return new Response(JSON.stringify({ error: 'Quarantined file not found.' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }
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
        return new Response(JSON.stringify({
          error: error.message,
          verdict: error.result.verdict,
          signature: error.result.signature ?? null,
          refused: true,
        }), {
          status: error.status,
          headers: { 'content-type': 'application/json' },
        })
      }
      return dashboardOperationalError(error, 'Quarantined file could not be restored.', 'QuarantineRestoreAction')
    }
  },
})
