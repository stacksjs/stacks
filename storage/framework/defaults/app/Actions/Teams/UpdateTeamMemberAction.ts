import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import TeamMemberUpdateAction from '../Dashboard/Teams/TeamMemberUpdateAction'
import { refuseUnlessTeamManager } from './team-access'

/** Changes a team member's role or status, for the team's own managers (`config.auth.teams.managers`). */
export default new Action({
  name: 'Update Team Member',
  description: 'Changes a team member\'s role or status when the requester manages the team.',
  method: 'PATCH',
  apiResponse: true,

  async handle(request: RequestInstance) {
    return await refuseUnlessTeamManager(request) ?? await TeamMemberUpdateAction.handle(request as never)
  },
})
