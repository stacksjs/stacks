import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { getUserRoles, syncRoles } from '@stacksjs/auth'
import { db } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { User } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { DASHBOARD_ADMIN_ROLES, requireDashboardAdmin } from '../dashboard-response'
import { rbacActionError } from './rbac-response'

interface SyncInput {
  roles?: unknown
  guardName?: unknown
}

const ADMIN_ROLE_SET = new Set<string>(DASHBOARD_ADMIN_ROLES)

/**
 * `POST /api/dashboard/rbac/users/:id/roles` (stacksjs/stacks#1845).
 *
 * Replace-all sync: pass the full new role-name list and the
 * underlying facade attaches/detaches to match. Prevents stripping
 * the last administrator role to avoid dashboard self-lockout.
 */
export default new Action({
  name: 'Dashboard RBAC User Roles Sync',
  description: 'Replace the role set attached to one user.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance<SyncInput>) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const rawId = request.getParam('id')
    const userId = Number(rawId)
    if (!/^\d+$/.test(String(rawId ?? '')) || !Number.isSafeInteger(userId) || userId <= 0) {
      return response.json({ message: 'Invalid user id.', error: 'Invalid user id.' }, 400)
    }

    const body = request.all()
    if (!Array.isArray(body.roles)) {
      return response.json({ message: '`roles` must be an array of role names (possibly empty).', error: '`roles` must be an array of role names (possibly empty).' }, 400)
    }
    const names: string[] = []
    for (const v of body.roles) {
      if (typeof v !== 'string' || !v.trim() || v.trim().length > 60) {
        return response.json({ message: '`roles` must contain non-empty strings.', error: '`roles` must contain non-empty strings.' }, 400)
      }
      names.push(v.trim())
    }
    const guardName = typeof body.guardName === 'string' && body.guardName ? body.guardName.trim() : 'web'
    if (!guardName || guardName.length > 60) {
      return response.json({ message: '`guardName` must be 1-60 characters.', error: '`guardName` must be 1-60 characters.' }, 400)
    }

    try {
      if (!await User.find(userId)) {
        return response.json({ message: 'User not found.', error: 'User not found.' }, 404)
      }
      const nextRoles = Array.from(new Set(names))
      const before = (await getUserRoles(userId)).filter(role => role.guard_name === guardName)
      const hadAdmin = before.some(role => ADMIN_ROLE_SET.has(role.name.toLowerCase()))
      const keepsAdmin = nextRoles.some(name => ADMIN_ROLE_SET.has(name.toLowerCase()))
      if (hadAdmin && !keepsAdmin) {
        let otherAdmins: unknown[]
        try {
          otherAdmins = await (db as any)
            .selectFrom('user_roles')
            .innerJoin('roles', 'roles.id', 'user_roles.role_id')
            .where('roles.guard_name', '=', guardName)
            .where('user_roles.user_id', '!=', userId)
            .whereIn('roles.name', [...DASHBOARD_ADMIN_ROLES])
            .select(['user_roles.user_id'])
            .limit(1)
            .execute()
        }
        catch (checkErr) {
          log.error('[dashboard/rbac] failed to verify remaining administrators before role sync', checkErr)
          const msg = 'Could not verify remaining administrators; refusing to remove admin role.'
          return response.json({ message: msg, error: msg }, 503)
        }
        if (!Array.isArray(otherAdmins) || otherAdmins.length === 0) {
          const msg = 'Cannot remove the administrator role from the last remaining administrator.'
          return response.json({ message: msg, error: msg }, 409)
        }
      }

      await syncRoles(userId, nextRoles, guardName)
      const after = (await getUserRoles(userId)).filter(role => role.guard_name === guardName)
      const actor = await request.user().catch(() => null)
      log.info('[dashboard/rbac] user roles synced', {
        actorId: actor?.id ?? null,
        targetUserId: userId,
        guardName,
        before: before.map(r => r.name),
        after: after.map(r => r.name),
      })
      return {
        userId,
        guardName,
        roles: after.map(r => ({ id: r.id, name: r.name, guardName: r.guard_name })),
      }
    }
    catch (err) {
      return rbacActionError(err, 'User roles could not be updated.', 'UserRolesSyncAction')
    }
  },
})
