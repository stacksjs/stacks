import type { RequestInstance } from '@stacksjs/types'
import { randomUUID } from 'node:crypto'
import { Action } from '@stacksjs/actions/runtime'
import { resolveAuthenticatedUser } from '@stacksjs/auth'
import { assertTeamSeatAvailable, TeamSeatLimitError } from '@stacksjs/auth/team-seats'
import { db, lockRow } from '@stacksjs/database/runtime'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import {
  changedRows,
  generateInvitationToken,
  hashInvitationToken,
  invitationStatus,
  normalizeInvitationEmail,
  sqlTimestamp,
} from '../Dashboard/Teams/team-records'
import { announceTeamEvent } from './team-events'
import { syncTeamMemberCount } from './team-member-count'
import { TeamStateConflictError, teamOperationalError } from './team-response'

export default new Action({
  name: 'Accept Team Invitation',
  description: 'Accepts a team invitation for its authenticated email recipient.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const token = String(request.getParam('token') || '')
    if (!token || token.length > 200)
      return response.json({ message: 'Invitation not found.' }, 404)

    let authenticated
    try {
      authenticated = await resolveAuthenticatedUser(request as unknown as Parameters<typeof resolveAuthenticatedUser>[0])
    }
    catch (error) {
      return teamOperationalError(error, 'Authentication could not be verified.', 'AcceptInvitationAction.auth')
    }
    if (!authenticated?.id)
      return response.json({ message: 'Sign in to accept this invitation.' }, 401)

    const tokenHash = hashInvitationToken(token)
    let user
    let invitation
    try {
      [user, invitation] = await Promise.all([
        db
          .selectFrom('users')
          .where('id', '=', authenticated.id)
          .select(['id', 'email'])
          .executeTakeFirst(),
        db
          .selectFrom('team_invitations')
          .where('token_hash', '=', tokenHash)
          .select(['id', 'team_id', 'email', 'role', 'status', 'expires_at', 'invited_by_user_id'])
          .executeTakeFirst(),
      ])
    }
    catch (error) {
      return teamOperationalError(error, 'Invitation acceptance could not be prepared.', 'AcceptInvitationAction.lookup')
    }
    if (!user)
      return response.json({ message: 'Authenticated user not found.' }, 401)
    if (!invitation)
      return response.json({ message: 'Invitation not found.' }, 404)

    const status = invitationStatus(invitation.status, invitation.expires_at)
    if (status !== 'pending')
      return response.json({ message: status === 'expired' ? 'This invitation has expired.' : 'This invitation is no longer available.' }, 409)

    const invitedEmail = normalizeInvitationEmail(invitation.email)
    const userEmail = normalizeInvitationEmail(user.email)
    if (!invitedEmail || invitedEmail !== userEmail)
      return response.json({ message: 'Sign in with the email address that received this invitation.' }, 403)

    const teamId = Number(invitation.team_id)
    const userId = Number(user.id)
    const now = sqlTimestamp()

    let accepted
    try {
      accepted = await db.transaction(async (rawTrx) => {
        const trx = rawTrx as unknown as typeof db
        if (!await lockRow(trx, 'teams', { id: teamId }))
          return null

        const claim = await trx
          .updateTable('team_invitations')
          .set({
            status: 'accepted',
            token_hash: hashInvitationToken(generateInvitationToken()),
            pending_key: null,
            accepted_by_user_id: userId,
            accepted_at: now,
            updated_at: now,
          })
          .where('id', '=', Number(invitation.id))
          .where('token_hash', '=', tokenHash)
          .where('status', '=', 'pending')
          .executeTakeFirst()

        if (changedRows(claim) !== 1)
          throw new TeamStateConflictError('This invitation is no longer available.')

        const existing = await lockRow(trx, 'team_members', { team_id: teamId, user_id: userId })
        if (existing && existing.status !== 'active')
          throw new TeamStateConflictError('Your membership is inactive. Contact the team manager.')

        if (!existing) {
          // The invitation held a seat; the new member takes it over. The
          // check still runs, without this invitation, in case the limit was
          // lowered after it was sent (stacksjs/stacks#3590).
          await assertTeamSeatAvailable(teamId, trx, { excludeInvitationId: Number(invitation.id) })
          await trx
            .insertInto('team_members')
            .values({
              team_id: teamId,
              user_id: userId,
              role: String(invitation.role),
              status: 'active',
              created_at: now,
              uuid: randomUUID(),
            })
            .execute()
          const joined = await lockRow(trx, 'team_members', { team_id: teamId, user_id: userId })
          if (joined?.status !== 'active')
            throw new TeamStateConflictError('Your membership could not be saved. Try again.')
        }

        await syncTeamMemberCount(teamId, trx)
        const saved = await lockRow(trx, 'team_invitations', { id: Number(invitation.id), team_id: teamId })
        if (saved?.status !== 'accepted' || Number(saved.accepted_by_user_id) !== userId || saved.pending_key != null)
          throw new TeamStateConflictError('The invitation could not be marked accepted. Try again.')
        if (!existing) {
          const rawInvitedBy = invitation.invited_by_user_id
          const parsedInvitedBy = rawInvitedBy !== null && rawInvitedBy !== undefined ? Number(rawInvitedBy) : Number.NaN
          announceTeamEvent('team:invitation-accepted', {
            teamId,
            invitationId: Number(invitation.id),
            userId,
            email: invitedEmail,
            role: String(invitation.role),
            invitedBy: Number.isSafeInteger(parsedInvitedBy) && parsedInvitedBy > 0 ? parsedInvitedBy : null,
          })
        }
        return { alreadyMember: Boolean(existing) }
      })
    }
    catch (error) {
      if (error instanceof TeamStateConflictError)
        return response.json({ message: error.message }, 409)
      if (error instanceof TeamSeatLimitError)
        return response.json({ message: error.message, seats: error.usage }, 402)
      return teamOperationalError(error, 'The invitation could not be accepted.', 'AcceptInvitationAction.accept', 500)
    }

    if (!accepted)
      return response.json({ message: 'This invitation is no longer available.' }, 409)

    if (!accepted.alreadyMember) {
      await logActivity({
        type: 'team.member_joined',
        description: `Joined the team as ${String(invitation.role)}`,
        subject: { type: 'TeamInvitation', id: Number(invitation.id) },
        teamId,
        properties: { user_id: userId, role: invitation.role },
      })
    }

    return {
      accepted: true,
      alreadyMember: accepted.alreadyMember,
      teamId,
    }
  },
})
