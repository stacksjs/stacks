import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import TeamPeopleIndexAction from '../Dashboard/Teams/TeamPeopleIndexAction'
import { refuseUnlessTeamManager } from './team-access'

/** Lists the team's members and pending invitations, for the team's own managers (`config.auth.teams.managers`). */
export default new Action({
  name: 'Team People',
  description: 'Lists the team\'s members and pending invitations when the requester manages the team.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    return await refuseUnlessTeamManager(request) ?? await TeamPeopleIndexAction.handle(request as never)
  },
})
