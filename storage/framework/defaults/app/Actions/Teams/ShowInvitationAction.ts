import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { hashInvitationToken, invitationStatus, teamRecordTime } from '../Dashboard/Teams/team-records'
import { teamOperationalError } from './team-response'

export default new Action({
  name: 'Show Team Invitation',
  description: 'Returns the public details needed to accept a bearer-token invitation.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const token = String(request.getParam('token') || '')
    if (!token || token.length > 200)
      return response.json({ message: 'Invitation not found.' }, 404)

    let invitation
    try {
      invitation = await db
        .selectFrom('team_invitations')
        .innerJoin('teams', 'teams.id', '=', 'team_invitations.team_id')
        .where('team_invitations.token_hash', '=', hashInvitationToken(token))
        .select([
          'team_invitations.id as id',
          'team_invitations.team_id as team_id',
          'team_invitations.email as email',
          'team_invitations.role as role',
          'team_invitations.status as status',
          'team_invitations.expires_at as expires_at',
          'teams.name as team_name',
        ])
        .executeTakeFirst() as {
        id: number
        team_id: number
        email: string
        role: string
        status: string
        expires_at: string | null
        team_name: string
      } | undefined
    }
    catch (error) {
      return teamOperationalError(error, 'Invitation details could not be loaded.', 'ShowInvitationAction')
    }
    if (!invitation)
      return response.json({ message: 'Invitation not found.' }, 404)

    return {
      invitation: {
        teamId: Number(invitation.team_id),
        teamName: String(invitation.team_name),
        email: String(invitation.email),
        role: String(invitation.role),
        status: invitationStatus(invitation.status, invitation.expires_at),
        expiresAt: teamRecordTime(invitation.expires_at),
      },
    }
  },
})
