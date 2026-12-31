import type { RequestInstance } from '@stacksjs/types'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { teamManagerRoles } from '@stacksjs/auth/team-roles'
import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { parsePositiveId } from '../Dashboard/Teams/team-records'
import { teamOperationalError } from './team-response'

/**
 * Whether the requester manages the team in the route's `{id}`: an active
 * member holding one of `teamManagerRoles()` (`config.auth.teams.managers`).
 *
 * Answers the refusal to send, or null to go on: 401 signed out, 404 when the
 * requester is not an active member (so a team id reveals nothing), 403 for a
 * member whose role does not manage the team.
 */
export async function refuseUnlessTeamManager(request: RequestInstance): Promise<Response | null> {
  const teamId = parsePositiveId(request.getParam('id'))
  if (!teamId)
    return response.json({ message: 'Team not found.' }, 404)

  const user = await authenticatedUser(request)
  if (!user?.id)
    return response.json({ message: 'Unauthenticated.' }, 401)

  let member: { role: string } | undefined

  try {
    member = await db
      .selectFrom('team_members')
      .where('team_id', '=', teamId)
      .where('user_id', '=', Number(user.id))
      .where('status', '=', 'active')
      .select(['role'])
      .executeTakeFirst() as { role: string } | undefined
  }
  catch (error) {
    return teamOperationalError(error, 'The team could not be checked.', 'refuseUnlessTeamManager')
  }

  if (!member)
    return response.json({ message: 'Team not found.' }, 404)
  if (!teamManagerRoles().includes(String(member.role)))
    return response.json({ message: `Only the team's ${teamManagerRoles().join(' and ')} members can manage its people.` }, 403)

  return null
}
