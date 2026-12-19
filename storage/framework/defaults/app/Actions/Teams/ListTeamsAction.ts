import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { getActiveTeamPreference, selectActiveTeam } from '@stacksjs/auth'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { teamOperationalError } from './team-response'

/**
 * `GET /api/me/teams`: the teams the signed-in user belongs to, with their role
 * in each, and which one is current (the same choice `team` middleware makes,
 * honouring the switcher's cookie). What a team switcher lists; switching is
 * `POST /api/teams/{id}/switch`.
 */
export default new Action({
  name: 'ListTeamsAction',
  description: 'List the signed-in user\'s teams',
  method: 'GET',

  async handle(request: RequestInstance) {
    const user = await authenticatedUser(request)
    if (!user?.id)
      return response.json({ message: 'Unauthenticated.' }, 401)
    try {
      const rows = await db.primary.selectFrom('team_members')
        .innerJoin('teams', 'teams.id', '=', 'team_members.team_id')
        .where('team_members.user_id', '=', Number(user.id))
        .where('team_members.status', '=', 'active')
        .select(['teams.id as id', 'teams.name as name', 'team_members.role as role'])
        .execute() as Array<{ id: number, name: string, role: string | null }>
      const current = selectActiveTeam({
        memberships: rows.map(row => ({ team_id: Number(row.id), role: row.role ?? 'viewer' })),
        activeTeamId: getActiveTeamPreference(request as never),
      })
      const data = rows
        .map(row => ({ id: Number(row.id), name: String(row.name), role: String(row.role ?? 'viewer'), current: Number(row.id) === current.teamId }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
      return { data, current: current.teamId }
    }
    catch (error) {
      return teamOperationalError(error, 'Your teams could not be loaded.', 'ListTeamsAction')
    }
  },
})
