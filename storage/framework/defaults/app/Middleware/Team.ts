import { resolveMembershipForUser } from '@stacksjs/auth'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { isReadOnlyTeamRole } from '@stacksjs/auth/team-roles'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

/**
 * Team Middleware
 *
 * Ensures the authenticated user belongs to a team. Optionally checks
 * for a specific team role via parameterized middleware.
 *
 * Usage:
 * route.get('/team/dashboard', 'TeamDashboardAction').middleware('auth').middleware('team')
 * route.get('/team/settings', 'TeamSettingsAction').middleware('auth').middleware('team:owner')
 *
 * Roles listed in `config.auth.teams.readOnly` may only read: a request that
 * writes is refused unless the route names the role, as `team:member,viewer` does.
 */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export default new Middleware({
  name: 'team',
  priority: 3,

  async handle(request) {
    const user = await authenticatedUser(request)

    if (!user) {
      throw new HttpError(401, 'Unauthenticated.')
    }

    // The same switch-aware resolution the dashboard pages use
    // (`resolveTeamContext`): the `active_team` the user switched to, when
    // they are still a member of it, else their highest-priority team. It
    // used to read `current_team_id` / `team_id` off the user first, columns
    // the framework's User does not have, and so could check a route against
    // a different team from the one the page showed (stacksjs/stacks#3589).
    const membership = await resolveMembershipForUser(user.id, request)
    const teamId = membership?.teamId ?? null
    const teamRole: string | null = membership?.role || null

    if (!teamId) {
      throw new HttpError(403, 'You must belong to a team to access this resource.')
    }

    // If a specific role is required (e.g., 'team:owner' or 'team:owner,admin')
    const rawRequired = request._middlewareParams?.team

    if (rawRequired) {
      const allowedRoles = rawRequired.split(',').map((r: string) => r.trim()).filter(Boolean)
      if (allowedRoles.length > 0 && (!teamRole || !allowedRoles.includes(teamRole))) {
        throw new HttpError(403, `This action requires the '${allowedRoles.join("' or '")}' team role.`)
      }

      if (allowedRoles.length > 0)
        return
    }

    if (isReadOnlyTeamRole(teamRole) && !READ_METHODS.has(request.method.toUpperCase()))
      throw new HttpError(403, `The '${teamRole}' team role can view but not make changes.`)
  },
})
