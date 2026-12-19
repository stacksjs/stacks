/**
 * The compliance check catalog (stacksjs/stacks#3600), run against inputs
 * written out by hand so each check's rule is pinned on its own. The CLI that
 * gathers these inputs from a real project is tested in
 * `core/buddy/tests/compliance-check.test.ts`.
 */
import type { ComplianceInputs } from '../src'
import { describe, expect, it } from 'bun:test'
import { COMPLIANCE_CHECKS, complianceExitCode, formatComplianceReport, runComplianceChecks } from '../src'

const DAY = 86_400_000

/** An app with every check satisfied, so each test changes one thing. */
function clean(): ComplianceInputs {
  const highEntropyKey = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 13) & 0xFF)).toString('base64')
  return {
    app: { key: `base64:${highEntropyKey}`, url: 'https://app.example.com' },
    headers: { hsts: 'max-age=31536000; includeSubDomains', hstsTurnedOff: false, crossOriginOpenerPolicy: 'same-origin-allow-popups', permissionsPolicy: 'usb=()', csp: 'enforced' },
    database: { driver: 'postgres', host: 'db.internal.example.com', ssl: true },
    auth: { idleTimeoutMs: 15 * 60_000, sessionLifetimeMs: 12 * 60 * 60_000, mfaRequired: true, passwordPolicy: { minLength: 12, breached: 'api.pwnedpasswords.com', history: 5 }, apiKeyMaxLifetimeMs: 90 * DAY },
    apiKeys: { live: 2, withoutExpiry: 0, lifetimesMs: [90 * DAY, 30 * DAY] },
    identityModels: [{ name: 'User', audit: true, activityLog: false }],
    backup: {
      destination: 's3://backups/db',
      key: { id: '0123456789abcdef' },
      dir: '/var/www/app-shared/backups',
      last: { file: '2030-01-04T02-30-00-000.postgres.sql.gz.enc', createdAt: '2030-01-04T02:30:00.000Z', ageHours: 3, encrypted: true, tables: 12, rows: 3400 },
      lastRestoreTest: { file: '2030-01-01T05-00-00-000.json', testedAt: '2030-01-01T05:00:00.000Z', ageDays: 3, passed: true, problems: [] },
    },
    logRedaction: { enabled: true, keys: [], ignored: [] },
    logRetentionDays: 400,
    auditRetentionDays: 366,
    committedEnv: [{ file: '.env.production', plaintext: [] }],
  }
}

function statusOf(inputs: ComplianceInputs, id: string, profile: 'soc2' | 'hipaa' | 'gdpr' = 'soc2') {
  const result = runComplianceChecks(inputs, { profile }).checks.find(check => check.id === id)
  if (!result) throw new Error(`no check named ${id}`)
  return result
}

describe('the check catalog', () => {
  it('names each check once, with a criterion for each standard it supports', () => {
    const ids = COMPLIANCE_CHECKS.map(check => check.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual(['app-key', 'env-encrypted', 'security-headers', 'hsts', 'database-tls', 'idle-timeout', 'session-lifetime', 'mfa', 'password-policy', 'api-key-lifetime', 'access-review', 'audit-trail', 'sensitive-fields', 'backups', 'backup-encryption', 'backup-recent', 'restore-test', 'log-redaction', 'log-retention', 'audit-retention', 'gdpr-declarations', 'processing-register'])
    for (const check of COMPLIANCE_CHECKS) {
      expect(check.soc2.length + check.hipaa.length + check.gdpr.length).toBeGreaterThan(0)
      expect(check.gdpr.length).toBeGreaterThan(0)
      expect(check.title).not.toMatch(/[–—]/)
    }
  })

  it('passes a clean app, leaving only what a person has to confirm', () => {
    const report = runComplianceChecks(clean(), { profile: 'soc2' })
    expect(report.checks.filter(check => check.status === 'fail')).toEqual([])
    expect(report.checks.filter(check => check.status === 'manual').map(check => check.id)).toEqual(['access-review'])
    expect(report.summary).toEqual({ pass: 21, fail: 0, manual: 1 })
    expect(complianceExitCode(report)).toBe(0)
  })

  it('gives every result the same fields, and a fix only when it is not a pass', () => {
    const inputs = clean()
    inputs.logRetentionDays = 14
    const report = runComplianceChecks(inputs, { profile: 'hipaa', configured: 'hipaa', generatedAt: '2026-12-04T00:00:00.000Z' })
    expect(Object.keys(report)).toEqual(['version', 'profile', 'configured', 'generatedAt', 'summary', 'checks'])
    expect(report.version).toBe(1)
    for (const check of report.checks) {
      expect(Object.keys(check)).toEqual(['id', 'title', 'status', 'soc2', 'hipaa', 'gdpr', 'detail', 'fix'])
      expect(check.fix === null).toBe(check.status === 'pass')
    }
    expect(complianceExitCode(report)).toBe(1)
  })
})

describe('each check', () => {
  it('app-key: fails a missing, placeholder or short key and never prints it', () => {
    for (const key of ['', 'changeme', 'base64:', 'short-key']) {
      const inputs = clean()
      inputs.app.key = key
      const result = statusOf(inputs, 'app-key')
      expect(result.status).toBe('fail')
      if (key) expect(result.detail).not.toContain(key)
    }
    expect(statusOf(clean(), 'app-key').detail).not.toContain('k'.repeat(44))
  })

  it('env-encrypted: fails on plaintext secrets by key name, and asks by hand outside git', () => {
    const inputs = clean()
    inputs.committedEnv = [{ file: '.env.production', plaintext: ['MAIL_PASSWORD', 'STRIPE_SECRET'] }, { file: '.env.staging', plaintext: [] }]
    const failed = statusOf(inputs, 'env-encrypted')
    expect(failed.status).toBe('fail')
    expect(failed.detail).toContain('.env.production: MAIL_PASSWORD, STRIPE_SECRET')
    expect(failed.detail).not.toContain('.env.staging')

    inputs.committedEnv = []
    expect(statusOf(inputs, 'env-encrypted').status).toBe('pass')
    inputs.committedEnv = null
    expect(statusOf(inputs, 'env-encrypted').status).toBe('manual')
  })

  it('security-headers: fails when a default header is turned off', () => {
    for (const off of ['crossOriginOpenerPolicy', 'permissionsPolicy'] as const) {
      const inputs = clean()
      inputs.headers[off] = null
      const result = statusOf(inputs, 'security-headers')
      expect(result.status).toBe('fail')
      expect(result.fix).toContain(off)
    }
    // The fix names the setting config/server.ts reads.
    const noCsp = clean()
    noCsp.headers.csp = 'off'
    expect(statusOf(noCsp, 'security-headers')).toMatchObject({ status: 'fail', fix: expect.stringContaining('`security: { csp: true }` in `config/server.ts`') })
    const enforced = clean()
    enforced.headers.csp = 'enforced'
    expect(statusOf(enforced, 'security-headers').detail).toContain('Content-Security-Policy is enforced')
  })

  it('security-headers: fails when STACKS_SECURITY_HEADERS_DISABLE turns them off, and says when a profile ignores it (stacksjs/stacks#3616)', () => {
    const disabled = clean()
    disabled.headers.disabled = true
    expect(statusOf(disabled, 'security-headers')).toMatchObject({ status: 'fail', detail: expect.stringContaining('STACKS_SECURITY_HEADERS_DISABLE'), fix: expect.stringContaining('STACKS_SECURITY_HEADERS_DISABLE') })

    const ignored = clean()
    ignored.headers.disableIgnored = true
    expect(statusOf(ignored, 'security-headers')).toMatchObject({ status: 'pass', detail: expect.stringContaining('STACKS_SECURITY_HEADERS_DISABLE is set and ignored') })
  })

  it('security-headers: reports the policy JSON responses carry (stacksjs/stacks#3616)', () => {
    const strict = clean()
    strict.headers.apiCsp = { header: 'Content-Security-Policy', value: "default-src 'none'; frame-ancestors 'none'" }
    expect(statusOf(strict, 'security-headers').detail).toContain("JSON responses carry Content-Security-Policy: default-src 'none'; frame-ancestors 'none'.")
    const none = clean()
    none.headers.apiCsp = null
    expect(statusOf(none, 'security-headers')).toMatchObject({ status: 'pass', detail: expect.stringContaining('JSON responses carry no Content-Security-Policy.') })
  })

  it('hsts: says whether config turned it off or APP_URL keeps it off', () => {
    const local = clean()
    local.headers.hsts = null
    local.app.url = 'http://localhost:3000'
    expect(statusOf(local, 'hsts').status).toBe('fail')
    expect(statusOf(local, 'hsts').fix).toContain('APP_URL')

    const off = clean()
    off.headers.hsts = null
    off.headers.hstsTurnedOff = true
    expect(statusOf(off, 'hsts').fix).toContain('hsts: false')
  })

  it('database-tls: passes TLS, a local file or same-host server, and fails a remote plain connection', () => {
    const cases: Array<[ComplianceInputs['database'], string]> = [
      [{ driver: 'sqlite', ssl: false }, 'pass'],
      [{ driver: 'postgres', host: '127.0.0.1', ssl: false }, 'pass'],
      [{ driver: 'mysql', host: '/var/run/mysqld/mysqld.sock', ssl: false }, 'pass'],
      [{ driver: 'postgres', host: 'db.internal.example.com', ssl: false }, 'fail'],
      [{ driver: 'turso', url: 'libsql://app-org.turso.io', ssl: false }, 'pass'],
      [{ driver: 'turso', url: 'http://db.example.com:8080', ssl: false }, 'fail'],
      [{ driver: 'dynamodb', url: 'http://localhost:8000', ssl: false }, 'pass'],
      [{ driver: 'dynamodb', url: 'http://dynamo.example.com', ssl: false }, 'fail'],
      [{ driver: 'something-new', ssl: false }, 'manual'],
    ]
    for (const [database, expected] of cases) {
      const inputs = clean()
      inputs.database = database
      expect([database, statusOf(inputs, 'database-tls').status]).toEqual([database, expected])
    }
  })

  it('database-tls: says when the compliance profile holds the connection to TLS, and fails the setting it refuses (stacksjs/stacks#3616)', () => {
    const required = clean()
    required.database = { driver: 'postgres', host: 'db.internal.example.com', ssl: true, tlsRequired: true }
    expect(statusOf(required, 'database-tls')).toMatchObject({ status: 'pass', detail: expect.stringContaining('the compliance profile requires it wherever the app is deployed') })

    const refusal = '[database] DB_SSL=false turns TLS off for the postgres connection to db.internal.example.com, and the HIPAA compliance profile requires TLS to a database on another host wherever the app is deployed (APP_ENV=production). Remove DB_SSL, or set it to true.'
    const refused = clean()
    refused.database = { driver: 'postgres', host: 'db.internal.example.com', ssl: true, tlsRequired: true, tlsRefusal: refusal }
    const result = statusOf(refused, 'database-tls')
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('DB_SSL=false turns TLS off')
    expect(result.detail).not.toContain('[database]')
    expect(result.fix).toContain('refuses to start')
  })

  it('idle-timeout: fails without one and reports the effective value', () => {
    const inputs = clean()
    expect(statusOf(inputs, 'idle-timeout').detail).toContain('15 minutes')
    inputs.auth.idleTimeoutMs = 0
    expect(statusOf(inputs, 'idle-timeout').status).toBe('fail')
  })

  it('session-lifetime: fails without one or past 24 hours, and reports the effective value (stacksjs/stacks#3602)', () => {
    const inputs = clean()
    expect(statusOf(inputs, 'session-lifetime')).toMatchObject({ status: 'pass', detail: 'A session ends 12 hours after sign-in, however often it is refreshed.' })
    inputs.auth.sessionLifetimeMs = 24 * 60 * 60_000
    expect(statusOf(inputs, 'session-lifetime', 'hipaa').status).toBe('pass')
    inputs.auth.sessionLifetimeMs = 30 * 60 * 60_000
    expect(statusOf(inputs, 'session-lifetime')).toMatchObject({ status: 'fail', detail: 'A session lasts 30 hours from sign-in; NIST SP 800-63B-4 says 24 hours or less.' })
    inputs.auth.sessionLifetimeMs = 0
    const off = statusOf(inputs, 'session-lifetime')
    expect(off.status).toBe('fail')
    expect(off.fix).toContain('Set `sessionLifetime` in config/auth.ts')
  })

  it('mfa: passes when every account must have a second factor, and fails when none must (stacksjs/stacks#3601)', () => {
    const inputs = clean()
    expect(statusOf(inputs, 'mfa')).toMatchObject({ status: 'pass', detail: 'Every account must have a second factor, an authenticator app or a passkey, before it can use the app.' })
    // Some roles: whether that covers everyone who reaches protected data is for a person to say.
    inputs.auth.mfaRequired = { roles: ['admin', 'owner'] }
    const some = statusOf(inputs, 'mfa', 'hipaa')
    expect(some.status).toBe('manual')
    expect(some.detail).toBe('Accounts with the admin or owner role must have a second factor. Every other account chooses.')
    expect(some.fix).toContain('buddy access:review')
    inputs.auth.mfaRequired = { roles: ['admin'] }
    expect(statusOf(inputs, 'mfa').detail).toBe('Accounts with the admin role must have a second factor. Every other account chooses.')
    // No roles is nobody.
    inputs.auth.mfaRequired = { roles: [] }
    expect(statusOf(inputs, 'mfa').status).toBe('fail')
    // An input without the field, or with anything else, is nobody: never a crash, never a pass.
    for (const odd of [undefined, null, 'yes', { roles: 'admin' }, { roles: [1, ''] }])
      expect(statusOf({ ...inputs, auth: { ...inputs.auth, mfaRequired: odd as never } }, 'mfa').status).toBe('fail')
    inputs.auth.mfaRequired = false
    const off = statusOf(inputs, 'mfa')
    expect(off).toMatchObject({ status: 'fail', detail: 'Nothing requires a second factor: each account chooses whether to set one up.' })
    expect(off.fix).toContain('`mfa: { required: true }`')
    // A setting that cannot be read is a failure, never a pass.
    inputs.auth.mfaRequired = true
    inputs.auth.mfaInvalid = '[auth] auth.mfa.required must be true, false or { roles: [\'...\'] }, got "yes".'
    expect(statusOf(inputs, 'mfa')).toMatchObject({ status: 'fail', detail: inputs.auth.mfaInvalid })
  })

  it('password-policy: passes the profile\'s policy, and names each rule that falls short (stacksjs/stacks#3604)', () => {
    const inputs = clean()
    expect(statusOf(inputs, 'password-policy')).toMatchObject({
      status: 'pass',
      detail: 'At sign-up, a reset and a change, a new password needs at least 12 characters, is checked against known data breaches at api.pwnedpasswords.com, and may not repeat the account\'s last 5 passwords.',
      fix: null,
    })
    // More than the profile asks is still a pass.
    inputs.auth.passwordPolicy = { minLength: 16, breached: 'breaches.example.com', history: 10 }
    expect(statusOf(inputs, 'password-policy', 'hipaa').status).toBe('pass')

    // Every rule that falls short is named in the one finding, with its fix.
    inputs.auth.passwordPolicy = { minLength: 8, breached: false, history: 0 }
    const off = statusOf(inputs, 'password-policy')
    expect(off.status).toBe('fail')
    expect(off.detail).toBe('A new password needs 8 characters; the SOC 2 profile asks for 12. No breach check runs, so a password from a known data breach is accepted. A new password is not compared with any earlier one; the SOC 2 profile asks for the last 5.')
    expect(off.fix).toBe('In `passwordPolicy` in config/auth.ts, set `minLength` to 12 or more, set `breached` to true, and set `history` to 5 or more. Or leave a setting unset under a compliance profile, which asks for those.')
    inputs.auth.passwordPolicy = { minLength: 12, breached: 'api.pwnedpasswords.com', history: 1 }
    expect(statusOf(inputs, 'password-policy', 'hipaa')).toMatchObject({
      status: 'fail',
      detail: 'A new password is compared with the current one only; the HIPAA profile asks for the last 5.',
      fix: 'In `passwordPolicy` in config/auth.ts, set `history` to 5 or more. Or leave a setting unset under a compliance profile, which asks for those.',
    })
    inputs.auth.passwordPolicy = { minLength: 20, breached: 'api.pwnedpasswords.com', history: 3 }
    expect(statusOf(inputs, 'password-policy').detail).toBe('A new password is compared with the last 3 only; the SOC 2 profile asks for the last 5.')

    // An input without the policy, or with anything else, never crashes and never passes.
    for (const odd of [undefined, null, 'strong', { minLength: '12', breached: 'x', history: 5 }, { minLength: 12, breached: true, history: 5 }, { minLength: 12, breached: '', history: 5.5 }])
      expect(statusOf({ ...inputs, auth: { ...inputs.auth, passwordPolicy: odd as never } }, 'password-policy').status).toBe('fail')
    // A policy that cannot be read is a failure, with the reason it gave.
    inputs.auth.passwordPolicy = { minLength: 12, breached: 'api.pwnedpasswords.com', history: 5 }
    inputs.auth.passwordPolicyInvalid = '[auth] auth.passwordPolicy.minLength must be a whole number from 8 to 255, got 6.'
    expect(statusOf(inputs, 'password-policy')).toMatchObject({ status: 'fail', detail: inputs.auth.passwordPolicyInvalid })
  })

  it('api-key-lifetime: passes a maximum within the profile\'s while no key in use outlives it (stacksjs/stacks#3607)', () => {
    const inputs = clean()
    expect(statusOf(inputs, 'api-key-lifetime')).toMatchObject({
      status: 'pass',
      detail: 'A new API key expires within 90 days of being made, and each of the 2 API keys in use expires within that.',
      fix: null,
    })
    inputs.apiKeys = { live: 0, withoutExpiry: 0, lifetimesMs: [] }
    expect(statusOf(inputs, 'api-key-lifetime').detail).toBe('A new API key expires within 90 days of being made, and no API key is in use.')
    // A shorter maximum is still a pass, and timestamps kept to the second do not make a key outlive it.
    inputs.auth.apiKeyMaxLifetimeMs = 30 * DAY
    inputs.apiKeys = { live: 1, withoutExpiry: 0, lifetimesMs: [30 * DAY + 900] }
    expect(statusOf(inputs, 'api-key-lifetime', 'hipaa')).toMatchObject({ status: 'pass', detail: 'A new API key expires within 30 days of being made, and the API key in use expires within that.' })
  })

  it('api-key-lifetime: fails without a maximum, with a longer one, or with keys in use that outlive it', () => {
    const inputs = clean()
    inputs.auth.apiKeyMaxLifetimeMs = 0
    expect(statusOf(inputs, 'api-key-lifetime')).toMatchObject({
      status: 'fail',
      detail: 'No maximum lifetime applies, so an API key made without an expiry works until someone revokes it.',
      fix: 'Set `apiKeys: { maxLifetime: 90 * 24 * 60 * 60_000 }` (90 days) in config/auth.ts, or leave it unset under a compliance profile, which uses 90 days.',
    })
    inputs.auth.apiKeyMaxLifetimeMs = 365 * DAY
    expect(statusOf(inputs, 'api-key-lifetime', 'hipaa')).toMatchObject({
      status: 'fail',
      detail: 'An API key may live 365 days; the HIPAA profile asks for 90 days or less.',
      fix: 'Lower `apiKeys.maxLifetime` in config/auth.ts to 90 days (`90 * 24 * 60 * 60_000`) or less.',
    })

    inputs.auth.apiKeyMaxLifetimeMs = 90 * DAY
    inputs.apiKeys = { live: 5, withoutExpiry: 2, lifetimesMs: [365 * DAY, 90 * DAY + 500, 10 * DAY] }
    const keys = statusOf(inputs, 'api-key-lifetime')
    expect(keys.status).toBe('fail')
    expect(keys.detail).toBe('2 API keys in use never expire, and 1 lives longer than 90 days. A key made before the maximum applied keeps the expiry it was made with.')
    expect(keys.fix).toBe('Rotate each with `rotateApiKey(id)`, with `overlapSeconds` if its clients need time to move: the replacement expires within the maximum. Revoke any key nothing uses.')
    inputs.apiKeys = { live: 1, withoutExpiry: 1, lifetimesMs: [] }
    expect(statusOf(inputs, 'api-key-lifetime').detail).toBe('1 API key in use never expires. A key made before the maximum applied keeps the expiry it was made with.')

    // A maximum that cannot be read is a failure, with the reason it gave.
    inputs.auth.apiKeyMaxLifetimeInvalid = '[auth] auth.apiKeys.maxLifetime must be a whole number of milliseconds, up to 100 years (90 * 24 * 60 * 60_000 is 90 days), or false for no maximum, got "90d".'
    expect(statusOf(inputs, 'api-key-lifetime')).toMatchObject({ status: 'fail', detail: inputs.auth.apiKeyMaxLifetimeInvalid })
  })

  it('api-key-lifetime: asks a person to confirm the keys when they cannot be counted, and never passes on odd inputs', () => {
    const inputs = clean()
    inputs.apiKeys = { unreadable: 'There is no SQLite database at database/stacks.sqlite.' }
    expect(statusOf(inputs, 'api-key-lifetime')).toMatchObject({
      status: 'manual',
      detail: 'A new API key expires within 90 days of being made. The API keys already made could not be counted: There is no SQLite database at database/stacks.sqlite.',
      fix: 'Run `buddy compliance:check` where it can reach the app\'s database, or confirm by hand that every API key in use expires within 90 days.',
    })
    for (const odd of [undefined, null, 'none', { live: '2', withoutExpiry: 0, lifetimesMs: [] }, { live: 1, withoutExpiry: 0 }])
      expect(statusOf({ ...inputs, apiKeys: odd as never }, 'api-key-lifetime').status).toBe('manual')
    for (const odd of [undefined, '90', Number.NaN, -1])
      expect(statusOf({ ...inputs, auth: { ...inputs.auth, apiKeyMaxLifetimeMs: odd as never } }, 'api-key-lifetime').status).toBe('fail')
  })

  it('audit-trail: names each identity model with no audit trait', () => {
    const inputs = clean()
    inputs.identityModels = [{ name: 'User', audit: false, activityLog: true }, { name: 'Author', audit: false, activityLog: false }]
    const result = statusOf(inputs, 'audit-trail')
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('Author')
    expect(result.detail).not.toContain('User')

    inputs.identityModels = []
    expect(statusOf(inputs, 'audit-trail').status).toBe('manual')
  })

  it('backups: fails without an offsite destination or with one it cannot use', () => {
    const inputs = clean()
    inputs.backup = { ...inputs.backup, destination: null }
    expect(statusOf(inputs, 'backups').status).toBe('fail')
    inputs.backup = { ...inputs.backup, destination: './backups', invalid: 'Backup destination must be `s3://bucket/prefix` or `disk://name/prefix`' }
    expect(statusOf(inputs, 'backups').detail).toContain('s3://bucket/prefix')
  })

  it('backup-encryption: fails without a usable backup key (stacksjs/stacks#3617)', () => {
    const inputs = clean()
    expect(statusOf(inputs, 'backup-encryption').detail).toContain('backup key 0123456789abcdef')
    inputs.backup = { ...inputs.backup, key: null }
    expect(statusOf(inputs, 'backup-encryption')).toMatchObject({ status: 'fail', fix: expect.stringContaining('buddy db:backup-key') })
    inputs.backup = { ...inputs.backup, keyInvalid: 'DB_BACKUP_KEY must be `base64:` followed by 32 random bytes in base64.' }
    expect(statusOf(inputs, 'backup-encryption').detail).toContain('cannot be used: DB_BACKUP_KEY must be')
  })

  it('backup-recent: a dump from the last day passes, an older one fails, none is for a person to check', () => {
    const inputs = clean()
    expect(statusOf(inputs, 'backup-recent').detail).toBe('The newest dump was taken 3 hours ago: 2030-01-04T02-30-00-000.postgres.sql.gz.enc, 12 tables and 3400 rows, encrypted.')
    inputs.backup = { ...inputs.backup, last: { ...inputs.backup.last!, ageHours: 26 } }
    expect(statusOf(inputs, 'backup-recent').status).toBe('pass')
    inputs.backup = { ...inputs.backup, last: { ...inputs.backup.last!, ageHours: 50 } }
    expect(statusOf(inputs, 'backup-recent')).toMatchObject({ status: 'fail', detail: expect.stringContaining('2 days and 2 hours old') })
    inputs.backup = { ...inputs.backup, last: null }
    expect(statusOf(inputs, 'backup-recent')).toMatchObject({ status: 'manual', detail: 'No dump with a manifest is in /var/www/app-shared/backups.' })
  })

  it('restore-test: a passing test from the last month passes; a failed or stale one fails', () => {
    const inputs = clean()
    expect(statusOf(inputs, 'restore-test').status).toBe('pass')
    inputs.backup = { ...inputs.backup, lastRestoreTest: { ...inputs.backup.lastRestoreTest!, passed: false, problems: ['patients: 5 rows in the backup, 2 after the restore.'] } }
    expect(statusOf(inputs, 'restore-test')).toMatchObject({ status: 'fail', detail: 'The last restore test, 3 days ago, failed: patients: 5 rows in the backup, 2 after the restore.' })
    inputs.backup = { ...inputs.backup, lastRestoreTest: { ...inputs.backup.lastRestoreTest!, passed: true, ageDays: 40 } }
    expect(statusOf(inputs, 'restore-test').status).toBe('fail')
    inputs.backup = { ...inputs.backup, lastRestoreTest: null }
    expect(statusOf(inputs, 'restore-test').status).toBe('manual')
  })

  it('log-redaction: on unless config/logging.ts turns it off, and naming the keys it adds (stacksjs/stacks#3612)', () => {
    const inputs = clean()
    expect(statusOf(inputs, 'log-redaction')).toMatchObject({ status: 'pass', soc2: ['CC6.1'], hipaa: ['164.308(a)(5)(ii)(D)', '164.312(a)(1)'] })
    expect(statusOf(inputs, 'log-redaction').detail).toContain('`encrypted: true`')
    inputs.logRedaction = { enabled: true, keys: ['diagnosis', '/^mrn$/'], ignored: [] }
    expect(statusOf(inputs, 'log-redaction').detail).toContain('the 2 keys config/logging.ts adds (diagnosis, /^mrn$/)')
    inputs.logRedaction = { enabled: true, keys: ['diagnosis'], ignored: [] }
    expect(statusOf(inputs, 'log-redaction').detail).toContain('the key config/logging.ts adds (diagnosis)')

    // A key the logger skips is a value it writes as it is.
    inputs.logRedaction = { enabled: true, keys: [], ignored: ['keys: "diagnosis"'] }
    expect(statusOf(inputs, 'log-redaction')).toMatchObject({ status: 'fail', detail: expect.stringContaining('keys: "diagnosis"') })

    inputs.logRedaction = { enabled: false, keys: ['diagnosis'], ignored: [] }
    expect(statusOf(inputs, 'log-redaction', 'hipaa')).toMatchObject({ status: 'fail', fix: 'Remove `enabled: false` from `scrub` in config/logging.ts.' })
  })

  it('log-retention: holds the standard\'s minimum, and 0 keeps everything', () => {
    const inputs = clean()
    inputs.logRetentionDays = 400
    expect(statusOf(inputs, 'log-retention', 'soc2').status).toBe('pass')
    expect(statusOf(inputs, 'log-retention', 'hipaa').status).toBe('fail')
    expect(statusOf(inputs, 'log-retention', 'hipaa').detail).toContain('2192')
    inputs.logRetentionDays = 0
    expect(statusOf(inputs, 'log-retention', 'hipaa').status).toBe('pass')
  })

  it('audit-retention: holds the standard\'s minimum, and 0 keeps every row (stacksjs/stacks#3611)', () => {
    const inputs = clean()
    expect(statusOf(inputs, 'audit-retention', 'soc2').status).toBe('pass')
    expect(statusOf(inputs, 'audit-retention', 'soc2').detail).toContain('`buddy audit-log:verify`')
    // The soc2 default is a year short of what HIPAA asks for.
    expect(statusOf(inputs, 'audit-retention', 'hipaa').status).toBe('fail')
    expect(statusOf(inputs, 'audit-retention', 'hipaa').fix).toContain('AUDIT_RETENTION_DAYS) to at least 2192')
    inputs.auditRetentionDays = 2192
    expect(statusOf(inputs, 'audit-retention', 'hipaa').status).toBe('pass')
    inputs.auditRetentionDays = 0
    expect(statusOf(inputs, 'audit-retention', 'hipaa')).toMatchObject({ status: 'pass', detail: 'Audit rows are never pruned. `buddy audit-log:verify` checks that none was edited or deleted.' })
    // Under GDPR Art. 5(1)(e), keeping logs or audit rows forever (0) fails storage limitation.
    expect(statusOf(inputs, 'audit-retention', 'gdpr').status).toBe('fail')
    expect(statusOf(inputs, 'audit-retention', 'gdpr').detail).toContain('Art. 5(1)(e)')
    inputs.logRetentionDays = 0
    expect(statusOf(inputs, 'log-retention', 'gdpr').status).toBe('fail')
    expect(statusOf(inputs, 'log-retention', 'gdpr').detail).toContain('Art. 5(1)(e)')
  })

  it('gdpr-declarations and processing-register: enforce valid declarations, lawful basis and a fresh Article 30 register under GDPR', () => {
    const inputs = clean()
    inputs.gdpr = {
      models: 2,
      problems: [],
      withoutLawfulBasis: [],
      withRetention: 1,
      register: { file: 'database/processing-register.md', fresh: true },
    }
    expect(statusOf(inputs, 'gdpr-declarations', 'gdpr').status).toBe('pass')
    expect(statusOf(inputs, 'processing-register', 'gdpr').status).toBe('pass')

    // Missing lawful basis fails under GDPR, while valid declarations still pass under SOC 2.
    inputs.gdpr.withoutLawfulBasis = ['Order']
    expect(statusOf(inputs, 'gdpr-declarations', 'gdpr').status).toBe('fail')
    expect(statusOf(inputs, 'gdpr-declarations', 'gdpr').detail).toContain('Order')
    expect(statusOf(inputs, 'gdpr-declarations', 'soc2').status).toBe('pass')

    // Broken declarations fail under every profile.
    inputs.gdpr.problems = [{ model: 'Order', message: 'status is a NOT NULL enum with no anonymize value' }]
    expect(statusOf(inputs, 'gdpr-declarations', 'soc2').status).toBe('fail')
    expect(statusOf(inputs, 'gdpr-declarations', 'gdpr').status).toBe('fail')

    // Stale register fails under every profile; missing register fails only under GDPR.
    inputs.gdpr.problems = []
    inputs.gdpr.withoutLawfulBasis = []
    inputs.gdpr.register = { file: 'database/processing-register.md', fresh: false }
    expect(statusOf(inputs, 'processing-register', 'soc2').status).toBe('fail')
    expect(statusOf(inputs, 'processing-register', 'gdpr').status).toBe('fail')

    inputs.gdpr.register = { file: null, fresh: false }
    expect(statusOf(inputs, 'processing-register', 'soc2').status).toBe('pass')
    expect(statusOf(inputs, 'processing-register', 'gdpr').status).toBe('fail')
  })
})

describe('the text report', () => {
  it('says which standard it checked and why, and leads failures with the fix', () => {
    const inputs = clean()
    inputs.backup = { ...inputs.backup, destination: null }
    const text = formatComplianceReport(runComplianceChecks(inputs, { profile: 'soc2', configured: false }))
    expect(text).toContain('SOC 2')
    expect(text).toContain('config/compliance.ts sets no profile')
    expect(text).toMatch(/FAIL\s+backups/)
    // Detail and fix lines start under the title, not under the id.
    const row = text.split('\n').findIndex(line => /FAIL\s+backups/.test(line))
    expect(text.split('\n')[row + 1]!.search(/\S/)).toBe(text.split('\n')[row]!.indexOf('Database backups'))
    expect(text).toContain('Fix: ')
    expect(text).toContain('20 passed, 1 failed, 1 to check by hand')
    expect(text).not.toMatch(/[–—]/)

    const gdprText = formatComplianceReport(runComplianceChecks({
      ...clean(),
      gdpr: { models: 1, problems: [], withoutLawfulBasis: [], withRetention: 1, register: { file: 'database/processing-register.md', fresh: true } },
    }, { profile: 'gdpr', configured: 'gdpr' }))
    expect(gdprText).toContain('Checked against GDPR (the profile in config/compliance.ts).')
    expect(gdprText).toContain('[Art. 30]')
    expect(gdprText).toContain('21 passed, 0 failed, 1 to check by hand')
  })
})

it('retains other findings and fails the report when one input cannot be read', () => {
  const inputs = clean()
  Object.defineProperty(inputs, 'identityModels', { get() { throw new Error('private fixture details') } })
  const report = runComplianceChecks(inputs, { profile: 'soc2' })
  expect(report.summary).toEqual({ pass: 20, fail: 1, manual: 1 })
  expect(report.checks.find(check => check.id === 'audit-trail')?.status).toBe('fail')
  expect(report.checks.at(-1)?.id).toBe('processing-register')
  expect(complianceExitCode(report)).toBe(1)
  expect(JSON.stringify(report)).not.toContain('private fixture details')
})

it('does not count invalid retention windows as meeting a profile minimum', () => {
  for (const value of [Infinity, 2192.5, Number.MAX_VALUE, '2192' as never]) {
    const inputs = { ...clean(), logRetentionDays: value, auditRetentionDays: value }
    const report = runComplianceChecks(inputs, { profile: 'soc2' })
    expect(report.checks.filter(check => check.status === 'fail').map(check => check.id)).toEqual(['log-retention', 'audit-retention'])
  }
})

it('asks for manual verification when the lifetime data cannot account for every active API key', () => {
  for (const apiKeys of [
    { live: 2, withoutExpiry: 0, lifetimesMs: [DAY] },
    { live: 0, withoutExpiry: 0, lifetimesMs: [DAY] },
    { live: 1, withoutExpiry: 0, lifetimesMs: [-DAY] },
    { live: -1, withoutExpiry: -1, lifetimesMs: [] },
  ]) {
    expect(statusOf({ ...clean(), apiKeys }, 'api-key-lifetime').status).toBe('manual')
  }
})

it('rejects unsupported requested and configured profiles before evaluating checks', () => {
  expect(() => runComplianceChecks(clean(), { profile: 'other' as never })).toThrow('profile')
  expect(() => runComplianceChecks(clean(), { profile: 'soc2', configured: 'constructor' as never })).toThrow('profile')
})

it('shows short timeouts and small overruns without rounding them to zero or the limit', () => {
  const inputs = clean()
  inputs.auth.idleTimeoutMs = 1500
  inputs.auth.sessionLifetimeMs = DAY + 1
  inputs.auth.apiKeyMaxLifetimeMs = 90 * DAY + 1000
  expect(statusOf(inputs, 'idle-timeout').detail).toContain('1.5 seconds')
  expect(statusOf(inputs, 'session-lifetime').detail).toContain('24 hours and 0.001 seconds')
  expect(statusOf(inputs, 'api-key-lifetime').detail).toContain('90 days and 1 second')
})
