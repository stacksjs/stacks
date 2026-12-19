import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { buildActiveTeamCookie, membershipInTeam } from '@stacksjs/auth'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { response } from '@stacksjs/router'
import { parsePositiveId } from '../Dashboard/Teams/team-records'
import { teamOperationalError } from './team-response'

/**
 * Switch the current team (the workspace switcher).
 *
 * Pins `teamId` in the `active_team` cookie after checking that the requester
 * is an active member of it. The cookie carries no privilege: every request
 * re-checks membership (`selectActiveTeam`), so the `team` middleware, the
 * team-scoped actions and the dashboard pages all follow the switch, and a
 * tampered cookie can only ever name a team the user already belongs to.
 */
export default new Action({
  name: 'Switch Team',
  description: 'Sets the authenticated user\'s current team to one they are an active member of.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const teamId = parsePositiveId(request.getParam('id'))
    if (!teamId)
      return response.json({ message: 'Team not found.' }, 404)

    // The route's `auth` middleware has authenticated the requester.
    const user = await authenticatedUser(request)
    if (!user?.id)
      return response.json({ message: 'Unauthenticated.' }, 401)

    let membership
    try {
      membership = await membershipInTeam(user.id, teamId)
    }
    catch (error) {
      return teamOperationalError(error, 'The team could not be switched.', 'SwitchTeamAction.membership')
    }
    // The same answer whether the team does not exist or the user is not in
    // it: a switch must not tell anyone which team ids are real.
    if (!membership)
      return response.json({ message: 'You are not a member of that team.' }, 403)

    const secure = request.headers.get('x-forwarded-proto') === 'https' || request.url.startsWith('https:')
    return response.json(
      { teamId, role: membership.role },
      { headers: { 'Set-Cookie': buildActiveTeamCookie(teamId, { secure }) } },
    )
  },
})
