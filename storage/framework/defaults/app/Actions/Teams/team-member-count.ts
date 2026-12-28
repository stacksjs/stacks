import type { DatabaseExecutor } from '@stacksjs/database/runtime'
import { lockRow } from '@stacksjs/database/runtime'
import { syncTeamMemberCount as syncCount } from '../Dashboard/Teams/team-member-count'
import { TeamStateConflictError } from './team-response'

/** The caller holds the team lock until both the membership and count are saved. */
export async function syncTeamMemberCount(teamId: number, trx: DatabaseExecutor): Promise<void> {
  const expected = await syncCount(teamId, trx)
  const team = await lockRow(trx, 'teams', { id: teamId })
  if (team?.member_count == null || Number(team.member_count) !== expected)
    throw new TeamStateConflictError('The team member count could not be saved. Try again.')
}
