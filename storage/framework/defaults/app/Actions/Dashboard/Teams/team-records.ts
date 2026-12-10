import { assignableTeamRoles } from '@stacksjs/auth/team-roles'
import { parseSqlDateTime } from '@stacksjs/database/runtime'
import { positiveIdOrNull } from '@stacksjs/validation/input'
import { createHash, randomBytes } from 'node:crypto'

/** A team role: one of `config.auth.teams.roles` (stacksjs/stacks#3590). */
export type TeamMemberRole = string
/** A role an invitation or a role change may grant: any configured role but owner. */
export type TeamInvitationRole = string

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function parsePositiveId(value: unknown): number | null {
  return positiveIdOrNull(value)
}

export function changedRows(result: unknown): number {
  const row = Array.isArray(result) ? result[0] : result
  if (!row || typeof row !== 'object')
    return 0

  const record = row as Record<string, unknown>
  return Number(
    record.changes
    ?? record.affectedRows
    ?? record.numAffectedRows
    ?? record.numUpdatedRows
    ?? record.numDeletedRows
    ?? record.numInsertedRows
    ?? 0,
  )
}

export function normalizeInvitationEmail(value: unknown): string | null {
  if (typeof value !== 'string')
    return null

  const email = value.trim().toLowerCase()
  return email.length <= 320 && EMAIL_RE.test(email) ? email : null
}

export function normalizeInvitationRole(value: unknown): TeamInvitationRole | null {
  if (typeof value !== 'string')
    return null

  const role = value.trim().toLowerCase()
  return assignableTeamRoles().includes(role) ? role : null
}

export function generateInvitationToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function sqlTimestamp(value: Date = new Date()): string {
  return value.toISOString().slice(0, 19).replace('T', ' ')
}

export function invitationExpiresAt(now: Date = new Date(), days = 7): string {
  return sqlTimestamp(new Date(now.getTime() + days * 24 * 60 * 60 * 1000))
}

export function invitationStatus(status: unknown, expiresAt: unknown, now: Date = new Date()): string {
  const value = String(status || 'pending')
  if (value !== 'pending')
    return value

  // `sqlTimestamp` writes UTC without a timezone suffix, and PostgreSQL hands
  // the column back as a Date: parseSqlDateTime reads both as UTC. Reading the
  // Date as `String(date)` made every invitation on PostgreSQL expired.
  const expires = parseSqlDateTime(expiresAt)
  return expires && expires.getTime() > now.getTime()
    ? value
    : 'expired'
}

/**
 * A team record's timestamp for an API answer: ISO 8601 in UTC, whether the
 * driver returned text (SQLite, MySQL) or a Date (PostgreSQL), or null.
 */
export function teamRecordTime(value: unknown): string | null {
  return parseSqlDateTime(value)?.toISOString() ?? null
}

export function invitationUrl(baseUrl: string, token: string): string {
  const normalizedBase = baseUrl.trim().replace(/\/$/, '')
  return `${normalizedBase}/team-invitations/${encodeURIComponent(token)}`
}
