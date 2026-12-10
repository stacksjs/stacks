import { describe, expect, test } from 'bun:test'
import {
  changedRows,
  hashInvitationToken,
  invitationExpiresAt,
  invitationStatus,
  invitationUrl,
  normalizeInvitationEmail,
  normalizeInvitationRole,
  parsePositiveId,
  teamRecordTime,
} from './team-records'

describe('team records', () => {
  test('normalizes ids, email addresses, and assignable roles', () => {
    expect(parsePositiveId('42')).toBe(42)
    expect(parsePositiveId('0')).toBeNull()
    expect(parsePositiveId('4.2')).toBeNull()
    for (const value of [true, false, {}, [], Number.MAX_SAFE_INTEGER + 1]) expect(parsePositiveId(value)).toBeNull()
    expect(normalizeInvitationEmail('  Teammate@Example.COM ')).toBe('teammate@example.com')
    expect(normalizeInvitationEmail('not-an-email')).toBeNull()
    expect(normalizeInvitationRole(' ADMIN ')).toBe('admin')
    expect(normalizeInvitationRole('owner')).toBeNull()
  })

  test('normalizes update counts across supported database drivers', () => {
    expect(changedRows({ changes: 1 })).toBe(1)
    expect(changedRows({ affectedRows: 2 })).toBe(2)
    expect(changedRows([{ numUpdatedRows: 3n }])).toBe(3)
    expect(changedRows({ numDeletedRows: 4n })).toBe(4)
    expect(changedRows({ numInsertedRows: 5n })).toBe(5)
    expect(changedRows(null)).toBe(0)
  })

  test('hashes invitation bearers and builds an encoded acceptance URL', () => {
    expect(hashInvitationToken('invite-token')).toBe('f9e3c47d452a8fab2dc56ef07d766534cb2cd31c5f63de7107412acc65daa5b8')
    expect(invitationUrl('https://example.com/', 'a token')).toBe('https://example.com/team-invitations/a%20token')
  })

  test('derives expiry timestamps and expired display state deterministically', () => {
    const now = new Date('2026-07-30T12:00:00.000Z')
    expect(invitationExpiresAt(now, 7)).toBe('2026-08-06 12:00:00')
    expect(invitationStatus('pending', '2026-07-31 12:00:00', now)).toBe('pending')
    expect(invitationStatus('pending', '2026-07-29 12:00:00', now)).toBe('expired')
    expect(invitationStatus('accepted', '2026-07-29 12:00:00', now)).toBe('accepted')
  })

  // PostgreSQL returns a timestamp column as a Date, and `String(date)` is not
  // a date any parser reads back, so every invitation there was expired.
  test('reads an expiry the driver returned as a Date or with an offset', () => {
    const now = new Date('2026-07-30T12:00:00.000Z')
    expect(invitationStatus('pending', new Date('2026-07-31T12:00:00Z'), now)).toBe('pending')
    expect(invitationStatus('pending', new Date('2026-07-29T12:00:00Z'), now)).toBe('expired')
    expect(invitationStatus('pending', '2026-07-31 12:00:00+00', now)).toBe('pending')
    expect(invitationStatus('pending', null, now)).toBe('expired')
    expect(invitationStatus('pending', 'not a date', now)).toBe('expired')
    expect(teamRecordTime(new Date('2026-07-31T12:00:00Z'))).toBe('2026-07-31T12:00:00.000Z')
    expect(teamRecordTime('2026-07-31 12:00:00')).toBe('2026-07-31T12:00:00.000Z')
    expect(teamRecordTime(null)).toBeNull()
  })
})
