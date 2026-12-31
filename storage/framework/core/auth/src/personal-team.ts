import type { DatabaseExecutor } from '@stacksjs/database/runtime'
import { randomUUID } from 'node:crypto'
import { getDatabaseDialect, sqlDateTime, sqlHelpers } from '@stacksjs/database/runtime'

/** The name a personal team is given: the user's name, else their address's local part. */
export function personalTeamName(name: string | null | undefined, email: string): string {
  const owner = (typeof name === 'string' && name.trim()) || email.split('@')[0] || email
  return `${owner}'s Team`
}

/**
 * A team of one for a user who has just registered, with them as its owner,
 * on the registration's own transaction: the user and their team exist
 * together or not at all (`config.auth.registration.personalTeams`). Used by
 * `register()` and by a sign-up through a social provider alike.
 *
 * Without it a new user belongs to no team, so every `team`-guarded route
 * refuses them with a 403 until somebody adds them to one
 * (stacksjs/stacks#3589).
 */
export async function createPersonalTeam(trx: DatabaseExecutor, userId: number, name: string | null | undefined, email: string): Promise<void> {
  const now = sqlDateTime()
  const teamUuid = randomUUID()
  await trx.insertInto('teams')
    .values({ uuid: teamUuid, name: personalTeamName(name, email), member_count: 1, status: 'active', created_at: now, updated_at: now })
    .execute()
  const sql = sqlHelpers(getDatabaseDialect())
  const rows = await trx.unsafe(`SELECT id FROM teams WHERE uuid = ${sql.param(1)} LIMIT 1`, [teamUuid]) as unknown as Array<{ id: unknown }>
  const teamId = rows[0]?.id
  if (teamId == null)
    throw new Error('Failed to retrieve the created personal team')

  const membershipUuid = randomUUID()
  await trx.insertInto('team_members')
    .values({ uuid: membershipUuid, team_id: Number(teamId), user_id: userId, role: 'owner', status: 'active', created_at: now, updated_at: now })
    .execute()
  // A trigger can skip an insert without raising a database error. Do not
  // commit the new user and team unless their active owner row exists.
  const owners = await trx.unsafe(
    `SELECT id FROM team_members WHERE uuid = ${sql.param(1)} AND team_id = ${sql.param(2)} AND user_id = ${sql.param(3)} AND role = 'owner' AND status = 'active'`,
    [membershipUuid, teamId, userId],
  )
  if (!owners.length)
    throw new Error('Failed to create the personal team owner membership')
}
