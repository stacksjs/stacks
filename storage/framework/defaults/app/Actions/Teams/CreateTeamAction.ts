import type { StacksEvents } from '@stacksjs/events'
import type { RequestInstance } from '@stacksjs/types'
import { randomUUID } from 'node:crypto'
import { Action } from '@stacksjs/actions/runtime'
import { buildActiveTeamCookie } from '@stacksjs/auth'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { TEAM_OWNER_ROLE } from '@stacksjs/auth/team-roles'
import { db, getDatabaseDialect, readCommittedTransactionOptions, sqlDateTime, sqlHelpers } from '@stacksjs/database/runtime'
import { isUniqueViolation } from '@stacksjs/error-handling'
import { dispatch } from '@stacksjs/events'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { parsePositiveId } from '../Dashboard/Teams/team-records'
import { TeamStateConflictError, teamOperationalError } from './team-response'
import { TEAM_NAME_MAX_LENGTH, teamName } from './UpdateTeamAction'

export const TEAM_DESCRIPTION_MAX_LENGTH = 500

/** Optional team description: undefined when omitted, trimmed up to 500 chars, or null when invalid. */
export function teamDescription(value: unknown): string | null | undefined {
  if (value === undefined || value === null)
    return undefined

  if (typeof value !== 'string')
    return null

  const cleaned = value.trim()
  // eslint-disable-next-line no-control-regex
  if (cleaned.length > TEAM_DESCRIPTION_MAX_LENGTH || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F<>]/.test(cleaned))
    return null

  return cleaned
}

function shouldSwitchToCreatedTeam(value: unknown): boolean {
  return value !== false && value !== 'false' && value !== 0 && value !== '0'
}

/**
 * `POST /api/teams` `{ name, description?, switch? }`: create a new team and
 * assign the signed-in caller as its active `owner` in one transaction.
 *
 * Pins the created team in the `active_team` cookie unless `switch: false` is
 * passed, files `team.created` in the activity feed, and dispatches
 * `team:created` after the transaction commits (stacksjs/stacks#3765).
 */
export default new Action({
  name: 'CreateTeamAction',
  description: 'Create a new team and assign the caller as its active owner',
  method: 'POST',

  async handle(request: RequestInstance) {
    const user = await authenticatedUser(request)
    const userId = parsePositiveId(user?.id)
    if (!userId)
      return response.json({ message: 'Unauthenticated.' }, 401)

    const name = teamName(request.get('name'))
    if (!name) {
      const message = `A team name is 1 to ${TEAM_NAME_MAX_LENGTH} characters on one line.`
      return response.json({ message, errors: { name: [message] } }, 422)
    }

    const description = teamDescription(request.get('description'))
    if (description === null) {
      const message = `A team description must be at most ${TEAM_DESCRIPTION_MAX_LENGTH} characters.`
      return response.json({ message, errors: { description: [message] } }, 422)
    }

    const shouldSwitch = shouldSwitchToCreatedTeam(request.get('switch'))
    const now = sqlDateTime()
    const teamUuid = randomUUID()
    const membershipUuid = randomUUID()
    const sql = sqlHelpers(getDatabaseDialect())

    let createdTeam: Record<string, unknown> & { id: number }
    try {
      createdTeam = await db.transaction(async (trx) => {
        const values: Record<string, unknown> = {
          uuid: teamUuid,
          name,
          member_count: 1,
          status: 'active',
          created_at: now,
          updated_at: now,
        }
        if (description !== undefined)
          values.description = description

        await trx.insertInto('teams')
          .values(values as never)
          .execute()

        const teamRows = await trx.unsafe(
          `SELECT * FROM teams WHERE uuid = ${sql.param(1)} LIMIT 1`,
          [teamUuid],
        ) as unknown as Array<Record<string, unknown>>
        const teamRow = teamRows[0]
        const teamId = parsePositiveId(teamRow?.id)
        if (!teamRow || !teamId)
          throw new TeamStateConflictError('The team could not be created. Please try again.')

        await trx.insertInto('team_members')
          .values({
            uuid: membershipUuid,
            team_id: teamId,
            user_id: userId,
            role: TEAM_OWNER_ROLE,
            status: 'active',
            created_at: now,
            updated_at: now,
          } as never)
          .execute()

        // A trigger can skip an insert without raising a database error. Do not
        // commit an ownerless team unless the caller's active owner row exists.
        const owners = await trx.unsafe(
          `SELECT id FROM team_members WHERE uuid = ${sql.param(1)} AND team_id = ${sql.param(2)} AND user_id = ${sql.param(3)} AND role = ${sql.param(4)} AND status = 'active'`,
          [membershipUuid, teamId, userId, TEAM_OWNER_ROLE],
        ) as unknown as Array<{ id: unknown }>
        if (!owners.length)
          throw new TeamStateConflictError('The team could not be created. No changes were committed.')

        return { ...teamRow, id: teamId }
      }, readCommittedTransactionOptions())
    }
    catch (error) {
      if (error instanceof TeamStateConflictError)
        return response.json({ message: error.message }, 409)

      if (isUniqueViolation(error)) {
        const message = 'A team with that name already exists.'
        return response.json({ message, errors: { name: [message] } }, 409)
      }

      return teamOperationalError(error, 'The team could not be created.', 'CreateTeamAction')
    }

    const teamId = createdTeam.id

    await logActivity({
      type: 'team.created',
      description: `Created the team ${name}`,
      subject: { type: 'Team', id: teamId },
      teamId,
      properties: { name },
    })

    // The same event, with the same row, that creating through the model would send.
    try {
      const sent = dispatch('team:created', createdTeam as StacksEvents['team:created']) as unknown
      if (sent instanceof Promise)
        sent.catch(error => console.warn('[teams] A team:created listener failed:', error))
    }
    catch (error) {
      console.warn('[teams] A team:created listener failed:', error)
    }

    const body: Record<string, unknown> = {
      id: teamId,
      uuid: teamUuid,
      name,
      role: TEAM_OWNER_ROLE,
      current: shouldSwitch,
    }
    if (description !== undefined)
      body.description = description

    if (!shouldSwitch)
      return response.json(body, 201)

    const secure = request.headers.get('x-forwarded-proto') === 'https' || request.url.startsWith('https:')
    return response.json(body, {
      status: 201,
      headers: { 'Set-Cookie': buildActiveTeamCookie(teamId, { secure }) },
    })
  },
})
