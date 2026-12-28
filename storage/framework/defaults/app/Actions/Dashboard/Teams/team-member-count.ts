import type { DatabaseExecutor } from '@stacksjs/database/runtime'
import { db, sql } from '@stacksjs/database/runtime'
import { sqlTimestamp } from './team-records'

export async function syncTeamMemberCount(teamId: number, connection: DatabaseExecutor = db): Promise<number> {
  const row = await connection
    .selectFrom('team_members')
    .where('team_id', '=', teamId)
    .where('status', '=', 'active')
    .select(sql`count(*) as count`)
    .executeTakeFirst() as { count?: unknown } | undefined
  const count = Number(row?.count || 0)
  if (!Number.isSafeInteger(count) || count < 0)
    throw new TypeError('Team member count must be a non-negative integer.')

  await connection
    .updateTable('teams')
    .set({ member_count: count, updated_at: sqlTimestamp() })
    .where('id', '=', teamId)
    .execute()

  return count
}
