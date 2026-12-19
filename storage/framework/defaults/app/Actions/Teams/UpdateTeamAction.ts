import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, lockRow } from '@stacksjs/database/runtime'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { parsePositiveId, sqlTimestamp } from '../Dashboard/Teams/team-records'
import { refuseUnlessTeamManager } from './team-access'
import { TeamStateConflictError, teamOperationalError } from './team-response'

export const TEAM_NAME_MAX_LENGTH = 100

/** A team name as kept: trimmed, one line, 1 to 100 characters. Null when it is not one. */
export function teamName(value: unknown): string | null {
  if (typeof value !== 'string')
    return null
  const name = value.trim().replace(/\s+/g, ' ')
  // eslint-disable-next-line no-control-regex
  if (name.length === 0 || name.length > TEAM_NAME_MAX_LENGTH || /[\u0000-\u001F\u007F<>]/.test(name))
    return null
  return name
}

/** `PATCH /api/teams/{id}` `{ name }`: rename the team. Its owners and managers only. */
export default new Action({
  name: 'UpdateTeamAction',
  description: 'Rename a team',
  method: 'PATCH',

  async handle(request: RequestInstance) {
    const refusal = await refuseUnlessTeamManager(request)
    if (refusal)
      return refusal
    const teamId = parsePositiveId(request.getParam('id'))!
    const name = teamName(request.get('name'))
    if (!name)
      return response.json({ message: `A team name is 1 to ${TEAM_NAME_MAX_LENGTH} characters on one line.`, errors: { name: [`A team name is 1 to ${TEAM_NAME_MAX_LENGTH} characters on one line.`] } }, 422)
    try {
      const before = await db.transaction(async (trx) => {
        const current = await lockRow(trx, 'teams', { id: teamId })
        if (!current || current.name === name)
          return current

        await trx.updateTable('teams')
          .set({ name, updated_at: sqlTimestamp() } as never)
          .where('id', '=', teamId)
          .execute()
        const saved = await lockRow(trx, 'teams', { id: teamId })
        if (saved?.name !== name)
          throw new TeamStateConflictError('The team could not be renamed. Refresh it and try again.')
        return current
      })
      if (!before)
        return response.json({ message: 'Team not found.' }, 404)
      if (before.name !== name) {
        await logActivity({
          type: 'team.renamed',
          description: 'Renamed the team',
          subject: { type: 'Team', id: teamId },
          teamId,
          changes: { name: { from: before.name ?? null, to: name } },
        })
      }
      return { id: teamId, name }
    }
    catch (error) {
      if (error instanceof TeamStateConflictError)
        return response.json({ message: error.message }, 409)
      return teamOperationalError(error, 'The team could not be renamed.', 'UpdateTeamAction')
    }
  },
})
