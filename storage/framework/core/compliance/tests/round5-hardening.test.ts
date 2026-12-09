import type { ComplianceInputs } from '../src'
import { describe, expect, it } from 'bun:test'
import { formatComplianceReport, runComplianceChecks } from '../src'

const VALID_KEY = `base64:${Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 13 + 5) & 0xFF)).toString('base64')}`

function baseInputs(): ComplianceInputs {
  return {
    app: { key: VALID_KEY, url: 'https://app.example.com' },
    headers: {
      hsts: 'max-age=31536000; includeSubDomains',
      hstsTurnedOff: false,
      crossOriginOpenerPolicy: 'same-origin',
      permissionsPolicy: 'usb=()',
      csp: 'enforced',
    },
    database: { driver: 'postgres', host: 'db.internal', ssl: true },
    auth: { idleTimeoutMs: 15 * 60_000, sessionLifetimeMs: 12 * 60 * 60_000, mfaRequired: true, passwordPolicy: { minLength: 12, breached: 'api.pwnedpasswords.com', history: 5 }, apiKeyMaxLifetimeMs: 90 * 24 * 60 * 60_000 },
    apiKeys: { live: 0, withoutExpiry: 0, lifetimesMs: [] },
    identityModels: [{ name: 'User', audit: true, activityLog: false }],
    backup: {
      destination: 's3://backups/db',
      key: { id: 'key-1' },
      dir: '/var/backups',
      last: { file: 'dump.sql.enc', createdAt: '2026-12-04T00:00:00Z', ageHours: 2, encrypted: true, tables: 5, rows: 100 },
      lastRestoreTest: { file: 'test.json', testedAt: '2026-12-01T00:00:00Z', ageDays: 3, passed: true, problems: [] },
    },
    logRedaction: { enabled: true, keys: [], ignored: [] },
    logRetentionDays: 2200,
    auditRetentionDays: 2200,
    committedEnv: [],
  }
}

function checkOf(inputs: ComplianceInputs, id: string, profile: 'soc2' | 'hipaa' = 'soc2') {
  return runComplianceChecks(inputs, { profile }).checks.find(c => c.id === id)!
}

describe('@stacksjs/compliance Round 5 hardening', () => {
  it('fails security-headers when csp is off, passes report-only and enforced', () => {
    const inputs = baseInputs()
    inputs.headers.csp = 'off'
    expect(checkOf(inputs, 'security-headers').status).toBe('fail')

    inputs.headers.csp = 'report-only'
    expect(checkOf(inputs, 'security-headers').status).toBe('pass')

    inputs.headers.csp = 'enforced'
    expect(checkOf(inputs, 'security-headers').status).toBe('pass')
  })

  it('decodes base64: APP_KEY and checks >= 32 raw bytes and entropy', () => {
    const inputs = baseInputs()
    // 24 bytes base64 is 32 chars long, but only 24 raw bytes -> must FAIL
    inputs.app.key = `base64:${Buffer.from(Array.from({ length: 24 }, (_, i) => i + 1)).toString('base64')}`
    expect(checkOf(inputs, 'app-key').status).toBe('fail')

    // 32 bytes of all zeros (low entropy) -> must FAIL
    inputs.app.key = `base64:${Buffer.alloc(32, 0).toString('base64')}`
    expect(checkOf(inputs, 'app-key').status).toBe('fail')

    // Valid high-entropy 32-byte key -> PASS
    inputs.app.key = VALID_KEY
    expect(checkOf(inputs, 'app-key').status).toBe('pass')
  })

  it('enforces max idle timeout (<= 30m HIPAA, <= 60m SOC 2)', () => {
    const inputs = baseInputs()
    inputs.auth.idleTimeoutMs = 45 * 60_000
    expect(checkOf(inputs, 'idle-timeout', 'soc2').status).toBe('pass')
    expect(checkOf(inputs, 'idle-timeout', 'hipaa').status).toBe('fail')

    inputs.auth.idleTimeoutMs = 90 * 60_000
    expect(checkOf(inputs, 'idle-timeout', 'soc2').status).toBe('fail')
  })

  it('rejects negative backup/restore-test ages and avoids "1 days and 24 hours" rounding', () => {
    const inputs = baseInputs()
    inputs.backup.last!.ageHours = -5
    expect(checkOf(inputs, 'backup-recent').status).toBe('fail')

    inputs.backup.last!.ageHours = 47.8
    const rounded = checkOf(inputs, 'backup-recent')
    expect(rounded.status).toBe('fail')
    expect(rounded.detail).toContain('2 days and 0 hours old')
    expect(rounded.detail).not.toContain('24 hours')

    inputs.backup.lastRestoreTest!.ageDays = -1
    expect(checkOf(inputs, 'restore-test').status).toBe('fail')
  })

  it('lowercases database.driver before matching', () => {
    const inputs = baseInputs()
    inputs.database = { driver: 'POSTGRES', host: 'db.internal', ssl: true }
    expect(checkOf(inputs, 'database-tls').status).toBe('pass')

    inputs.database = { driver: 'SQLite', ssl: false }
    expect(checkOf(inputs, 'database-tls').status).toBe('pass')
  })

  it('formats header accurately when configured is false and profile is hipaa', () => {
    const report = runComplianceChecks(baseInputs(), { profile: 'hipaa', configured: false })
    const text = formatComplianceReport(report)
    expect(text).toContain('Checked against HIPAA')
    expect(text).not.toContain('SOC 2 baseline')
    expect(text).toContain('checking HIPAA explicitly')
  })
})
