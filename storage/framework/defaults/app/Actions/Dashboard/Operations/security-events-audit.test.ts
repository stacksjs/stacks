import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { filterAndPaginateAuditEntries, normalizeModelAuditRow, normalizeSecurityEventRow } from './AppAuditIndexAction'

// The dashboard lists security events (stacksjs/stacks#3608) beside model and
// auth audits. Stored times carry no offset and mean UTC; a server whose clock
// is set elsewhere must not shift them, so the tests run in Manila time.
//
// `bun test` runs in UTC with TZ unset, and deleting TZ does not bring UTC
// back: the last zone set stays for every later file in the process. So the
// zone itself is put back, not the variable.
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
beforeAll(() => {
  process.env.TZ = 'Asia/Manila'
})
afterAll(() => {
  process.env.TZ = zone
})

const refused = {
  id: '6f1c2a4e-0000-4000-8000-000000000001',
  event: 'user:login-failed',
  user_id: '1',
  actor_id: null,
  ip_address: '203.0.113.7',
  user_agent: 'Fixture/1.0',
  request_id: 'req-3608',
  details: '{"email":"ada@example.com","reason":"invalid-credentials","password":"typed"}',
  created_at: '2026-12-08 20:13:39.123',
  chain_seq: 4,
  chain_hash: 'abc',
}

describe('security events in the application audit trail', () => {
  it('lists a security event with where it came from, at the time it happened', () => {
    expect(normalizeSecurityEventRow(refused)).toEqual({
      id: 'security:6f1c2a4e-0000-4000-8000-000000000001',
      source: 'security',
      event: 'user:login-failed',
      model: 'User',
      targetId: '1',
      actorId: null,
      subjectId: null,
      occurredAt: '2026-12-08T20:13:39.123Z',
      oldValues: null,
      newValues: null,
      // Whatever a payload carries, a secret is not shown.
      details: { email: 'ada@example.com', reason: 'invalid-credentials', password: '[REDACTED]' },
      ipAddress: '203.0.113.7',
      userAgent: 'Fixture/1.0',
      requestId: 'req-3608',
      chainSeq: 4,
      chainHash: 'abc',
    })
  })

  it('lists an event about no account, such as a sign-in for an unknown address', () => {
    const entry = normalizeSecurityEventRow({ ...refused, user_id: null, details: '{"email":"nobody@example.com","reason":"invalid-credentials"}' })
    expect([entry.targetId, entry.actorId]).toEqual(['', null])
  })

  it('filters to security events, and finds every one from an address', () => {
    const model = normalizeModelAuditRow({ id: 10, auditable_type: 'User', auditable_id: 1, event: 'updated', user_id: 1, created_at: '2026-12-08 20:00:00' })
    const signedIn = normalizeSecurityEventRow({ ...refused, id: 'b', event: 'user:logged-in', actor_id: '1', ip_address: '198.51.100.4', created_at: '2026-12-08 21:00:00' })
    const entries = [model, normalizeSecurityEventRow(refused), signedIn]

    const security = filterAndPaginateAuditEntries(entries, { source: 'security' })
    expect(security.entries.map(entry => entry.event)).toEqual(['user:logged-in', 'user:login-failed'])
    expect(filterAndPaginateAuditEntries(entries, { q: '203.0.113.7' }).entries.map(entry => entry.id)).toEqual([`security:${refused.id}`])
  })

  it('reads a model audit time as UTC too', () => {
    const entry = normalizeModelAuditRow({ id: 10, auditable_type: 'User', auditable_id: 1, event: 'updated', created_at: '2026-12-04 10:00:00' })
    expect(entry.occurredAt).toBe('2026-12-04T10:00:00.000Z')
  })
})

describe('the application audit trail endpoint', () => {
  it('lists security events beside the other audits, and counts them', async () => {
    // `mock.module` is process-wide: capture the real module and put it back.
    const realRuntime = { ...await import('@stacksjs/database/runtime') }
    const tables: Record<string, Array<Record<string, unknown>>> = {
      model_audits: [{ id: 10, auditable_type: 'User', auditable_id: 1, event: 'updated', user_id: 1, created_at: '2026-12-08 20:00:00' }],
      auth_privileged_audits: [],
      security_events: [refused],
    }
    mock.module('@stacksjs/database/runtime', () => ({
      ...realRuntime,
      tableExists: async () => true,
      verifyAuditChains: async () => [],
      db: { unsafe: (sql: string) => ({ execute: async () => tables[/FROM (\w+)/.exec(sql)?.[1] ?? ''] ?? [] }) },
    }))
    try {
      const action = (await import('./AppAuditIndexAction')).default as unknown as { handle: (request: unknown) => Promise<Response> }
      const request = (query: Record<string, string>) => ({ get: (key: string, fallback?: unknown) => query[key] ?? fallback })

      const all = await (await action.handle(request({}))).json() as { summary: Record<string, unknown>, entries: Array<{ source: string }> }
      expect(all.summary).toMatchObject({ total: 2, modelCount: 1, authCount: 0, securityCount: 1 })
      expect(all.entries.map(entry => entry.source)).toEqual(['security', 'model'])

      const security = await (await action.handle(request({ source: 'security' }))).json() as { entries: Array<{ event: string, ipAddress: string }> }
      expect(security.entries.map(entry => [entry.event, entry.ipAddress])).toEqual([['user:login-failed', '203.0.113.7']])
    }
    finally {
      mock.module('@stacksjs/database/runtime', () => realRuntime)
    }
  })
})

describe('the command palette', () => {
  it('finds the audit trail by its security events', () => {
    const palette = readFileSync(new URL('../../../../resources/components/Dashboard/GlobalSearch.stx', import.meta.url), 'utf8')
    const entry = palette.split('\n').find(line => line.includes("id: 'action-audit-trail'")) ?? ''
    expect(entry).toContain('security_events chains')
    for (const word of ['sign-in', 'sign in', 'login', 'security events'])
      expect(entry).toContain(`'${word}'`)
  })
})
