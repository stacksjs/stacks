import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { assignableTeamRoles, TEAM_OWNER_ROLE } from '@stacksjs/auth/team-roles'
import { confirmUserPassword } from '@stacksjs/auth/team-seats'
import { finishPasskeyConfirmation, PasskeyError } from '@stacksjs/auth'
import type { AuthenticationCredentialJSON } from '@stacksjs/ts-auth'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { db } from '@stacksjs/database/runtime'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { passkeyParty } from '../Auth/passkey-config'
import { changedRows, parsePositiveId, sqlTimestamp } from '../Dashboard/Teams/team-records'
import { announceTeamEvent } from './team-events'
import { TeamStateConflictError, teamOperationalError } from './team-response'

/**
 * Hand a team to another of its members (stacksjs/stacks#3590).
 *
 * Only the owner may, and only after re-authenticating with their password or,
 * when passkeys are enabled, a passkey (`ceremony` from
 * `POST /auth/passkeys/confirmation/options` plus the browser's `credential`):
 * a session left open on a shared machine must not be enough to give a team
 * away. The target
 * has to be an active member. The new owner and the outgoing one change places
 * in one transaction, so the team is never without an owner and never gains a
 * second one through this action; the outgoing owner stays on as an admin
 * or takes the target's previous role if the app has no admin role.
 */
export default new Action({
  name: 'Transfer Team Ownership',
  description: 'Makes another active member the owner of a team the requester owns, after a password or passkey confirmation.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance<{ user_id?: unknown, password?: unknown, ceremony?: unknown, credential?: unknown }>) {
    const teamId = parsePositiveId(request.getParam('id'))
    const input = request.all()
    const targetUserId = parsePositiveId(input.user_id)
    if (!teamId || !targetUserId)
      return response.json({ message: 'Name the team and the member to make its owner.' }, 422)

    const user = await authenticatedUser(request)
    if (!user?.id)
      return response.json({ message: 'Unauthenticated.' }, 401)
    const requesterId = Number(user.id)
    if (targetUserId === requesterId)
      return response.json({ message: 'You already own this team.' }, 422)

    let confirmed: boolean
    try {
      confirmed = await confirmRequester(requesterId, input)
    }
    catch (error) {
      return teamOperationalError(error, 'Your confirmation could not be checked.', 'TransferTeamOwnershipAction.confirm')
    }
    if (!confirmed)
      return response.json({ message: 'Confirm your password or passkey to transfer this team.' }, 403)

    let result: Response | string
    try {
      result = await db.transaction(async (rawTrx) => {
        const trx = rawTrx as unknown as typeof db
        const [requester, target] = await Promise.all([
          (trx as any).selectFrom('team_members').where('team_id', '=', teamId).where('user_id', '=', requesterId).where('status', '=', 'active').select(['id', 'role']).executeTakeFirst(),
          (trx as any).selectFrom('team_members').where('team_id', '=', teamId).where('user_id', '=', targetUserId).where('status', '=', 'active').select(['id', 'role']).executeTakeFirst(),
        ])
        if (requester?.role !== TEAM_OWNER_ROLE)
          return response.json({ message: 'Only the team owner can transfer it.' }, 403)
        if (!target)
          return response.json({ message: 'The new owner has to be an active member of the team.' }, 422)

        if (target.role === TEAM_OWNER_ROLE)
          return response.json({ message: 'That member already owns this team.' }, 409)

        const roles = assignableTeamRoles()
        const previousOwnerRole = roles.includes('admin') ? 'admin' : String(target.role)
        if (!roles.includes(previousOwnerRole))
          return response.json({ message: 'Choose a member with a configured non-owner role.' }, 422)

        const now = sqlTimestamp()
        const promoted = await (trx as any)
          .updateTable('team_members')
          .set({ role: TEAM_OWNER_ROLE, updated_at: now })
          .where('id', '=', Number(target.id))
          .where('status', '=', 'active')
          .where('role', '=', String(target.role))
          .executeTakeFirst()
        const demoted = await (trx as any)
          .updateTable('team_members')
          .set({ role: previousOwnerRole, updated_at: now })
          .where('id', '=', Number(requester.id))
          .where('status', '=', 'active')
          .where('role', '=', TEAM_OWNER_ROLE)
          .executeTakeFirst()
        if (changedRows(promoted) !== 1 || changedRows(demoted) !== 1)
          throw new TeamStateConflictError('The team changed while it was being transferred. Try again.')
        announceTeamEvent('team:ownership-transferred', {
          teamId,
          from: requesterId,
          to: targetUserId,
          previousOwnerRole,
        })
        return previousOwnerRole
      })
    }
    catch (error) {
      if (error instanceof TeamStateConflictError)
        return response.json({ message: error.message }, 409)
      return teamOperationalError(error, 'The team could not be transferred.', 'TransferTeamOwnershipAction', 500)
    }

    if (result instanceof Response)
      return result

    await logActivity({
      type: 'team.ownership_transferred',
      description: 'Transferred ownership of the team',
      subject: { type: 'Team', id: teamId },
      teamId,
      properties: { from_user_id: requesterId, to_user_id: targetUserId },
      changes: { owner: { from: requesterId, to: targetUserId } },
    })
    return { transferred: true, teamId, ownerId: targetUserId, previousOwnerRole: result }
  },
})

/**
 * A passkey assertion when the request carries one, otherwise the password.
 * A failed assertion is a refusal, never a fall-through to the password.
 */
async function confirmRequester(userId: number, input: { password?: unknown, ceremony?: unknown, credential?: unknown }): Promise<boolean> {
  if (input.ceremony === undefined && input.credential === undefined)
    return confirmUserPassword(userId, input.password)
  const party = passkeyParty()
  if (!party || !input.credential || typeof input.credential !== 'object')
    return false
  try {
    await finishPasskeyConfirmation(userId, input.ceremony, input.credential as AuthenticationCredentialJSON, party)
    return true
  }
  catch (error) {
    if (error instanceof PasskeyError)
      return false
    throw error
  }
}
