import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { clearActiveTeamCookie, getActiveTeamPreference } from '@stacksjs/auth'
import { TEAM_OWNER_ROLE } from '@stacksjs/auth/team-roles'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { db, lockRow } from '@stacksjs/database/runtime'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { announceTeamEvent } from './team-events'
import { syncTeamMemberCount } from './team-member-count'
import { changedRows, parsePositiveId } from '../Dashboard/Teams/team-records'
import { TeamStateConflictError, teamOperationalError } from './team-response'

/**
 * Leave a team (stacksjs/stacks#3590).
 *
 * Any member may, except the team's last owner, who has to transfer it first:
 * a team with no owner has nobody who can manage it. When the team left was
 * the one the workspace switcher pinned, the pin is cleared too.
 */
export default new Action({
  name: 'Leave Team',
  description: 'Removes the requester from a team, unless they are its last owner.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const teamId = parsePositiveId(request.getParam('id'))
    if (!teamId)
      return response.json({ message: 'Team not found.' }, 404)

    const user = await authenticatedUser(request)
    if (!user?.id)
      return response.json({ message: 'Unauthenticated.' }, 401)
    const userId = Number(user.id)

    let result: Response | null
    try {
      result = await db.transaction(async (rawTrx) => {
        const trx = rawTrx as unknown as typeof db
        if (!await lockRow(trx, 'teams', { id: teamId }))
          return response.json({ message: 'Team not found.' }, 404)
        const member = await trx
          .selectFrom('team_members')
          .where('team_id', '=', teamId)
          .where('user_id', '=', userId)
          .select(['id', 'role'])
          .executeTakeFirst()
        if (!member)
          return response.json({ message: 'You are not a member of that team.' }, 404)

        if (member.role === TEAM_OWNER_ROLE) {
          const owners = await trx
            .selectFrom('team_members')
            .where('team_id', '=', teamId)
            .where('role', '=', TEAM_OWNER_ROLE)
            .where('status', '=', 'active')
            .select(['id'])
            .execute() as unknown[]
          if (owners.length <= 1)
            return response.json({ message: 'Transfer the team to another member before leaving it.' }, 409)
        }

        const deleted = await trx
          .deleteFrom('team_members')
          .where('id', '=', Number(member.id))
          .executeTakeFirst()
        if (changedRows(deleted) !== 1)
          throw new TeamStateConflictError('Your membership changed before you could leave. Try again.')

        await syncTeamMemberCount(teamId, trx)
        announceTeamEvent('team:member-removed', {
          teamId,
          userId,
          role: String(member.role),
          removedBy: userId,
          by: userId,
          left: true,
        })
        return null
      })
    }
    catch (error) {
      if (error instanceof TeamStateConflictError)
        return response.json({ message: error.message }, 409)
      return teamOperationalError(error, 'You could not leave the team.', 'LeaveTeamAction', 500)
    }

    if (result)
      return result

    await logActivity({
      type: 'team.member_left',
      description: 'Left the team',
      subject: { type: 'Team', id: teamId },
      teamId,
      properties: { user_id: userId },
    })

    const headers: Record<string, string> = getActiveTeamPreference(request as unknown as Parameters<typeof getActiveTeamPreference>[0]) === teamId
      ? { 'Set-Cookie': clearActiveTeamCookie() }
      : {}
    return response.json({ left: true, teamId }, { headers })
  },
})
