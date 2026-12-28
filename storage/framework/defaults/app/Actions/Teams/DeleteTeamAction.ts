import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { TEAM_OWNER_ROLE } from '@stacksjs/auth/team-roles'
import { confirmUserPassword } from '@stacksjs/auth/team-seats'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { clearActiveTeamCookie, getActiveTeamPreference } from '@stacksjs/auth'
import { config } from '@stacksjs/config'
import { db, lockRow, readCommittedTransactionOptions } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import type { StacksEvents } from '@stacksjs/events'
import { dispatch } from '@stacksjs/events'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { changedRows, parsePositiveId } from '../Dashboard/Teams/team-records'
import { deleteTeamReferences } from './delete-team-references'
import { TeamStateConflictError, teamOperationalError } from './team-response'

class TeamReferencesRemain extends Error {
  constructor(readonly tables: string[]) {
    super(`The team still has rows in ${tables.join(', ')}. Remove these references in config.auth.teams.beforeDelete.`)
  }
}

/**
 * `DELETE /api/teams/{id}` `{ name, password }`: delete a team for good. Only
 * its owner, who confirms their password and types the team's name.
 *
 * `config.auth.teams.beforeDelete` runs first, so the application revokes
 * what it keeps for the team (API keys, webhooks) or refuses; then the team's
 * invitations, memberships and row are removed together. The activity entry
 * keeps the team's id and name.
 */
export default new Action({
  name: 'DeleteTeamAction',
  description: 'Delete a team',
  method: 'DELETE',

  async handle(request: RequestInstance) {
    const teamId = parsePositiveId(request.getParam('id'))
    if (!teamId)
      return response.json({ message: 'Team not found.' }, 404)
    const user = await authenticatedUser(request)
    if (!user?.id)
      return response.json({ message: 'Unauthenticated.' }, 401)
    const userId = Number(user.id)

    let team: Record<string, unknown> & { name?: string } | undefined
    try {
      const member = await db.selectFrom('team_members').where('team_id', '=', teamId).where('user_id', '=', userId).where('status', '=', 'active').select(['role']).executeTakeFirst() as { role?: string } | undefined
      if (!member)
        return response.json({ message: 'Team not found.' }, 404)
      if (member.role !== TEAM_OWNER_ROLE)
        return response.json({ message: 'Only the team owner can delete it.' }, 403)
      team = await db.selectFrom('teams').where('id', '=', teamId).selectAll().executeTakeFirst() as Record<string, unknown> & { name?: string } | undefined
    }
    catch (error) {
      return teamOperationalError(error, 'The team could not be checked.', 'DeleteTeamAction.check')
    }
    if (!team)
      return response.json({ message: 'Team not found.' }, 404)
    const confirmName = request.get('name')
    if (typeof confirmName !== 'string' || confirmName.trim() !== String(team.name).trim())
      return response.json({ message: 'Type the team\'s name to confirm.', errors: { name: ['Type the team\'s name to confirm.'] } }, 422)
    if (!await confirmUserPassword(userId, request.get('password')))
      return response.json({ message: 'Confirm your password to delete this team.' }, 403)

    const beforeDelete = (config.auth?.teams as { beforeDelete?: (teamId: number) => void | Promise<void> } | undefined)?.beforeDelete
    try {
      if (beforeDelete)
        await beforeDelete(teamId)
    }
    catch (error) {
      if (error instanceof HttpError)
        return Response.json({ message: error.message }, { status: error.status })
      throw error
    }

    try {
      await db.transaction(async () => {
        const current = await lockRow(db, 'teams', { id: teamId })
        if (!current || current.name !== team?.name)
          throw new TeamStateConflictError('The team changed before it could be deleted. Confirm its name again.')
        const owner = await lockRow(db, 'team_members', { team_id: teamId, user_id: userId, status: 'active' })
        if (owner?.role !== TEAM_OWNER_ROLE)
          throw new TeamStateConflictError('Team ownership changed before the team could be deleted.')
        // The team's own invitations and memberships go first: an app that
        // defines TeamMember or TeamInvitation itself owns those tables, so
        // the reference check below would otherwise count them as blockers.
        // A refusal rolls these back with the rest of the transaction.
        for (const table of ['team_invitations', 'team_members'] as const) {
          await db.deleteFrom(table).where('team_id', '=', teamId).execute()
          const leftover = await db.selectFrom(table).where('team_id', '=', teamId).select(['id']).executeTakeFirst()
          if (leftover)
            throw new TeamStateConflictError('Team memberships and invitations could not be cleared. No changes were committed.')
        }
        const remaining = await deleteTeamReferences(teamId)
        if (remaining.length)
          throw new TeamReferencesRemain(remaining)
        const deleted = await db.deleteFrom('teams').where('id', '=', teamId).executeTakeFirst()
        if (changedRows(deleted) !== 1)
          throw new TeamStateConflictError('The team could not be removed. No changes were committed.')
      }, readCommittedTransactionOptions())
    }
    catch (error) {
      if (error instanceof TeamStateConflictError)
        return response.json({ message: error.message }, 409)
      if (error instanceof TeamReferencesRemain)
        return Response.json({ message: error.message, tables: error.tables }, { status: 409 })
      return teamOperationalError(error, 'The team could not be deleted.', 'DeleteTeamAction', 500)
    }

    await logActivity({ type: 'team.deleted', description: `Deleted the team ${team.name}`, subject: { type: 'Team', id: teamId }, teamId, properties: { name: team.name } })
    // The same event, with the same row, that deleting through the model would send.
    dispatch('team:deleted', team as StacksEvents['team:deleted'])
    const pinned = getActiveTeamPreference(request as never)
    if (pinned !== null && pinned !== teamId)
      return response.json({ deleted: true, teamId })
    const secure = request.headers.get('x-forwarded-proto') === 'https' || request.url.startsWith('https:')
    return response.json({ deleted: true, teamId }, { headers: { 'Set-Cookie': clearActiveTeamCookie({ secure }) } })
  },
})
