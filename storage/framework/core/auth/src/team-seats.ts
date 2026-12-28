import { db, parseSqlDateTime } from '@stacksjs/database/runtime'
import { verifyHash } from '@stacksjs/security'
import { teamsConfig } from './team-roles'

/**
 * Team seats and the re-authentication a sensitive team action asks for
 * (stacksjs/stacks#3590).
 */

/** How a team's seats are used: active members plus pending, unexpired invitations. */
export interface TeamSeatUsage {
  members: number
  pending: number
  used: number
  /** Null when the app sets no limit for this team. */
  limit: number | null
}

/** Raised when adding someone to a team would exceed its seat limit. */
export class TeamSeatLimitError extends Error {
  override readonly name = 'TeamSeatLimitError'
  readonly status = 402
  readonly usage: TeamSeatUsage

  constructor(usage: TeamSeatUsage) {
    super(`This team has no seats left: ${usage.used} of ${usage.limit} are taken, counting pending invitations. Remove a member or revoke an invitation, or upgrade the plan.`)
    this.usage = usage
  }
}

function timestampMs(value: unknown): number {
  return parseSqlDateTime(value)?.getTime() ?? Number.NaN
}

interface TeamSeatSelectBuilder {
  where: (column: string, op: string, value: unknown) => TeamSeatSelectBuilder
  select: (columns: string[]) => TeamSeatSelectBuilder
  execute: () => Promise<Array<Record<string, unknown>>>
  executeTakeFirst: () => Promise<Record<string, unknown> | undefined>
}

interface TeamSeatQueryConnection {
  selectFrom: (table: string) => TeamSeatSelectBuilder
}

/**
 * How many of a team's seats are taken, and its limit.
 *
 * `excludeInvitationId` leaves one pending invitation out of the count: the one
 * being accepted, whose seat becomes the new member's.
 */
export async function teamSeatUsage(teamId: number, connection: typeof db = db, options: { excludeInvitationId?: number } = {}): Promise<TeamSeatUsage> {
  const conn = connection as unknown as TeamSeatQueryConnection
  const [members, invitations] = await Promise.all([
    conn
      .selectFrom('team_members')
      .where('team_id', '=', teamId)
      .where('status', '=', 'active')
      .select(['id'])
      .execute(),
    conn
      .selectFrom('team_invitations')
      .where('team_id', '=', teamId)
      .where('status', '=', 'pending')
      .select(['id', 'expires_at'])
      .execute(),
  ])
  const now = Date.now()
  const pending = invitations.filter(invitation =>
    Number(invitation.id) !== options.excludeInvitationId
    && timestampMs(invitation.expires_at) > now,
  ).length
  const limit = await teamsConfig().seatLimit?.(teamId)
  return {
    members: members.length,
    pending,
    used: members.length + pending,
    limit: typeof limit === 'number' && Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : null,
  }
}

/**
 * Refuse, with a {@link TeamSeatLimitError}, a new member or invitation that
 * would take the team past `config.auth.teams.seatLimit`. Called by the
 * invite and accept actions inside their transactions.
 */
export async function assertTeamSeatAvailable(teamId: number, connection: typeof db = db, options: { excludeInvitationId?: number } = {}): Promise<TeamSeatUsage> {
  const usage = await teamSeatUsage(teamId, connection, options)
  if (usage.limit !== null && usage.used + 1 > usage.limit)
    throw new TeamSeatLimitError(usage)
  return usage
}

/**
 * Whether `password` is the user's current password: the re-authentication a
 * sensitive team action (an ownership transfer) asks for. False for a user
 * with no password (a social or passkey-only account).
 */
export async function confirmUserPassword(userId: number | string, password: unknown): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0)
    return false
  const { RateLimiter } = await import('./rate-limiter')
  const rlKey = `confirm-password:${userId}`
  if (await RateLimiter.isRateLimited(rlKey))
    return false

  const row = await (db.primary as unknown as TeamSeatQueryConnection)
    .selectFrom('users')
    .where('id', '=', userId)
    .select(['password'])
    .executeTakeFirst()
  const hash = typeof row?.password === 'string' ? row.password : ''
  const ok = hash ? await verifyHash(password, hash) : false
  if (!ok) {
    await RateLimiter.recordFailedAttempt(rlKey)
    return false
  }
  // Guesses sent together all pass the first check; enough wrong ones have
  // locked it by now.
  if (await RateLimiter.isRateLimited(rlKey))
    return false
  await RateLimiter.resetAttempts(rlKey)
  return true
}
