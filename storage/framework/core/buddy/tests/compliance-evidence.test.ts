/**
 * `buddy compliance:evidence` run for real in a scratch project
 * (stacksjs/stacks#3626): it writes every file in the bundle, each file names
 * the criteria it supports, and each one reflects a setting changed between
 * two runs.
 *
 * Which criteria each file supports is pinned in
 * `core/compliance/tests/evidence.test.ts`; this file proves the collecting:
 * config, models, env, the database, the backups directory and a live URL.
 */
import type { EvidenceFile, EvidenceId } from '@stacksjs/compliance'
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { EVIDENCE_ITEMS, evidenceCriteria } from '@stacksjs/compliance'
import { apiKeyLifetime, newPasswordPolicy, secondFactorPolicy } from '../src/compliance-evidence'

const root = resolve(import.meta.dir, '../../../../..')
const CLI = join(root, 'storage/framework/core/buddy/src/cli.ts')
// 32 distinct bytes: the app-key check refuses a key of repeated bytes.
const KEY = 'base64:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
const BACKUP_KEY = `base64:${'b'.repeat(43)}=`
const OTHER_BACKUP_KEY = `base64:${'c'.repeat(43)}=`
const made: string[] = []

type Bundle = Record<EvidenceId, EvidenceFile<any>>
interface Run { code: number, stdout: string, stderr: string }

function write(directory: string, files: Record<string, string>): void {
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, file)), { recursive: true })
    writeFileSync(join(directory, file), body)
  }
}

/** A user model with this password rule, hashing with these Bun.password options. */
function userModel(rule: string, hashing: string, gdprPurpose = 'Account sign-in'): string {
  return [
    `import { schema } from '@stacksjs/validation'`,
    '',
    'export default {',
    `  name: 'User', table: 'users', traits: { useAuth: true, useAudit: true, gdpr: { basis: 'contract', purpose: '${gdprPurpose}' } },`,
    `  attributes: { email: { personal: true }, password: { validation: { rule: ${rule} } } },`,
    `  set: { password: (attributes: { password: string }) => Bun.password.hashSync(attributes.password, ${hashing}) },`,
    '}',
    '',
  ].join('\n')
}

const directory = mkdtempSync(join(tmpdir(), 'buddy-evidence-'))
made.push(directory)
const database = join(directory, 'database/stacks.sqlite')
// A shell's env and the database, nothing from this repository's `.env`.
const env = {
  PATH: process.env.PATH ?? '',
  HOME: process.env.HOME ?? '',
  TMPDIR: process.env.TMPDIR ?? tmpdir(),
  APP_KEY: KEY,
  APP_ENV: 'test',
  DB_CONNECTION: 'sqlite',
  DB_DATABASE_PATH: database,
  DB_QUERY_LOGGING_ENABLED: 'false',
}

mkdirSync(join(directory, 'storage/framework/core'), { recursive: true })
mkdirSync(join(directory, 'database'), { recursive: true })
symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir')
symlinkSync(join(root, 'storage/framework/core/buddy'), join(directory, 'storage/framework/core/buddy'), 'dir')
write(directory, {
  'package.json': '{"name":"compliance-evidence-fixture","private":true}',
  'bunfig.toml': 'preload = []\n',
  'config/app.ts': `export default { name: 'Fixture', env: 'test', key: '${KEY}', url: 'https://app.example.com' }\n`,
  'config/compliance.ts': `export default { profile: 'soc2' }\n`,
  'config/server.ts': 'export default { security: { csp: true } }\n',
  // Unset: the soc2 profile fills in automatic logoff (stacksjs/stacks#3602).
  'config/auth.ts': 'export default {}\n',
  'config/database.ts': `export default { default: 'sqlite', backups: { destination: 's3://fixture-backups/db', key: '${BACKUP_KEY}' }, connections: { sqlite: { database: ${JSON.stringify(database)} } } }\n`,
  'config/logging.ts': 'export default { retentionDays: 400 }\n',
  'app/Models/User.ts': userModel('schema.string().min(8).max(255)', `{ algorithm: 'bcrypt', cost: 4 }`),
})

function seed(stage: 'accounts' | 'audit'): void {
  const child = Bun.spawnSync([process.execPath, `--config=${join(directory, 'bunfig.toml')}`, '--no-env-file', join(import.meta.dir, 'fixtures/compliance-evidence-seed.ts'), stage], {
    cwd: join(root, 'storage/framework/core/buddy'), env, stdout: 'pipe', stderr: 'pipe',
  })
  expect(child.exitCode, `${child.stdout}\n${child.stderr}`).toBe(0)
}

/** The CLI, run without blocking this process: the URL it probes is served from here. */
async function evidence(args: string[], extra: Record<string, string> = {}): Promise<Run> {
  const child = Bun.spawn([process.execPath, '--no-env-file', CLI, 'compliance:evidence', ...args], {
    cwd: directory, env: { ...env, ...extra }, stdout: 'pipe', stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr }
}

function summary(run: Run): { directory: string, profile: string, collectedAt: string, files: Array<{ file: string, status: string, reason?: string }> } {
  try {
    return JSON.parse(run.stdout)
  }
  catch {
    throw new Error(`not JSON (exit ${run.code}):\n${run.stdout}\n${run.stderr}`)
  }
}

function bundle(out: string): Bundle {
  return Object.fromEntries(EVIDENCE_ITEMS.map(item => [item.id, JSON.parse(readFileSync(join(out, item.file), 'utf8'))])) as Bundle
}

// What the probed URL answers; each test sets its own.
let answer: Record<string, string> = {}
const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok', { headers: answer }) })

afterAll(() => {
  site.stop(true)
  for (const entry of made) rmSync(entry, { recursive: true, force: true })
})

describe('buddy compliance:evidence', () => {
  let first: Bundle

  it('writes every file, each naming the criteria it supports, readable by the owner only', async () => {
    seed('accounts')
    answer = { 'x-frame-options': 'DENY', 'content-security-policy': `default-src 'self'` }
    const out = join(directory, 'bundle-1')
    const run = await evidence(['--json', '--url', site.url.href, '--out', out])
    const result = summary(run)

    // No audit tables yet: that file says so, and the run fails.
    expect(run.code).toBe(1)
    expect(result.directory).toBe(out)
    expect(result.profile).toBe('soc2')
    expect(result.files.map(file => [file.file, file.status])).toEqual(EVIDENCE_ITEMS.map(item => [item.file, item.id === 'audit-log' ? 'unavailable' : 'collected']))
    expect(result.files.find(file => file.file === 'audit-log.json')?.reason).toBe('None of the audit tables (model_audits, auth_privileged_audits, security_events) is in this database. Run `buddy migrate`.')

    expect(readdirSync(out).sort()).toEqual([...EVIDENCE_ITEMS.map(item => item.file), 'README.md'].sort())
    expect(statSync(out).mode & 0o777).toBe(0o700)
    for (const file of readdirSync(out))
      expect([file, statSync(join(out, file)).mode & 0o777]).toEqual([file, 0o600])

    first = bundle(out)
    for (const item of EVIDENCE_ITEMS) {
      const file = first[item.id]
      expect(file.evidence).toEqual({
        id: item.id,
        title: item.title,
        supports: evidenceCriteria(item),
        collectedAt: result.collectedAt,
        collectedBy: 'buddy compliance:evidence',
        app: { name: 'Fixture', url: 'https://app.example.com', env: 'test' },
      })
    }
    const readme = readFileSync(join(out, 'README.md'), 'utf8')
    expect(readme).toContain('| `audit-log.json` (not collected) |')
    expect(readme).toContain('| `authentication.json` | The idle timeout')

    expect(first['compliance-check'].data).toMatchObject({ version: 1, profile: 'soc2', configured: 'soc2' })
    expect(first.authentication.data.sessions).toMatchObject({ idleTimeoutMinutes: 15, sessionLifetimeMinutes: 720, rememberMe: false })
    expect(first.authentication.data.sessionCookie).toMatchObject({ httpOnly: true, sameSite: 'Lax' })
    expect(first.authentication.data.passwords).toEqual([{ model: 'User', minLength: 8, maxLength: 255, hashing: { algorithm: 'bcrypt', cost: 4 } }])
    // The project sets a SOC 2 profile and no `auth.passwordPolicy`, so the profile's policy (stacksjs/stacks#3604).
    expect(first.authentication.data.passwordPolicy).toMatchObject({
      appliesTo: ['registration', 'password reset', 'password change'],
      minLength: 12,
      maxLength: 255,
      breachCheck: { endpoint: 'https://api.pwnedpasswords.com/range/', timeoutMs: 3000 },
      history: 5,
    })
    // No `auth.apiKeys.maxLifetime` either, so the profile's 90 days, and the
    // auth tables are migrated with no key made yet (stacksjs/stacks#3607).
    expect(first.authentication.data.apiKeys).toEqual({
      maxLifetimeDays: 90,
      madeWithoutExpiry: 'Given one: it expires the maximum lifetime after it is made. A later expiry is refused.',
      inUse: { live: 0, withoutExpiry: 0, longestLifetimeDays: null },
    })
    expect(first.transport.data).toEqual({
      url: site.url.href,
      encrypted: false,
      response: { status: 200, location: null },
      headers: {
        'strict-transport-security': null,
        'content-security-policy': `default-src 'self'`,
        'content-security-policy-report-only': null,
        'x-frame-options': 'DENY',
        'x-content-type-options': null,
        'referrer-policy': null,
        'cross-origin-opener-policy': null,
        'permissions-policy': null,
      },
      tls: null,
      plainHttp: null,
    })
    expect(first['access-review'].data.users.map((user: { email: string }) => user.email)).toEqual(['ada@example.com'])
    expect(first['access-review'].data.findings).toMatchObject({ withoutMfa: 0, neverSignedIn: 0 })
    expect(first.backups.data).toMatchObject({ destination: 's3://fixture-backups/db', newestDump: null, newestRestoreTest: null })
    expect(first.backups.data.encryptionKey.id).toMatch(/^[0-9a-f]{16}$/)
    expect(JSON.stringify(first.backups.data)).not.toContain(BACKUP_KEY.slice(7, 20))
    expect(first.retention.data).toMatchObject({
      logFiles: { days: 400, source: 'retentionDays in config/logging.ts' },
      auditRows: { days: 366, source: 'the soc2 compliance profile' },
      activityFeed: { days: 366, source: 'the soc2 compliance profile' },
    })
  }, 120_000)

  it('reflects a changed setting in every file', async () => {
    write(directory, {
      'config/auth.ts': 'export default { idleTimeout: 30 * 60_000, passkeys: { enabled: true }, magicLink: { enabled: true, expire: 10 } }\n',
      'config/database.ts': `export default { default: 'sqlite', backups: { destination: 's3://fixture-backups/db', key: '${OTHER_BACKUP_KEY}' }, connections: { sqlite: { database: ${JSON.stringify(database)} } } }\n`,
      'app/Models/User.ts': userModel('schema.string().min(12).max(128)', `{ algorithm: 'argon2id', memoryCost: 4096, timeCost: 2 }`, 'Account sign-in and security auditing'),
    })
    seed('audit')

    const dumps = join(directory, 'shared-backups')
    const dump = '2030-01-04T02-30-00-000.sqlite.sqlite.enc'
    const testedAt = new Date(Date.now() - 86_400_000).toISOString()
    write(dumps, {
      [dump]: 'ciphertext',
      [`${dump}.json`]: JSON.stringify({
        version: 1, file: dump, engine: 'sqlite', database: 'stacks.sqlite', createdAt: new Date(Date.now() - 3_600_000).toISOString(),
        bytes: 10, sha256: 'a'.repeat(64), encrypted: true, keyId: '0123456789abcdef', tables: { users: 2 },
      }),
      'receipts/2030-01-04T05-00-00-000.json': JSON.stringify({ testedAt, passed: true, problems: [] }),
    })
    answer = { 'x-frame-options': 'SAMEORIGIN', 'strict-transport-security': 'max-age=63072000' }

    const out = join(directory, 'bundle-2')
    const run = await evidence(['--json', '--url', site.url.href, '--out', out], { LOG_RETENTION_DAYS: '500', ACTIVITY_RETENTION_DAYS: '30', DB_BACKUP_DIR: dumps })
    expect([run.code, summary(run).files.filter(file => file.status !== 'collected')]).toEqual([0, []])
    const second = bundle(out)

    for (const item of EVIDENCE_ITEMS)
      expect([item.id, JSON.stringify(second[item.id].data) === JSON.stringify(first[item.id].data)]).toEqual([item.id, false])

    const status = (files: Bundle, id: string) => files['compliance-check'].data.checks.find((check: { id: string }) => check.id === id)?.status
    expect([status(first, 'backup-recent'), status(second, 'backup-recent')]).toEqual(['manual', 'pass'])

    expect(second.authentication.data.sessions).toMatchObject({ idleTimeoutMinutes: 30, sessionLifetimeMinutes: 720 })
    // The project sets a SOC 2 profile and no `auth.mfa`, so every account must have a second factor.
    expect(second.authentication.data.signIn).toEqual({ password: true, twoFactor: 'required of every account', passkeys: true, magicLink: { linkExpiresMinutes: 10 } })
    expect(second.authentication.data.passwords).toEqual([{
      model: 'User', minLength: 12, maxLength: 128,
      hashing: { algorithm: 'argon2id', version: 19, memoryKiB: 4096, iterations: 2, parallelism: 1 },
    }])
    // The key the seed made with no expiry, as one made before the maximum would be.
    expect(second.authentication.data.apiKeys.inUse).toEqual({ live: 1, withoutExpiry: 1, longestLifetimeDays: null })
    expect(status(second, 'api-key-lifetime')).toBe('fail')

    expect(second.transport.data.headers).toMatchObject({ 'x-frame-options': 'SAMEORIGIN', 'strict-transport-security': 'max-age=63072000', 'content-security-policy': null })

    expect(second['access-review'].data.users.map((user: { email: string }) => user.email)).toEqual(['ada@example.com', 'grace@example.com'])
    expect(second['access-review'].data.findings).toMatchObject({ withoutMfa: 1, neverSignedIn: 1 })

    expect(second.backups.data.encryptionKey.id).not.toBe(first.backups.data.encryptionKey.id)
    expect(second.backups.data).toMatchObject({ directory: dumps, newestDump: { file: dump, encrypted: true, tables: { users: 2 } }, newestRestoreTest: { file: '2030-01-04T05-00-00-000.json', testedAt, passed: true } })

    expect(second['audit-log'].status).toBe('collected')
    expect(second['audit-log'].data.intact).toBe(true)
    expect(second['audit-log'].data.chains.find((chain: { chain: string }) => chain.chain === 'model_audits')).toMatchObject({ status: 'ok', checked: 1 })

    expect(second.retention.data).toMatchObject({
      logFiles: { days: 500, source: 'env LOG_RETENTION_DAYS' },
      auditRows: { days: 366, source: 'the soc2 compliance profile' },
      activityFeed: { days: 30, source: 'env ACTIVITY_RETENTION_DAYS' },
    })
  }, 120_000)

  it.skipIf(!Bun.which('openssl'))('records the TLS session and certificate an HTTPS URL presents, and why one does not validate', async () => {
    const keys = mkdtempSync(join(tmpdir(), 'buddy-evidence-tls-'))
    made.push(keys)
    const cert = join(keys, 'cert.pem')
    const openssl = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(keys, 'key.pem'), '-out', cert,
      '-days', '30', '-subj', '/CN=evidence.test', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdout: 'pipe', stderr: 'pipe' })
    expect(openssl.exitCode, openssl.stderr.toString()).toBe(0)
    const secure = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: readFileSync(cert, 'utf8'), key: readFileSync(join(keys, 'key.pem'), 'utf8') },
      fetch: () => new Response('ok', { headers: { 'strict-transport-security': 'max-age=63072000; includeSubDomains' } }),
    })
    try {
      const url = `https://127.0.0.1:${secure.port}/`

      // Self-signed and not trusted: the reason is recorded, and nothing
      // behind the certificate is read, since anyone could have answered.
      const untrusted = join(directory, 'bundle-tls-untrusted')
      const refused = await evidence(['--json', '--url', url, '--out', untrusted])
      expect(summary(refused).files.find(file => file.file === 'transport.json')?.status).toBe('collected')
      expect(bundle(untrusted).transport.data).toEqual({
        url,
        encrypted: true,
        response: null,
        headers: null,
        tls: { protocol: null, cipher: null, authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT', certificate: null },
        plainHttp: null,
      })

      // Trusted the way a private CA would be: the session, certificate and headers.
      const trusted = join(directory, 'bundle-tls-trusted')
      const run = await evidence(['--json', '--url', url, '--out', trusted], { NODE_EXTRA_CA_CERTS: cert })
      expect(summary(run).files.find(file => file.file === 'transport.json')?.status).toBe('collected')
      const transport = bundle(trusted).transport.data
      expect(transport).toMatchObject({ url, encrypted: true, response: { status: 200 }, plainHttp: null })
      expect(transport.headers['strict-transport-security']).toBe('max-age=63072000; includeSubDomains')
      expect(transport.tls.protocol).toMatch(/^TLSv1\.[23]$/)
      expect([transport.tls.authorized, transport.tls.authorizationError]).toEqual([true, null])
      expect(transport.tls.certificate).toMatchObject({ subject: 'evidence.test', altNames: 'IP Address:127.0.0.1' })
      expect(transport.tls.certificate.daysLeft).toBeGreaterThanOrEqual(28)
      expect(transport.tls.certificate.daysLeft).toBeLessThanOrEqual(30)
      expect(transport.tls.certificate.sha256Fingerprint).toMatch(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/)
    }
    finally {
      secure.stop(true)
    }
  }, 120_000)

  it('writes to a new dated directory by default, says what it could not collect, and never mixes two bundles', async () => {
    const run = await evidence(['--url', 'http://127.0.0.1:1/'])
    expect(run.code).toBe(1)
    const written = readdirSync(join(directory, 'storage/compliance/evidence'))
    expect(written).toHaveLength(1)
    expect(written[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/)
    expect(run.stdout).toContain(`Evidence for SOC 2 written to storage/compliance/evidence/${written[0]}`)
    expect(run.stdout).toMatch(/MISSING\s+transport\.json\s+Could not reach http:\/\/127\.0\.0\.1:1\//)
    expect(run.stdout).toMatch(/OK\s+audit-log\.json/)
    expect(run.stdout).toContain('1 of 8 files could not be collected; each says why.')

    const out = join(directory, 'bundle-1')
    const before = readFileSync(join(out, 'README.md'), 'utf8')
    const again = await evidence(['--url', site.url.href, '--out', out])
    expect(again.code).toBe(9)
    expect(again.stdout + again.stderr).toContain(`${out} already holds files. Choose an empty or new directory, so two bundles are never mixed.`)
    expect(readFileSync(join(out, 'README.md'), 'utf8')).toBe(before)
  }, 120_000)

  it('collects against --profile, while retention stays what the app\'s own profile prunes to', async () => {
    const out = join(directory, 'bundle-hipaa')
    const run = await evidence(['--json', '--profile', 'hipaa', '--url', site.url.href, '--out', out])
    expect([run.code, summary(run).profile]).toEqual([0, 'hipaa'])
    const files = bundle(out)
    expect(files['compliance-check'].data).toMatchObject({ profile: 'hipaa', configured: 'soc2' })
    expect(files.retention.data.auditRows).toEqual({ days: 366, source: 'the soc2 compliance profile' })
    expect(readFileSync(join(out, 'README.md'), 'utf8')).toContain('against HIPAA.')
    expect(existsSync(join(out, 'audit-log.json'))).toBe(true)
  }, 120_000)
})

describe('the password policy, in the bundle (stacksjs/stacks#3604)', () => {
  it('says what a new password must meet and what the breach check sends, and never reads a broken setting as no policy', () => {
    const policy = newPasswordPolicy(() => ({ minLength: 14, maxLength: 255, breached: { endpoint: 'https://breaches.example.com/range/', timeoutMs: 1500 }, history: 3 }))
    expect(policy).toMatchObject({ minLength: 14, history: 3, breachCheck: { endpoint: 'https://breaches.example.com/range/', timeoutMs: 1500 } })
    expect(policy.breachCheck.sends).toContain('first 5 characters')
    expect(policy.breachCheck.whenUnavailable).toContain('accepted')
    expect(newPasswordPolicy(() => ({ minLength: 8, maxLength: 255, breached: false, history: 0 }))).toMatchObject({ minLength: 8, breachCheck: null, history: 0 })
    expect(newPasswordPolicy(() => { throw new Error('[auth] auth.passwordPolicy.minLength must be a whole number from 8 to 255, got 6.') }))
      .toEqual({ unreadable: '[auth] auth.passwordPolicy.minLength must be a whole number from 8 to 255, got 6.' })
  })
})

describe('the longest an API key may live, in the bundle (stacksjs/stacks#3607)', () => {
  it('gives the maximum and the keys in use, and never reads a broken setting as no maximum', () => {
    const DAY = 86_400_000
    // The longest to the hundredth of a day: 90 days and 6 hours.
    expect(apiKeyLifetime(() => 30 * DAY, { live: 3, withoutExpiry: 1, lifetimesMs: [7 * DAY, 90 * DAY + 6 * 3_600_000] })).toEqual({
      maxLifetimeDays: 30,
      madeWithoutExpiry: 'Given one: it expires the maximum lifetime after it is made. A later expiry is refused.',
      inUse: { live: 3, withoutExpiry: 1, longestLifetimeDays: 90.25 },
    })
    // Null: no maximum, so a key made without an expiry works until someone revokes it.
    expect(apiKeyLifetime(() => 0, { live: 0, withoutExpiry: 0, lifetimesMs: [] })).toEqual({
      maxLifetimeDays: null,
      madeWithoutExpiry: 'Never expires.',
      inUse: { live: 0, withoutExpiry: 0, longestLifetimeDays: null },
    })
    expect(apiKeyLifetime(() => { throw new Error('[auth] auth.apiKeys.maxLifetime must be a whole number of milliseconds, got "90d".') }, { unreadable: 'There is no SQLite database at database/stacks.sqlite.' })).toEqual({
      unreadable: '[auth] auth.apiKeys.maxLifetime must be a whole number of milliseconds, got "90d".',
      inUse: { unreadable: 'There is no SQLite database at database/stacks.sqlite.' },
    })
  })
})

describe('who must have a second factor, in the bundle (stacksjs/stacks#3601)', () => {
  it('says it in words, and never reads a broken setting as optional', () => {
    expect(secondFactorPolicy(() => true)).toBe('required of every account')
    expect(secondFactorPolicy(() => false)).toBe('optional, per user')
    expect(secondFactorPolicy(() => ({ roles: [] }))).toBe('optional, per user')
    expect(secondFactorPolicy(() => ({ roles: ['admin'] }))).toBe('required of the admin role, optional for others')
    expect(secondFactorPolicy(() => ({ roles: ['admin', 'owner'] }))).toBe('required of the admin, owner roles, optional for others')
    expect(secondFactorPolicy(() => { throw new Error('[auth] auth.mfa.required must be true, false or { roles: [\'...\'] }, got "yes".') })).toBe('unreadable: [auth] auth.mfa.required must be true, false or { roles: [\'...\'] }, got "yes".')
  })
})
