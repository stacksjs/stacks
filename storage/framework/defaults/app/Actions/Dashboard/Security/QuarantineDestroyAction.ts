import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { log } from '@stacksjs/logging'
import { deleteQuarantined } from '@stacksjs/malware'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

const QUARANTINE_ID_RE = /^[a-z0-9_-]{1,128}$/i

/**
 * `DELETE /api/dashboard/security/quarantine/{id}`
 *
 * Permanently removes a quarantined object, its metadata, and its database row.
 * See Guardian P8.08 (stacksjs/stacks#3330).
 */
export default new Action({
  name: 'QuarantineDestroyAction',
  description: 'Permanently delete a quarantined file',
  method: 'DELETE',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = String(request.getParam?.('id') ?? request.get?.('id') ?? '').trim()
    if (!id || !QUARANTINE_ID_RE.test(id))
      return response.json({ message: 'A valid quarantine ID is required.', error: 'A valid quarantine ID is required.' }, 400)

    try {
      const deleted = await deleteQuarantined(id)
      if (!deleted)
        return response.json({ message: 'Quarantined file not found.', error: 'Quarantined file not found.' }, 404)

      const actor = await request.user?.().catch(() => null)
      log.info('[dashboard/quarantine] file permanently deleted', { actorId: actor?.id ?? null, id })
      return { deleted: true, id }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Quarantined file could not be deleted.', 'QuarantineDestroyAction')
    }
  },
})
