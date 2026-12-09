import { describe, expect, it } from 'bun:test'
import {
  COMPLIANCE_CHECKS,
  complianceExitCode,
  formatComplianceReport,
  runComplianceChecks,
} from '../src/index'
import type { ComplianceInputs } from '../src/index'

function makePassingInputs(overrides: Partial<ComplianceInputs> = {}): ComplianceInputs {
  const highEntropyKey = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 17 + 3) & 0xFF)).toString('base64')
  return {
    app: { key: `base64:${highEntropyKey}`, url: 'https://app.example.com' },
    committedEnv: [],
    headers: {
      hsts: 'max-age=31536000; includeSubDomains',
      hstsTurnedOff: false,
      csp: 'enforce',
      crossOriginOpenerPolicy: 'same-origin',
      permissionsPolicy: 'geolocation=()',
    },
    database: { driver: 'postgres', host: 'db.prod.internal', ssl: true },
    auth: { idleTimeoutMs: 15 * 60_000, sessionLifetimeMs: 12 * 60 * 60_000, mfaRequired: true, passwordPolicy: { minLength: 12, breached: 'api.pwnedpasswords.com', history: 5 }, apiKeyMaxLifetimeMs: 90 * 24 * 60 * 60_000 },
    apiKeys: { live: 0, withoutExpiry: 0, lifetimesMs: [] },
    identityModels: [{ name: 'User', audit: true, activityLog: false }],
    backup: {
      dir: '/var/backups',
      destination: 's3://prod-backups',
      invalid: null,
      key: { id: 'key-2026-01' },
      keyInvalid: null,
      last: { file: 'dump.sql.enc', ageHours: 2, tables: 12, rows: 500, encrypted: true },
      lastRestoreTest: { file: 'r1.json', ageDays: 5, passed: true, problems: [] },
    },
    logRedaction: { enabled: true, keys: [], ignored: [] },
    logRetentionDays: 2192,
    auditRetentionDays: 2192,
    ...overrides,
  }
}

describe('compliance — SOC 2 vs HIPAA profile boundaries & check edge cases', () => {
  it('evaluates SOC 2 (366d) vs HIPAA (2192d) leap-year retention boundaries and 0 (never prune) retention', () => {
    // 365 fails SOC 2 (leap-year safe minimum is 366)
    const soc2Under = runComplianceChecks(makePassingInputs({ logRetentionDays: 365, auditRetentionDays: 365 }), { profile: 'soc2' })
    expect(soc2Under.checks.find(c => c.id === 'log-retention')?.status).toBe('fail')
    expect(soc2Under.checks.find(c => c.id === 'audit-retention')?.status).toBe('fail')

    // 366 passes SOC 2, fails HIPAA (minimum 2192)
    const inputs366 = makePassingInputs({ logRetentionDays: 366, auditRetentionDays: 366 })
    const soc2 = runComplianceChecks(inputs366, { profile: 'soc2', generatedAt: '2026-06-01T00:00:00Z' })
    const hipaa = runComplianceChecks(inputs366, { profile: 'hipaa', generatedAt: '2026-06-01T00:00:00Z' })

    expect(soc2.summary.fail).toBe(0)
    expect(complianceExitCode(soc2)).toBe(0)
    expect(hipaa.checks.find(c => c.id === 'log-retention')?.status).toBe('fail')
    expect(hipaa.checks.find(c => c.id === 'audit-retention')?.status).toBe('fail')
    expect(complianceExitCode(hipaa)).toBe(1)

    // 2192 passes HIPAA
    const hipaaPass = runComplianceChecks(makePassingInputs({ logRetentionDays: 2192, auditRetentionDays: 2192 }), { profile: 'hipaa' })
    expect(hipaaPass.summary.fail).toBe(0)
    expect(complianceExitCode(hipaaPass)).toBe(0)

    // 0 means never pruned -> passes both SOC 2 and HIPAA
    const neverPrune = runComplianceChecks(makePassingInputs({ logRetentionDays: 0, auditRetentionDays: 0 }), { profile: 'hipaa' })
    expect(neverPrune.checks.find(c => c.id === 'log-retention')?.status).toBe('pass')
    expect(neverPrune.checks.find(c => c.id === 'audit-retention')?.status).toBe('pass')
  })

  it('checks app-key placeholders/length boundaries, database TLS drivers, and backup/restore age boundaries', () => {
    // APP_KEY: base64: prefix stripped before 32-char check; placeholders rejected; key never echoed in detail
    const secretVal = 'secret'
    const rPlaceholder = runComplianceChecks(makePassingInputs({ app: { key: secretVal, url: 'https://a.com' } }), { profile: 'soc2' })
    expect(rPlaceholder.checks.find(c => c.id === 'app-key')?.status).toBe('fail')
    const shortBase64 = `base64:${'x'.repeat(31)}`
    const rShort = runComplianceChecks(makePassingInputs({ app: { key: shortBase64, url: 'https://a.com' } }), { profile: 'soc2' })
    expect(rShort.checks.find(c => c.id === 'app-key')?.status).toBe('fail')
    expect(rShort.checks.find(c => c.id === 'app-key')?.detail).not.toContain(shortBase64)

    // Database TLS: sqlite, loopback IPv4/IPv6/unix socket, remote without SSL, DynamoDB default HTTPS, unknown driver -> manual
    for (const [database, expected] of [
      [{ driver: 'sqlite' }, 'pass'],
      [{ driver: 'postgres', host: '127.0.0.1', ssl: false }, 'pass'],
      [{ driver: 'postgres', host: '[::1]', ssl: false }, 'pass'],
      [{ driver: 'mysql', host: '/var/run/mysqld/mysqld.sock', ssl: false }, 'pass'],
      [{ driver: 'postgres', host: 'db.remote.com', ssl: false }, 'fail'],
      [{ driver: 'dynamodb' }, 'pass'],
      [{ driver: 'turso', url: 'http://turso.remote.com' }, 'fail'],
      [{ driver: 'turso', url: 'libsql://my-db.turso.io' }, 'pass'],
      [{ driver: 'custom-nosql' }, 'manual'],
    ] as const) {
      const report = runComplianceChecks(makePassingInputs({ database: database as ComplianceInputs['database'] }), { profile: 'soc2' })
      expect(report.checks.find(c => c.id === 'database-tls')?.status).toBe(expected)
    }

    // Backup age boundary: 26h passes, 26.1h fails; restore test 32d passes, 33d fails, failed receipt fails
    const baseBackup = makePassingInputs().backup
    const atLimit = runComplianceChecks(makePassingInputs({
      backup: {
        ...baseBackup,
        last: { ...baseBackup.last!, ageHours: 26 },
        lastRestoreTest: { ...baseBackup.lastRestoreTest!, ageDays: 32 },
      },
    }), { profile: 'soc2' })
    expect(atLimit.checks.find(c => c.id === 'backup-recent')?.status).toBe('pass')
    expect(atLimit.checks.find(c => c.id === 'restore-test')?.status).toBe('pass')

    const overLimit = runComplianceChecks(makePassingInputs({
      backup: {
        ...baseBackup,
        last: { ...baseBackup.last!, ageHours: 26.5 },
        lastRestoreTest: { ...baseBackup.lastRestoreTest!, ageDays: 33 },
      },
    }), { profile: 'soc2' })
    expect(overLimit.checks.find(c => c.id === 'backup-recent')?.status).toBe('fail')
    expect(overLimit.checks.find(c => c.id === 'restore-test')?.status).toBe('fail')

    const failedRestore = runComplianceChecks(makePassingInputs({
      backup: {
        ...baseBackup,
        lastRestoreTest: { file: 'r2.json', ageDays: 1, passed: false, problems: ['row count mismatch'] },
      },
    }), { profile: 'soc2' })
    expect(failedRestore.checks.find(c => c.id === 'restore-test')?.status).toBe('fail')
    expect(failedRestore.checks.find(c => c.id === 'restore-test')?.detail).toContain('row count mismatch')
  })

  it('handles non-git repo, missing identity models, security headers off, and formats readable reports', () => {
    const report = runComplianceChecks(makePassingInputs({
      committedEnv: null,
      identityModels: [],
      headers: {
        hsts: null,
        hstsTurnedOff: true,
        csp: 'off',
        crossOriginOpenerPolicy: null,
        permissionsPolicy: null,
      },
      auth: { idleTimeoutMs: 0 },
    }), { profile: 'soc2', configured: false, generatedAt: '2026-06-01T00:00:00Z' })

    expect(report.checks.find(c => c.id === 'env-encrypted')?.status).toBe('manual')
    expect(report.checks.find(c => c.id === 'audit-trail')?.status).toBe('manual')
    expect(report.checks.find(c => c.id === 'security-headers')?.status).toBe('fail')
    expect(report.checks.find(c => c.id === 'hsts')?.status).toBe('fail')
    expect(report.checks.find(c => c.id === 'idle-timeout')?.status).toBe('fail')
    expect(report.checks).toHaveLength(COMPLIANCE_CHECKS.length)

    const formatted = formatComplianceReport(report)
    expect(formatted).toContain('SOC 2 baseline')
    expect(formatted).toContain('FAIL')
    expect(formatted).toContain('Fix:')
  })
})
