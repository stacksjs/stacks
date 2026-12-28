import type { RequestInstance } from '@stacksjs/types'
import { randomUUID } from 'node:crypto'
import { Action } from '@stacksjs/actions/runtime'
import { assertTeamSeatAvailable, TeamSeatLimitError } from '@stacksjs/auth/team-seats'
import { db } from '@stacksjs/database/runtime'
import { isUniqueViolation, logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { raw } from 'bun-query-builder'
import { TeamStateConflictError, teamOperationalError } from '../../Teams/team-response'
import { deliverTeamInvitation } from './team-invitation-delivery'
import {
  changedRows,
  generateInvitationToken,
  hashInvitationToken,
  invitationExpiresAt,
  invitationStatus,
  normalizeInvitationEmail,
  normalizeInvitationRole,
  parsePositiveId,
  sqlTimestamp,
} from './team-records'

interface InviteInput {
  email?: unknown
  role?: unknown
}

export default new Action({
  name: 'Dashboard Team Invite',
  description: 'Creates and delivers a single-use team invitation.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance<InviteInput>) {
    const teamId = parsePositiveId(request.getParam('id'))
    if (!teamId)
      return response.json({ message: 'Invalid team id.' }, 400)

    const input = request.all()
    const email = normalizeInvitationEmail(input.email)
    const role = normalizeInvitationRole(input.role ?? 'member')
    if (!email)
      return response.json({ message: 'Enter a valid email address.' }, 422)
    if (!role)
      return response.json({ message: 'Choose a valid invitation role.' }, 422)

    const token = generateInvitationToken()
    const tokenHash = hashInvitationToken(token)
    const pendingKey = `${teamId}:${email}`
    const expiresAt = invitationExpiresAt()
    let created: { id: number, teamName: string } | Response
    try {
      const requester = await request.user()
      const requesterId = Number(requester?.id)
      const invitedByUserId = Number.isSafeInteger(requesterId) && requesterId > 0
        ? requesterId
        : null

      created = await db.transaction(async (rawTrx) => {
        const trx = rawTrx as unknown as typeof db
        const team = await trx
          .selectFrom('teams')
          .where('id', '=', teamId)
          .select(['id', 'name'])
          .executeTakeFirst()
        if (!team)
          return response.json({ message: 'Team not found.' }, 404)

        const usersQuery = trx.selectFrom('users') as unknown as {
          whereRaw: (expr: ReturnType<typeof raw>) => {
            select: (cols: readonly ['id']) => {
              executeTakeFirst: () => Promise<{ id: unknown } | undefined>
            }
          }
        }
        const invitationsQuery = trx.selectFrom('team_invitations').where('team_id', '=', teamId) as unknown as {
          whereRaw: (expr: ReturnType<typeof raw>) => {
            where: (col: 'status', op: '=', val: 'pending') => {
              select: (cols: readonly ['id', 'expires_at', 'token_hash']) => {
                executeTakeFirst: () => Promise<{ id: unknown, expires_at: unknown, token_hash: unknown } | undefined>
              }
            }
          }
        }
        const [existingUser, pending] = await Promise.all([
          usersQuery
            .whereRaw(raw`LOWER(email) = ${email}`)
            .select(['id'])
            .executeTakeFirst(),
          invitationsQuery
            .whereRaw(raw`LOWER(email) = ${email}`)
            .where('status', '=', 'pending')
            .select(['id', 'expires_at', 'token_hash'])
            .executeTakeFirst(),
        ])
        if (existingUser) {
          const membership = await trx
            .selectFrom('team_members')
            .where('team_id', '=', teamId)
            .where('user_id', '=', Number(existingUser.id))
            .select(['id'])
            .executeTakeFirst()
          if (membership)
            return response.json({ message: 'This person is already a member of the team.' }, 409)
        }

        if (pending && invitationStatus('pending', pending.expires_at) === 'pending') {
          return response.json({ message: 'A pending invitation already exists. Resend or revoke it from the invitation list.' }, 409)
        }
        // A new invitation takes a seat until it is accepted or revoked, so it
        // is counted against the plan's limit now (stacksjs/stacks#3590). One
        // replacing an expired invitation for the same address takes that
        // address's seat again, which the count already leaves out.
        await assertTeamSeatAvailable(teamId, trx)

        if (pending) {
          const expired = await trx
            .updateTable('team_invitations')
            .set({ status: 'expired', pending_key: null, updated_at: sqlTimestamp() })
            .where('id', '=', Number(pending.id))
            .where('token_hash', '=', String(pending.token_hash))
            .where('status', '=', 'pending')
            .executeTakeFirst()
          if (changedRows(expired) !== 1)
            throw new TeamStateConflictError('The pending invitation changed before it could be replaced.')
        }

        await trx
          .insertInto('team_invitations')
          .values({
            team_id: teamId,
            email,
            role,
            token_hash: tokenHash,
            pending_key: pendingKey,
            invited_by_user_id: invitedByUserId,
            status: 'pending',
            delivery_status: 'pending',
            expires_at: expiresAt,
            uuid: randomUUID(),
          })
          .execute()

        const invitation = await trx
          .selectFrom('team_invitations')
          .where('token_hash', '=', tokenHash)
          .select(['id'])
          .executeTakeFirst()
        if (!invitation)
          throw new Error('The inserted invitation could not be resolved by its token hash.')

        return { id: Number(invitation.id), teamName: String(team.name) }
      })
    }
    catch (error) {
      if (error instanceof TeamStateConflictError)
        return response.json({ message: error.message }, 409)
      if (error instanceof TeamSeatLimitError)
        return response.json({ message: error.message, seats: error.usage }, 402)
      if (isUniqueViolation(error))
        return response.json({ message: 'A pending invitation already exists. Resend or revoke it from the invitation list.' }, 409)
      return teamOperationalError(error, 'The invitation could not be created.', 'TeamInviteAction.create', 500)
    }

    if (created instanceof Response)
      return created

    try {
      await deliverTeamInvitation({
        id: created.id,
        email,
        teamName: created.teamName,
        role,
        token,
        tokenHash,
      })
    }
    catch (error) {
      return teamOperationalError(error, 'Invitation created, but email delivery failed. You can retry it from the invitation list.', 'TeamInviteAction.delivery', 502)
    }

    await logActivity({
      type: 'team.member_invited',
      description: `Invited ${email} as ${role}`,
      subject: { type: 'TeamInvitation', id: created.id },
      teamId,
      properties: { email, role },
    }).catch((error) => {
      console.warn('[dashboard/teams] Non-fatal activity log failure after invite:', error)
    })

    return response.json({
      invitation: {
        id: created.id,
        email,
        role,
        status: 'pending',
        deliveryStatus: 'sent',
        expiresAt,
      },
    }, 201)
  },
})
