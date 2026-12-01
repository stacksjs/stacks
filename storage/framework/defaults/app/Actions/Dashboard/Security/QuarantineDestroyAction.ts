import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { deleteQuarantined } from '@stacksjs/malware'
import { dashboardOperationalError } from '../dashboard-response'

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
    const id = String(request.getParam?.('id') ?? request.get?.('id') ?? '').trim()
    if (!id) {
      return new Response(JSON.stringify({ error: 'Quarantine ID is required.' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    }

    try {
      const deleted = await deleteQuarantined(id)
      if (!deleted) {
        return new Response(JSON.stringify({ error: 'Quarantined file not found.' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }
      return { deleted: true, id }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Quarantined file could not be deleted.', 'QuarantineDestroyAction')
    }
  },
})
