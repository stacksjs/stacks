import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { deleteRole } from '@stacksjs/auth'
import { log } from '@stacksjs/logging'
import { response } from '@stacksjs/router'
import { DASHBOARD_ADMIN_ROLES, requireDashboardAdmin } from '../dashboard-response'
import { rbacActionError } from './rbac-response'

const PROTECTED_ROLES = new Set<string>(DASHBOARD_ADMIN_ROLES)

/**
 * `DELETE /api/dashboard/rbac/roles/:name` (stacksjs/stacks#1845).
 *
 * Removes a role by name + guard. The underlying store cascades the
 * user_roles + role_permissions pivot rows so a deleted role doesn't
 * leave orphan attachments. Protected administrator roles cannot be deleted.
 */
export default new Action({
  name: 'Dashboard RBAC Role Destroy',
  description: 'Hard-delete a role + its pivot rows.',
  method: 'DELETE',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const name = request.getParam('name').trim()
    if (!name) {
      return response.json({ message: '`name` route param is required.', error: '`name` route param is required.' }, 400)
    }
    if (PROTECTED_ROLES.has(name.toLowerCase())) {
      const msg = `The protected system role "${name}" cannot be deleted.`
      return response.json({ message: msg, error: msg }, 409)
    }
    const guardName = String(request.get('guard', 'web')).trim()
    if (!guardName || guardName.length > 60) {
      return response.json({ message: 'Invalid guard name.', error: 'Invalid guard name.' }, 400)
    }

    try {
      await deleteRole(name, guardName)
      const actor = await request.user().catch(() => null)
      log.info('[dashboard/rbac] role deleted', { actorId: actor?.id ?? null, role: name, guardName })
      return { deleted: true, name, guardName }
    }
    catch (err) {
      return rbacActionError(err, 'The role could not be deleted.', 'RoleDestroyAction')
    }
  },
})
