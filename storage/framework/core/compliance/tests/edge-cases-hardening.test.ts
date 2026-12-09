import type { ComplianceInputs, ComplianceReport } from '../src/index'
import { describe, expect, it } from 'bun:test'
import {
  complianceExitCode,
  formatComplianceReport,
  runComplianceChecks,
} from '../src/index'

function makePassingInputs(overrides: Partial<ComplianceInputs> = {}): ComplianceInputs {
  return {
    app: { key: `base64:${'a'.repeat(44)}`, url: 'https://app.example.com' },
    committedEnv: [],
    headers: {
      hsts: 'max-age=31536000; includeSubDomains',
      hstsTurnedOff: false,
      csp: 'enforced',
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
      key: { id: 'key-2026-01' },
      last: {
        file: 'dump.sql.enc',
        createdAt: '2026-06-01T00:00:00.000Z',
        ageHours: 2,
        tables: 12,
        rows: 500,
        encrypted: true,
      },
      lastRestoreTest: {
        file: 'r1.json',
        testedAt: '2026-06-01T00:00:00.000Z',
        ageDays: 5,
        passed: true,
        problems: [],
      },
    },
    logRedaction: { enabled: true, keys: [], ignored: [] },
    logRetentionDays: 2192,
    auditRetentionDays: 2192,
    ...overrides,
  }
}

describe('compliance — hardening edge cases', () => {
  it('rejects protocol-relative host, invalid 127.x octets, and bare/malformed TLS schemes in database-tls', () => {
    const failingCases: ComplianceInputs['database'][] = [
      // Protocol-relative host must NOT be treated as a Unix socket path
      { driver: 'postgres', host: '//evil.example.com/db', ssl: false },
      // Out-of-range IPv4 octets must NOT be treated as loopback
      { driver: 'postgres', host: '127.0.0.256', ssl: false },
      { driver: 'mysql', host: '127.999.0.1', ssl: false },
      // Bare scheme string without :// or host must NOT pass TLS check
      { driver: 'turso', url: 'https', ssl: false },
      { driver: 'turso', url: 'libsql', ssl: false },
      { driver: 'turso', url: 'https:', ssl: false },
      { driver: 'turso', url: 'https://', ssl: false },
      { driver: 'dynamodb', url: 'wss', ssl: false },
      { driver: 'dynamodb', url: 'http://127.0.0.256:8000', ssl: false },
      // Unset remote host on singlestore/vitess
      { driver: 'singlestore', ssl: false },
      { driver: 'vitess', host: 'db.vitess.remote', ssl: false },
    ]

    for (const database of failingCases) {
      const report = runComplianceChecks(makePassingInputs({ database }), { profile: 'soc2' })
      const check = report.checks.find(c => c.id === 'database-tls')
      expect([database, check?.status]).toEqual([database, 'fail'])
    }

    // Valid Unix socket, IPv4 loopback max octet, and IPv6 loopback still pass
    const passingCases: ComplianceInputs['database'][] = [
      { driver: 'postgres', host: '/tmp/.s.PGSQL.5432', ssl: false },
      { driver: 'postgres', host: '127.255.255.254', ssl: false },
      { driver: 'dynamodb', url: 'http://[::1]:8000', ssl: false },
      { driver: 'turso', url: 'wss://db.turso.io', ssl: false },
    ]

    for (const database of passingCases) {
      const report = runComplianceChecks(makePassingInputs({ database }), { profile: 'soc2' })
      expect(report.checks.find(c => c.id === 'database-tls')?.status).toBe('pass')
    }
  })

  it('rejects uppercase BASE64: short keys, whitespace-padded base64 keys, and placeholder keys', () => {
    const badKeys = [
      `BASE64:${'a'.repeat(31)}`,
      `base64:${' '.repeat(40)}`,
      'base64:changeme',
      'YOUR-APP-KEY',
      '   ',
    ]

    for (const key of badKeys) {
      const report = runComplianceChecks(makePassingInputs({ app: { key, url: 'https://app.example.com' } }), { profile: 'soc2' })
      const check = report.checks.find(c => c.id === 'app-key')
      expect(check?.status).toBe('fail')
      if (key.trim()) expect(check?.detail).not.toContain(key.trim())
    }
  })

  it('fails non-finite numbers (NaN, Infinity) for idle-timeout, backup-recent, restore-test, and retention checks', () => {
    const base = makePassingInputs()
    const report = runComplianceChecks(makePassingInputs({
      auth: { idleTimeoutMs: Number.POSITIVE_INFINITY },
      backup: {
        ...base.backup,
        last: { ...base.backup.last!, ageHours: Number.NaN },
        lastRestoreTest: { ...base.backup.lastRestoreTest!, ageDays: Number.NaN },
      },
      logRetentionDays: Number.NaN,
      auditRetentionDays: -1,
    }), { profile: 'soc2' })

    expect(report.checks.find(c => c.id === 'idle-timeout')?.status).toBe('fail')
    expect(report.checks.find(c => c.id === 'backup-recent')?.status).toBe('fail')
    expect(report.checks.find(c => c.id === 'restore-test')?.status).toBe('fail')
    expect(report.checks.find(c => c.id === 'log-retention')?.status).toBe('fail')
    expect(report.checks.find(c => c.id === 'audit-retention')?.status).toBe('fail')
    expect(complianceExitCode(report)).toBe(1)

    const negInf = runComplianceChecks(makePassingInputs({
      auth: { idleTimeoutMs: Number.NaN },
    }), { profile: 'soc2' })
    expect(negInf.checks.find(c => c.id === 'idle-timeout')?.status).toBe('fail')
  })

  it('handles report formatting edge cases: empty checks list, profile override vs configured, HIPAA criteria', () => {
    const emptyReport: ComplianceReport = {
      version: 1,
      profile: 'soc2',
      configured: 'soc2',
      generatedAt: '2026-06-01T00:00:00.000Z',
      summary: { pass: 0, fail: 0, manual: 0 },
      checks: [],
    }
    const emptyText = formatComplianceReport(emptyReport)
    expect(emptyText).toContain('Checked against SOC 2 (the profile in config/compliance.ts).')
    expect(emptyText).toContain('0 passed, 0 failed, 0 to check by hand')
    expect(complianceExitCode(emptyReport)).toBe(0)

    const mismatch = runComplianceChecks(makePassingInputs(), {
      profile: 'hipaa',
      configured: 'soc2',
      generatedAt: '2026-06-01T00:00:00.000Z',
    })
    const mismatchText = formatComplianceReport(mismatch)
    expect(mismatchText).toContain('Checked against HIPAA (config/compliance.ts sets SOC 2).')
    expect(mismatchText).toContain('[164.312(a)(2)(iv)]')
  })

  it('produces isolated arrays for soc2/hipaa criteria and accurate singular/plural copy', () => {
    const report1 = runComplianceChecks(makePassingInputs({
      auth: { idleTimeoutMs: 60_000 },
      identityModels: [
        { name: 'User', audit: true, activityLog: false },
        { name: 'Admin', audit: false, activityLog: true },
      ],
    }), { profile: 'soc2' })

    expect(report1.checks.find(c => c.id === 'idle-timeout')?.detail).toContain('1 minute')
    expect(report1.checks.find(c => c.id === 'idle-timeout')?.detail).not.toContain('1 minutes')
    expect(report1.checks.find(c => c.id === 'audit-trail')?.detail).toContain('User, Admin record every change.')

    // Mutating returned check criteria must not mutate the catalog
    report1.checks[0]!.soc2.push('MUTATED')
    const report2 = runComplianceChecks(makePassingInputs(), { profile: 'soc2' })
    expect(report2.checks[0]!.soc2).not.toContain('MUTATED')
  })
})
