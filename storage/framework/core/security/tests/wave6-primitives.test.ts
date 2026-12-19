import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import {
  containsRawSecret,
  createQuotaTracker,
  createSignedAuditBundle,
  createSqliteKvStore,
  evaluateDelegatedAccess,
  mergeAccessibleTenantIds,
  scrubSecretsFromObject,
  verifySignedAuditBundle,
} from '../src/index'

describe('Wave 6 Stacks Core Security Primitives', () => {
  it('persists KV data across SQLite reopen and prunes expired TTL keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stx-kv-'))
    const dbPath = join(dir, 'ops.sqlite')
    try {
      const store1 = createSqliteKvStore(dbPath)
      store1.set('webhooks', 'wh-1', { url: 'https://example.com/hook' }, null, 1_000)
      store1.set('idem', 'k-1', { status: 201 }, 10, 1_000)
      expect(store1.count(undefined, 1_000)).toBe(2)
      store1.close()

      const store2 = createSqliteKvStore(dbPath)
      expect(store2.get<{ url: string }>('webhooks', 'wh-1', 5_000)?.url).toBe('https://example.com/hook')
      expect(store2.get('idem', 'k-1', 5_000)).toEqual({ status: 201 })
      expect(store2.count('idem', 10_999)).toBe(1)
      expect(store2.count('idem', 11_000)).toBe(0)
      expect(store2.count(undefined, 11_000)).toBe(1)
      expect(store2.get('idem', 'k-1', 20_000)).toBeNull()
      store2.close()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('evaluates multi-tenant delegated RBAC with resource-ID narrowing and expiry', () => {
    const now = new Date('2026-08-01T12:00:00Z')
    const rolePermissions = {
      contractor: ['prescriptions:read', 'flights:read'],
      night_watch: ['security:read', 'emergency:halt'],
    }
    const grants = [
      { tenantId: 2, role: 'contractor', resourceIds: [10], expiresAt: '2026-09-01T00:00:00Z' },
      { tenantId: 3, role: 'night_watch', expiresAt: '2026-07-01T00:00:00Z' },
    ]

    expect(mergeAccessibleTenantIds([1], grants, now)).toEqual([1, 2])
    expect(evaluateDelegatedAccess({ tenantId: 1, permission: 'anything', ownedTenantIds: [1], grants, rolePermissions, now }).via).toBe('owner')
    expect(evaluateDelegatedAccess({ tenantId: 2, permission: 'prescriptions:read', resourceId: 10, ownedTenantIds: [1], grants, rolePermissions, now }).allowed).toBe(true)
    expect(evaluateDelegatedAccess({ tenantId: 2, permission: 'prescriptions:read', resourceId: 99, ownedTenantIds: [1], grants, rolePermissions, now }).allowed).toBe(false)
    expect(evaluateDelegatedAccess({ tenantId: 3, permission: 'emergency:halt', ownedTenantIds: [1], grants, rolePermissions, now }).allowed).toBe(false)
  })

  it('packs and verifies Ed25519-signed multi-artifact audit bundles and detects tampering', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })

    const bundle = createSignedAuditBundle({
      bundleId: 'aud-2026-01',
      subject: 'Hofgut Lindenbach',
      artifacts: [
        { filename: 'spray-journal.csv', contentType: 'text/csv', content: 'id,ha\n1,4.34' },
        { filename: 'certificate.json', contentType: 'application/json', content: '{"score":96}' },
      ],
      privateKeyPem: privateKey,
    })

    expect(verifySignedAuditBundle(bundle, publicKey).valid).toBe(true)
    const tampered = {
      ...bundle,
      artifacts: [
        { ...bundle.artifacts[0]!, content: 'id,ha\n1,99.99' },
        bundle.artifacts[1]!,
      ],
    }
    expect(verifySignedAuditBundle(tampered, publicKey).valid).toBe(false)
  })

  it('tracks sliding-window quotas and scrubs leaked secrets from payloads', () => {
    const tracker = createQuotaTracker()
    const r1 = tracker.consume('farm:1', 2, 60, 10_000)
    const r2 = tracker.consume('farm:1', 2, 60, 11_000)
    const r3 = tracker.consume('farm:1', 2, 60, 12_000)
    expect(r1.allowed).toBe(true)
    expect(r2.remaining).toBe(0)
    expect(r3.allowed).toBe(false)
    expect(r3.retryAfterSeconds).toBeGreaterThan(0)
    expect(r3.headers['Retry-After']).toBeDefined()

    expect(containsRawSecret('key is of_live_12345678_abcdefghijklmnop')).toBe(true)
    expect(containsRawSecret('normal message')).toBe(false)

    const scrubbed = scrubSecretsFromObject({
      note: 'leaked whsec_0123456789abcdef0123456789abcdef',
      api_key: 'should-redact',
      safe: 'Hofgut',
    })
    expect(scrubbed.note).toContain('[REDACTED_SECRET]')
    expect(scrubbed.api_key).toBe('[REDACTED]')
    expect(scrubbed.safe).toBe('Hofgut')
  })
})
