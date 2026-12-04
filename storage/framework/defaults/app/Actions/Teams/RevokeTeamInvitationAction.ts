import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import TeamInvitationDestroyAction from '../Dashboard/Teams/TeamInvitationDestroyAction'
import { refuseUnlessTeamManager } from './team-access'

/** Revokes a pending team invitation, for the team's own managers (`config.auth.teams.managers`). */
export default new Action({
  name: 'Revoke Team Invitation',
  description: 'Revokes a pending team invitation when the requester manages the team.',
  method: 'DELETE',
  apiResponse: true,

  async handle(request: RequestInstance) {
    return await refuseUnlessTeamManager(request) ?? await TeamInvitationDestroyAction.handle(request as never)
  },
})
