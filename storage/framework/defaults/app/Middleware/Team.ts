import { resolveAuthenticatedMembership } from '@stacksjs/auth'
import { authenticatedUser } from '@stacksjs/auth/middleware'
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
 */
export default new Middleware({
  name: 'team',
  priority: 3,

  async handle(request) {
    const user = await authenticatedUser(request)

    if (!user) {
      throw new HttpError(401, 'Unauthenticated.')
    }

    let teamId = user.current_team_id ?? user.team_id ?? null
    let teamRole: string | null = user.team_role ?? null

    if (!teamId) {
      const membership = await resolveAuthenticatedMembership(request).catch(() => null)
      if (membership) {
        teamId = membership.teamId
        teamRole = membership.role
      }
    }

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
    }
  },
})
