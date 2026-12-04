import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import TeamInvitationResendAction from '../Dashboard/Teams/TeamInvitationResendAction'
import { refuseUnlessTeamManager } from './team-access'

/** Sends a pending team invitation again, for the team's own managers (`config.auth.teams.managers`). */
export default new Action({
  name: 'Resend Team Invitation',
  description: 'Sends a pending team invitation again when the requester manages the team.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    return await refuseUnlessTeamManager(request) ?? await TeamInvitationResendAction.handle(request as never)
  },
})
