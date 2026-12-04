import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import TeamMemberDestroyAction from '../Dashboard/Teams/TeamMemberDestroyAction'
import { refuseUnlessTeamManager } from './team-access'

/** Removes a member from the team, for the team's own managers (`config.auth.teams.managers`). */
export default new Action({
  name: 'Remove Team Member',
  description: 'Removes a member from the team when the requester manages the team.',
  method: 'DELETE',
  apiResponse: true,

  async handle(request: RequestInstance) {
    return await refuseUnlessTeamManager(request) ?? await TeamMemberDestroyAction.handle(request as never)
  },
})
