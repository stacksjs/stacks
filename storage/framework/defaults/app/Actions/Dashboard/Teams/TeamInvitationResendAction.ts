import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { assertTeamSeatAvailable, TeamSeatLimitError } from '@stacksjs/auth/team-seats'
import { db } from '@stacksjs/database/runtime'
import { isUniqueViolation, logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { raw } from 'bun-query-builder'
import { teamOperationalError } from '../../Teams/team-response'
import { deliverTeamInvitation } from './team-invitation-delivery'
import {
  changedRows,
  generateInvitationToken,
  hashInvitationToken,
  invitationExpiresAt,
  invitationStatus,
  parsePositiveId,
  sqlTimestamp,
} from './team-records'

export default new Action({
  name: 'Dashboard Team Invitation Resend',
  description: 'Rotates and redelivers a pending or expired team invitation.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const teamId = parsePositiveId(request.getParam('id'))
    const invitationId = parsePositiveId(request.getParam('invitationId'))
    if (!teamId || !invitationId)
      return response.json({ message: 'Invalid team or invitation id.' }, 400)

    const token = generateInvitationToken()
    const tokenHash = hashInvitationToken(token)
    const expiresAt = invitationExpiresAt()

    let invitation: {
      id: unknown
      email: unknown
      role: unknown
      status: unknown
      token_hash: unknown
      expires_at: unknown
      team_name: unknown
    } | undefined

    try {
      const txResult = await db.transaction(async (rawTrx) => {
        const trx = rawTrx as unknown as typeof db
        const invitation = await trx
          .selectFrom('team_invitations')
          .innerJoin('teams', 'teams.id', '=', 'team_invitations.team_id')
          .where('team_invitations.id', '=', invitationId)
          .where('team_invitations.team_id', '=', teamId)
          .select([
            'team_invitations.id as id',
            'team_invitations.email as email',
            'team_invitations.role as role',
            'team_invitations.status as status',
            'team_invitations.token_hash as token_hash',
            'team_invitations.expires_at as expires_at',
            'teams.name as team_name',
          ])
          .executeTakeFirst() as {
            id: unknown
            email: unknown
            role: unknown
            status: unknown
            token_hash: unknown
            expires_at: unknown
            team_name: unknown
          } | undefined

        if (!invitation)
          return { error: response.json({ message: 'Invitation not found.' }, 404) }
        if (!['pending', 'expired'].includes(String(invitation.status)))
          return { error: response.json({ message: 'Only pending or expired invitations can be resent.' }, 409) }

        const normalizedEmail = String(invitation.email).trim().toLowerCase()
        const usersQuery = trx.selectFrom('users') as unknown as {
          whereRaw: (expr: ReturnType<typeof raw>) => {
            select: (cols: readonly ['id']) => {
              executeTakeFirst: () => Promise<{ id: unknown } | undefined>
            }
          }
        }
        const existingUser = await usersQuery
          .whereRaw(raw`LOWER(email) = ${normalizedEmail}`)
          .select(['id'])
          .executeTakeFirst()
        if (existingUser) {
          const membership = await trx
            .selectFrom('team_members')
            .where('team_id', '=', teamId)
            .where('user_id', '=', Number(existingUser.id))
            .select(['id'])
            .executeTakeFirst()
          if (membership)
            return { error: response.json({ message: 'This person is already a member of the team.' }, 409) }
        }

        const effectiveStatus = invitationStatus(String(invitation.status), invitation.expires_at)
        if (effectiveStatus === 'expired')
          await assertTeamSeatAvailable(teamId, trx)

        const result = await trx
          .updateTable('team_invitations')
          .set({
            token_hash: tokenHash,
            pending_key: `${teamId}:${normalizedEmail}`,
            status: 'pending',
            delivery_status: 'pending',
            delivery_error: null,
            expires_at: expiresAt,
            delivered_at: null,
            updated_at: sqlTimestamp(),
          })
          .where('id', '=', invitationId)
          .where('team_id', '=', teamId)
          .where('token_hash', '=', String(invitation.token_hash))
          .executeTakeFirst()
        if (changedRows(result) !== 1)
          return { error: response.json({ message: 'The invitation changed before it could be resent.' }, 409) }

        return { invitation }
      })

      if ('error' in txResult && txResult.error)
        return txResult.error
      invitation = txResult.invitation
    }
    catch (error) {
      if (error instanceof TeamSeatLimitError)
        return response.json({ message: error.message, seats: error.usage }, 402)
      if (isUniqueViolation(error))
        return response.json({ message: 'Another pending invitation already exists for this email.' }, 409)
      return teamOperationalError(error, 'Invitation could not be refreshed.', 'TeamInvitationResendAction.update', 500)
    }

    if (!invitation)
      return response.json({ message: 'Invitation not found.' }, 404)

    try {
      await deliverTeamInvitation({
        id: invitationId,
        email: String(invitation.email),
        teamName: String(invitation.team_name),
        role: String(invitation.role),
        token,
        tokenHash,
      })
    }
    catch (error) {
      return teamOperationalError(error, 'The invitation was refreshed, but email delivery failed.', 'TeamInvitationResendAction.delivery', 502)
    }

    // The old link stops working once rotated; activity logging is non-fatal so
    // it never masks a successful resend or aborts email delivery.
    await logActivity({
      type: 'team.invitation_resent',
      description: `Resent the invitation for ${String(invitation.email)}`,
      subject: { type: 'TeamInvitation', id: invitationId },
      teamId,
      properties: { email: invitation.email, role: invitation.role },
    }).catch((error) => {
      console.warn('[dashboard/teams] Non-fatal activity log failure after resend:', error)
    })

    return {
      invitation: {
        id: invitationId,
        deliveryStatus: 'sent',
        expiresAt,
      },
    }
  },
})
