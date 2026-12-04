import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import TeamInviteAction from '../Dashboard/Teams/TeamInviteAction'
import { refuseUnlessTeamManager } from './team-access'

/** Invites someone to the team by email, for the team's own managers (`config.auth.teams.managers`). */
export default new Action({
  name: 'Invite Team Member',
  description: 'Invites someone to the team by email when the requester manages the team.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    return await refuseUnlessTeamManager(request) ?? await TeamInviteAction.handle(request as never)
  },
})
