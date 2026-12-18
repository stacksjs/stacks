import { describe, expect, it } from 'bun:test'
import {
  assertSafeSqlIdentifier,
  buildSafeContentDisposition,
  combineShares,
  createBulkheadLimiter,
  createKeyTransparencyLog,
  evaluateAbacPolicy,
  resolveSafeOrderBy,
  resolveSafePagination,
  splitSecret,
  validateSafeRedirectUrl,
} from '../src/index'

describe('Wave 15 Stacks Core Security Primitives', () => {
  it('splits and reconstructs secrets using GF(256) Shamir Secret Sharing', () => {
    const secret = 'openfarming-master-recovery-seed-2026-de-by!'
    const shares = splitSecret(secret, 5, 3)
    expect(shares.length).toBe(5)

    // Any 3 shares reconstruct exact secret
    expect(combineShares([shares[0]!, shares[2]!, shares[4]!]).toString('utf8')).toBe(secret)
    expect(combineShares([shares[1]!, shares[3]!, shares[4]!]).toString('utf8')).toBe(secret)

    // Fewer than threshold is rejected fail-closed instead of returning corrupted bytes
    expect(() => combineShares([shares[0]!, shares[1]!])).toThrow(/threshold/i)
  })

  it('tracks public-key epochs in a Key Transparency log and detects equivocation', () => {
    const log = createKeyTransparencyLog()
    const e1 = log.append({ entityId: 'dock-north-01', publicKeyPemOrFingerprint: 'pem-key-v1', action: 'register', actor: 'farmer-1' })
    const e2 = log.append({ entityId: 'dock-north-01', publicKeyPemOrFingerprint: 'pem-key-v2', action: 'rotate', actor: 'farmer-1' })
    expect(e2.epoch).toBe(2)
    expect(log.currentKeyFor('dock-north-01')?.publicKeySha256).toBe(e2.publicKeySha256)
    expect(log.verifyKeyHistory({ epoch: 1, entryHash: e1.entryHash }).valid).toBe(true)

    const equiv = log.verifyKeyHistory({ epoch: 1, entryHash: '0'.repeat(64) })
    expect(equiv.valid).toBe(false)
    expect(equiv.equivocationDetected).toBe(true)
  })

  it('blocks open redirects and CRLF injection in Content-Disposition headers', () => {
    expect(validateSafeRedirectUrl('/dashboard/security').safe).toBe(true)
    expect(validateSafeRedirectUrl('//evil.example/phish').safe).toBe(false)
    expect(validateSafeRedirectUrl('/\\evil.example').safe).toBe(false)
    expect(validateSafeRedirectUrl('javascript:alert(1)').safe).toBe(false)
    expect(validateSafeRedirectUrl('https://openfarm.ing/dashboard', { allowedHosts: ['openfarm.ing'] }).safe).toBe(true)
    expect(validateSafeRedirectUrl('https://evil.example/login', { allowedHosts: ['openfarm.ing'] }).safe).toBe(false)

    const disp = buildSafeContentDisposition('../../spritzbuch\r\nX-Injected: 1.csv')
    expect(disp).not.toContain('\r')
    expect(disp).not.toContain('\n')
    expect(disp).toContain('attachment; filename="')
  })

  it('sheds excess concurrent load via adaptive bulkhead limiter', async () => {
    const bulkhead = createBulkheadLimiter({ maxConcurrent: 1, maxQueue: 0 })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })

    const p1 = bulkhead.run(async () => {
      await held
      return 'ok'
    })
    await expect(bulkhead.run(async () => 'shed')).rejects.toThrow('exhausted')
    release()
    expect(await p1).toBe('ok')
    expect(bulkhead.stats().rejectedTotal).toBe(1)
    expect(bulkhead.stats().completedTotal).toBe(1)
  })

  it('guards dynamic SQL identifiers, order-by columns, pagination caps, and explicit-deny ABAC policies', () => {
    expect(assertSafeSqlIdentifier('created_at')).toBe('created_at')
    expect(() => assertSafeSqlIdentifier('id; DROP TABLE users')).toThrow()

    expect(resolveSafeOrderBy('bad;col', 'asc', ['created_at', 'name'], 'created_at')).toEqual({ column: 'created_at', direction: 'asc' })
    expect(resolveSafePagination({ page: -3, perPage: 999999, maxPerPage: 50 })).toEqual({ page: 1, perPage: 50, offset: 0 })

    const rules = [
      {
        id: 'allow-owner-delete',
        effect: 'allow' as const,
        actions: ['incident:delete'],
        condition: (ctx: { subject: Record<string, unknown>, resource: Record<string, unknown> }) => ctx.subject.farmId === ctx.resource.farmId,
      },
      {
        id: 'deny-legal-hold',
        effect: 'deny' as const,
        actions: ['incident:delete'],
        description: 'Active GDPR legal hold blocks deletion.',
        condition: (ctx: { resource: Record<string, unknown> }) => Boolean(ctx.resource.legalHold),
      },
    ]

    const blocked = evaluateAbacPolicy({
      subject: { farmId: 7, role: 'owner' },
      resource: { farmId: 7, legalHold: true },
      action: 'incident:delete',
    }, rules)
    expect(blocked.allowed).toBe(false)
    expect(blocked.matchedRuleId).toBe('deny-legal-hold')

    const allowed = evaluateAbacPolicy({
      subject: { farmId: 7, role: 'owner' },
      resource: { farmId: 7, legalHold: false },
      action: 'incident:delete',
    }, rules)
    expect(allowed.allowed).toBe(true)
  })
})
