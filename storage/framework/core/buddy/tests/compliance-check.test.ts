/**
 * `buddy compliance:check` run for real in a scratch project
 * (stacksjs/stacks#3600): the command gathers its inputs from that project's
 * config, models, committed env files and env, and exits non-zero on a
 * failed check so a deploy can gate on it.
 *
 * The rules themselves are pinned one by one in
 * `core/compliance/tests/checks.test.ts`; this file proves the gathering, the
 * exit code and the `--json` shape.
 */
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

const root = resolve(import.meta.dir, '../../../../..')
const CLI = join(root, 'storage/framework/core/buddy/src/cli.ts')
// 32 distinct bytes: the app-key check refuses a key of repeated bytes.
const KEY = 'base64:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
const BACKUP_KEY = `base64:${'b'.repeat(43)}=`
const made: string[] = []

/** A project that passes every check, with `files` written over it. */
function project(files: Record<string, string> = {}): string {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-compliance-'))
  made.push(directory)
  mkdirSync(join(directory, 'storage/framework/core'), { recursive: true })
  symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir')
  symlinkSync(join(root, 'storage/framework/core/buddy'), join(directory, 'storage/framework/core/buddy'), 'dir')

  const all: Record<string, string> = {
    'package.json': '{"name":"compliance-fixture","private":true}',
    'bunfig.toml': 'preload = []\n',
    '.gitignore': 'node_modules\nstorage/framework/core/buddy\n',
    'config/app.ts': `export default { name: 'Fixture', key: '${KEY}', url: 'https://app.example.com' }\n`,
    'config/compliance.ts': `export default { profile: 'soc2' }\n`,
    'config/server.ts': 'export default { security: { csp: true } }\n',
    'config/auth.ts': 'export default { idleTimeout: 15 * 60_000 }\n',
    'config/database.ts': `export default { default: 'sqlite', backups: { destination: 's3://fixture-backups/db', key: '${BACKUP_KEY}' }, connections: { sqlite: { database: 'database/stacks.sqlite' } } }\n`,
    'config/logging.ts': 'export default { retentionDays: 400 }\n',
    'app/Models/User.ts': `export default { name: 'User', table: 'users', traits: { useAuth: true, useAudit: true } }\n`,
    '.env.production': 'APP_NAME=Fixture\nMAIL_PASSWORD=encrypted:BDb7t4fZ0bKk1d0aZXhhbXBsZQ==\n',
    ...files,
  }
  for (const [file, body] of Object.entries(all)) {
    mkdirSync(dirname(join(directory, file)), { recursive: true })
    writeFileSync(join(directory, file), body)
  }

  // Tracked, not committed: `git ls-files` reads the index, and a commit
  // would need an identity this machine may not have.
  for (const args of [['init', '-q'], ['add', '-A']]) {
    const git = Bun.spawnSync(['git', ...args], { cwd: directory, stdout: 'pipe', stderr: 'pipe' })
    if (git.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${git.stderr.toString()}`)
  }
  return directory
}

interface Run { code: number, stdout: string, stderr: string }

/**
 * The CLI in `directory`, with an env holding nothing but what a shell needs:
 * this test process carries the repository's `.env`, and a `DB_SSL` or
 * `LOG_RETENTION_DAYS` from there would decide checks this file means to.
 */
function check(directory: string, args: string[], env: Record<string, string> = {}): Run {
  const child = Bun.spawnSync([process.execPath, '--no-env-file', CLI, 'compliance:check', ...args], {
    cwd: directory,
    // APP_KEY because the CLI generates one at startup when the env has none.
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? tmpdir(), APP_KEY: KEY, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { code: child.exitCode ?? -1, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
}

function report(run: Run) {
  try {
    return JSON.parse(run.stdout) as { version: number, profile: string, configured: unknown, generatedAt: string, summary: Record<string, number>, checks: Array<{ id: string, status: string, detail: string, fix: string | null, soc2: string[], hipaa: string[], gdpr: string[] }> }
  }
  catch {
    throw new Error(`not JSON (exit ${run.code}):\n${run.stdout}\n${run.stderr}`)
  }
}

const failed = (run: Run) => report(run).checks.filter(check => check.status === 'fail').map(check => check.id)

const DAY = 86_400_000

/** A date as the framework writes it to SQLite, in UTC. */
const sqlDate = (date: Date | null | undefined): string | null => date ? date.toISOString().replace('T', ' ').slice(0, 19) : null

/**
 * The fixture's SQLite database, `database/stacks.sqlite`, with the
 * framework's `api_keys` table holding `keys`, or with no such table.
 */
function database(directory: string, keys: Array<{ name: string, created: Date, expires?: Date, revoked?: Date }> | null): void {
  mkdirSync(join(directory, 'database'), { recursive: true })
  const sqlite = new Database(join(directory, 'database/stacks.sqlite'), { create: true })
  try {
    if (!keys) {
      sqlite.run('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT)')
      return
    }
    sqlite.run(`CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid VARCHAR(36), owner_type VARCHAR(255) NOT NULL, owner_id VARCHAR(255) NOT NULL,
      name VARCHAR(255) NOT NULL, kind VARCHAR(16) NOT NULL DEFAULT 'secret', prefix VARCHAR(64) NOT NULL, key_hash VARCHAR(64) NOT NULL, hint VARCHAR(80),
      scopes TEXT, allowed_origins TEXT, allowed_ips TEXT, expires_at TEXT, last_used_at TEXT, revoked_at TEXT, suspended_at TEXT, created_at TEXT, updated_at TEXT)`)
    const insert = sqlite.prepare('INSERT INTO api_keys (uuid, owner_type, owner_id, name, prefix, key_hash, hint, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    keys.forEach((key, index) => insert.run(`fixture-${index}`, 'Team', '1', key.name, 'sk_', String(index).padStart(64, '0'), 'sk_...0000', sqlDate(key.expires), sqlDate(key.revoked), sqlDate(key.created)))
  }
  finally {
    sqlite.close()
  }
}

afterAll(() => {
  for (const directory of made) rmSync(directory, { recursive: true, force: true })
})

describe('buddy compliance:check', () => {
  const clean = project()

  it('passes a project that meets its profile, and prints only JSON with --json', () => {
    const run = check(clean, ['--json'])
    const result = report(run)
    expect([run.code, failed(run)]).toEqual([0, []])
    expect(Object.keys(result)).toEqual(['version', 'profile', 'configured', 'generatedAt', 'summary', 'checks'])
    expect([result.version, result.profile, result.configured]).toEqual([1, 'soc2', 'soc2'])
    expect(result.checks.map(check => check.id)).toEqual(['app-key', 'env-encrypted', 'security-headers', 'hsts', 'database-tls', 'idle-timeout', 'session-lifetime', 'mfa', 'password-policy', 'api-key-lifetime', 'access-review', 'audit-trail', 'sensitive-fields', 'backups', 'backup-encryption', 'backup-recent', 'restore-test', 'log-redaction', 'log-retention', 'audit-retention', 'gdpr-declarations', 'processing-register'])
    for (const check of result.checks)
      expect(Object.keys(check)).toEqual(['id', 'title', 'status', 'soc2', 'hipaa', 'gdpr', 'detail', 'fix'])
    expect(result.checks.find(check => check.id === 'backups')?.detail).toContain('s3://fixture-backups/db')
    expect(run.stdout).not.toContain(KEY)
  }, 60_000)

  it('fails a known gap by id, and exits non-zero', () => {
    const run = check(project({ 'config/logging.ts': 'export default { retentionDays: 14 }\n' }), ['--json'])
    expect([run.code, failed(run)]).toEqual([1, ['log-retention']])
  }, 60_000)

  it('reads the audit retention the daily prune uses (stacksjs/stacks#3611)', () => {
    // Unset, the soc2 profile fills in 366 days.
    expect(report(check(clean, ['--json'])).checks.find(check => check.id === 'audit-retention')?.detail).toContain('kept 366 days')
    const short = check(clean, ['--json'], { AUDIT_RETENTION_DAYS: '30' })
    expect([short.code, failed(short)]).toEqual([1, ['audit-retention']])
    const configured = check(project({ 'config/logging.ts': 'export default { retentionDays: 400, auditRetentionDays: 0 }\n' }), ['--json'])
    expect([configured.code, report(configured).checks.find(check => check.id === 'audit-retention')?.detail]).toEqual([0, 'Audit rows are never pruned. `buddy audit-log:verify` checks that none was edited or deleted.'])
  }, 60_000)

  it('reads what config/logging.ts asks the logger to redact (stacksjs/stacks#3612)', () => {
    const redaction = (run: Run) => report(run).checks.find(check => check.id === 'log-redaction')

    const added = check(project({ 'config/logging.ts': `export default { retentionDays: 400, scrub: { keys: ['diagnosis', /^mrn$/] } }\n` }), ['--json'])
    expect([added.code, redaction(added)?.status]).toEqual([0, 'pass'])
    expect(redaction(added)?.detail).toContain('the 2 keys config/logging.ts adds (diagnosis, /^mrn$/)')

    const off = check(project({ 'config/logging.ts': 'export default { retentionDays: 400, scrub: { enabled: false } }\n' }), ['--json'])
    expect([off.code, failed(off)]).toEqual([1, ['log-redaction']])

    // A string where the logger wants a list: it is skipped, so nothing under `diagnosis` is redacted.
    const skipped = check(project({ 'config/logging.ts': `export default { retentionDays: 400, scrub: { keys: 'diagnosis' } }\n` }), ['--json'])
    expect([skipped.code, failed(skipped)]).toEqual([1, ['log-redaction']])
    expect(redaction(skipped)?.detail).toContain('keys: "diagnosis"')
  }, 120_000)

  it('reads the env, models and committed files it reports on', () => {
    const run = check(project({
      'config/database.ts': `export default { default: 'postgres', connections: { postgres: { host: 'db.example.com' } } }\n`,
      'app/Models/User.ts': `export default { name: 'User', table: 'users', traits: { useAuth: true } }\n`,
      '.env.production': 'APP_NAME=Fixture\nMAIL_PASSWORD=hunter2-fixture\n',
      // Short in config, overridden by LOG_RETENTION_DAYS below.
      'config/logging.ts': 'export default { retentionDays: 14 }\n',
    }), ['--json'], { LOG_RETENTION_DAYS: '0' })
    const result = report(run)
    expect([run.code, failed(run)]).toEqual([1, ['env-encrypted', 'database-tls', 'audit-trail', 'backups', 'backup-encryption']])
    expect(result.checks.find(check => check.id === 'env-encrypted')?.detail).toContain('MAIL_PASSWORD')
    expect(run.stdout).not.toContain('hunter2-fixture')
    expect(result.checks.find(check => check.id === 'log-retention')?.status).toBe('pass')
  }, 60_000)

  it('reports the newest dump and restore test in the backups directory (stacksjs/stacks#3617)', () => {
    const now = Date.now()
    const dumps = join(clean, 'shared-backups')
    const file = '2030-01-04T02-30-00-000.sqlite.sqlite.enc'
    mkdirSync(join(dumps, 'receipts'), { recursive: true })
    writeFileSync(join(dumps, file), 'ciphertext')
    writeFileSync(join(dumps, `${file}.json`), JSON.stringify({
      version: 1, file, engine: 'sqlite', database: 'stacks.sqlite', createdAt: new Date(now - 2 * 3_600_000).toISOString(),
      bytes: 10, sha256: 'a'.repeat(64), encrypted: true, keyId: '0123456789abcdef', tables: { patients: 2, visits: 5 },
    }))
    writeFileSync(join(dumps, 'receipts', '2030-01-01T05-00-00-000.json'), JSON.stringify({ testedAt: new Date(now - 40 * 86_400_000).toISOString(), passed: true, problems: [] }))
    writeFileSync(join(dumps, 'receipts', '2030-01-02T05-00-00-000.json'), JSON.stringify({ testedAt: new Date(now - 3 * 86_400_000).toISOString(), passed: false, problems: ['patients: 5 rows in the backup, 2 after the restore.'] }))

    const run = check(clean, ['--json'], { DB_BACKUP_DIR: dumps })
    const result = report(run)
    expect([run.code, failed(run)]).toEqual([1, ['restore-test']])
    expect(result.checks.find(check => check.id === 'backup-recent')).toMatchObject({ status: 'pass', detail: `The newest dump was taken 2 hours ago: ${file}, 2 tables and 7 rows, encrypted.` })
    expect(result.checks.find(check => check.id === 'restore-test')?.detail).toBe('The last restore test, 3 days ago, failed: patients: 5 rows in the backup, 2 after the restore.')
    expect(result.checks.find(check => check.id === 'backup-encryption')?.status).toBe('pass')
    // Without a dump here, a person checks it where the backups are.
    expect(report(check(clean, ['--json'])).checks.find(check => check.id === 'backup-recent')?.status).toBe('manual')
  }, 60_000)

  it('reports the idle timeout and session lifetime the profile sets (stacksjs/stacks#3602)', () => {
    const result = report(check(project({ 'config/auth.ts': 'export default {}\n' }), ['--json']))
    expect(result.checks.find(check => check.id === 'idle-timeout')).toMatchObject({ status: 'pass', detail: 'A session unused for 15 minutes stops working.' })
    expect(result.checks.find(check => check.id === 'session-lifetime')).toMatchObject({ status: 'pass', detail: 'A session ends 12 hours after sign-in, however often it is refreshed.' })
    const off = check(project({ 'config/auth.ts': 'export default { sessionLifetime: 0 }\n' }), ['--json'])
    expect([off.code, failed(off)]).toEqual([1, ['session-lifetime']])
  }, 60_000)

  it('reads who must have a second factor, the profile\'s answer included (stacksjs/stacks#3601)', () => {
    const mfa = (run: Run) => report(run).checks.find(check => check.id === 'mfa')
    // A profile and no `auth.mfa`: every account.
    expect(mfa(check(project({ 'config/auth.ts': 'export default {}\n' }), ['--json']))).toMatchObject({ status: 'pass', detail: expect.stringContaining('Every account must have a second factor') })
    const off = check(project({ 'config/auth.ts': 'export default { mfa: { required: false } }\n' }), ['--json'])
    expect([off.code, failed(off)]).toEqual([1, ['mfa']])
    expect(mfa(off)?.fix).toContain('`mfa: { required: true }`')
    expect(mfa(check(project({ 'config/auth.ts': `export default { mfa: { required: { roles: ['admin'] } } }\n` }), ['--json']))).toMatchObject({ status: 'manual', detail: 'Accounts with the admin role must have a second factor. Every other account chooses.' })
    // A misspelt requirement is a failed check that says why, not a crash.
    const misspelt = check(project({ 'config/auth.ts': `export default { mfa: { required: 'yes' } }\n` }), ['--json'])
    expect([misspelt.code, failed(misspelt)]).toEqual([1, ['mfa']])
    expect(mfa(misspelt)?.detail).toBe('[auth] auth.mfa.required must be true, false or { roles: [\'...\'] }, got "yes".')
    // Without a profile, nothing is required unless the app says so.
    expect(mfa(check(project({ 'config/compliance.ts': 'export default { profile: false }\n', 'config/auth.ts': 'export default {}\n' }), ['--json']))?.status).toBe('fail')
  }, 120_000)

  it('reads the password policy a new password must meet, the profile\'s included (stacksjs/stacks#3604)', () => {
    const policy = (run: Run) => report(run).checks.find(check => check.id === 'password-policy')
    // A profile and no `auth.passwordPolicy`: 12 characters, the breach check and a history of 5.
    expect(policy(check(project({ 'config/auth.ts': 'export default {}\n' }), ['--json']))).toMatchObject({
      status: 'pass',
      detail: 'At sign-up, a reset and a change, a new password needs at least 12 characters, is checked against known data breaches at api.pwnedpasswords.com, and may not repeat the account\'s last 5 passwords.',
    })
    // A range service of the app's own is named by its host.
    const own = check(project({ 'config/auth.ts': `export default { passwordPolicy: { breached: { endpoint: 'https://breaches.example.com/range' } } }\n` }), ['--json'])
    expect(policy(own)?.detail).toContain('at breaches.example.com,')
    // Weaker than the profile: a failed check, by id, that says by how much.
    const short = check(project({ 'config/auth.ts': 'export default { passwordPolicy: { minLength: 8, breached: false } }\n' }), ['--json'])
    expect([short.code, failed(short)]).toEqual([1, ['password-policy']])
    expect(policy(short)?.detail).toBe('A new password needs 8 characters; the SOC 2 profile asks for 12. No breach check runs, so a password from a known data breach is accepted.')
    // A misspelt setting is a failed check that says why, not a crash.
    const misspelt = check(project({ 'config/auth.ts': 'export default { passwordPolicy: { minLenght: 12 } }\n' }), ['--json'])
    expect([misspelt.code, failed(misspelt)]).toEqual([1, ['password-policy']])
    expect(policy(misspelt)?.detail).toBe('[auth] auth.passwordPolicy has no `minLenght`: its settings are minLength, breached, history.')
    // Without a profile, the framework's floor: 8 characters and nothing else.
    expect(policy(check(project({ 'config/compliance.ts': 'export default { profile: false }\n', 'config/auth.ts': 'export default {}\n' }), ['--json']))?.status).toBe('fail')
  }, 120_000)

  it('counts the API keys in use in the app\'s database, and reads their maximum lifetime (stacksjs/stacks#3607)', () => {
    const lifetime = (run: Run) => report(run).checks.find(check => check.id === 'api-key-lifetime')

    // No database here, as in a CI job: the keys cannot be counted, so a person
    // confirms them. The file is not created by looking for it.
    const absent = project()
    const unread = check(absent, ['--json'])
    expect([unread.code, lifetime(unread)?.status, lifetime(unread)?.detail]).toEqual([0, 'manual', 'A new API key expires within 90 days of being made. The API keys already made could not be counted: There is no SQLite database at database/stacks.sqlite.'])
    expect(existsSync(join(absent, 'database/stacks.sqlite'))).toBe(false)

    // A database without the table has no keys.
    const empty = project()
    database(empty, null)
    expect(lifetime(check(empty, ['--json']))).toMatchObject({ status: 'pass', detail: 'A new API key expires within 90 days of being made, and no API key is in use.' })

    // Keys made before the maximum keep working, so they are counted; a revoked or expired one is not.
    const now = Date.now()
    const keyed = project()
    database(keyed, [
      { name: 'Never expires', created: new Date(now - 300 * DAY) },
      { name: 'A year', created: new Date(now - 30 * DAY), expires: new Date(now + 335 * DAY) },
      { name: 'A month', created: new Date(now - DAY), expires: new Date(now + 29 * DAY) },
      { name: 'Revoked', created: new Date(now - 200 * DAY), revoked: new Date(now - 100 * DAY) },
      { name: 'Expired', created: new Date(now - 400 * DAY), expires: new Date(now - 35 * DAY) },
    ])
    const counted = check(keyed, ['--json'])
    expect([counted.code, failed(counted)]).toEqual([1, ['api-key-lifetime']])
    expect(lifetime(counted)?.detail).toBe('1 API key in use never expires, and 1 lives longer than 90 days. A key made before the maximum applied keeps the expiry it was made with.')

    // No maximum, or one that cannot be read, fails on the setting itself.
    const off = check(project({ 'config/auth.ts': 'export default { apiKeys: { maxLifetime: false } }\n' }), ['--json'])
    expect([off.code, failed(off), lifetime(off)?.detail]).toEqual([1, ['api-key-lifetime'], 'No maximum lifetime applies, so an API key made without an expiry works until someone revokes it.'])
    const misspelt = check(project({ 'config/auth.ts': `export default { apiKeys: { maxLifetime: '90d' } }\n` }), ['--json'])
    expect([misspelt.code, lifetime(misspelt)?.detail]).toEqual([1, '[auth] auth.apiKeys.maxLifetime must be a whole number of milliseconds, up to 100 years (90 * 24 * 60 * 60_000 is 90 days), or false for no maximum, got "90d".'])
  }, 120_000)

  it('reports the TLS and header rules a profile holds a deployed app to (stacksjs/stacks#3616)', () => {
    const remote = project({
      'config/database.ts': `export default { default: 'postgres', connections: { postgres: { host: 'db.example.com' } } }\n`,
      'config/server.ts': 'export default { security: {} }\n',
    })
    // Deployed, DB_SSL unset: the profile turns TLS on. The page policy is
    // its report-only default, and JSON responses carry the strict one.
    const deployed = report(check(remote, ['--json'], { APP_ENV: 'production' }))
    expect(deployed.checks.find(check => check.id === 'database-tls')).toMatchObject({ status: 'pass', detail: expect.stringContaining('the compliance profile requires it wherever the app is deployed') })
    const headers = deployed.checks.find(check => check.id === 'security-headers')
    expect(headers?.status).toBe('pass')
    expect(headers?.detail).toContain('Content-Security-Policy only reports.')
    expect(headers?.detail).toContain("JSON responses carry Content-Security-Policy: default-src 'none'; frame-ancestors 'none'.")

    // DB_SSL=false there is refused, and the disable switch is ignored.
    const refused = check(remote, ['--json'], { APP_ENV: 'production', DB_SSL: 'false', STACKS_SECURITY_HEADERS_DISABLE: 'true' })
    expect(failed(refused)).toContain('database-tls')
    expect(report(refused).checks.find(check => check.id === 'database-tls')?.detail).toContain('DB_SSL=false turns TLS off for the postgres connection to db.example.com')
    expect(report(refused).checks.find(check => check.id === 'security-headers')).toMatchObject({ status: 'pass', detail: expect.stringContaining('STACKS_SECURITY_HEADERS_DISABLE is set and ignored') })

    // On a developer's machine, or without a profile, the switch turns them off.
    expect(failed(check(remote, ['--json'], { APP_ENV: 'local', STACKS_SECURITY_HEADERS_DISABLE: 'true' }))).toContain('security-headers')
    const noProfile = check(project({ 'config/compliance.ts': 'export default { profile: false }\n' }), ['--json'], { APP_ENV: 'production', STACKS_SECURITY_HEADERS_DISABLE: 'true' })
    expect(report(noProfile).checks.find(check => check.id === 'security-headers')).toMatchObject({ status: 'fail', detail: expect.stringContaining('STACKS_SECURITY_HEADERS_DISABLE=true turns every security header off') })
  }, 120_000)

  it('holds the project to --profile, and says what config sets', () => {
    const run = check(clean, ['--profile', 'hipaa', '--json'], { DB_BACKUP_DESTINATION: 's3://env-backups/db' })
    const result = report(run)
    // The app's own soc2 retentions are a year, short of HIPAA's six.
    expect([run.code, result.profile, result.configured, failed(run)]).toEqual([1, 'hipaa', 'soc2', ['log-retention', 'audit-retention']])
    expect(result.checks.find(check => check.id === 'backups')?.detail).toContain('s3://env-backups/db')
  }, 60_000)

  it('prints a readable report with the fix, and refuses a profile it does not know', () => {
    // Turned off: unset, the soc2 profile would sign an unused session out after 15 minutes.
    const text = check(project({ 'config/auth.ts': 'export default { idleTimeout: 0 }\n' }), [])
    expect(text.code).toBe(1)
    expect(text.stdout).toMatch(/FAIL\s+idle-timeout/)
    expect(text.stdout).toContain('Fix: Set `idleTimeout` in config/auth.ts')

    const unknown = check(clean, ['--profile', 'pci'])
    expect(unknown.code).toBe(9)
    expect(unknown.stdout + unknown.stderr).toContain('--profile must be soc2, hipaa or gdpr')

    // A misspelled configured profile is never read as "no profile".
    const misspelled = check(project({ 'config/compliance.ts': `export default { profile: 'HIPAA' }\n` }), ['--json'])
    expect(misspelled.code).toBe(9)
    expect(misspelled.stdout + misspelled.stderr).toContain("compliance.profile must be false, 'soc2', 'hipaa' or 'gdpr'")
  }, 60_000)

  it('supports --profile gdpr and config profile: gdpr, enforcing lawful basis, storage limits and a fresh Article 30 register', () => {
    const dir = project({
      'config/compliance.ts': `export default { profile: 'gdpr' }\n`,
      'app/Models/User.ts': `export default {
        name: 'User',
        table: 'users',
        traits: { useAuth: true, useAudit: true, gdpr: { basis: 'contract', purpose: 'Account authentication and service delivery', erasure: 'anonymize' } },
        attributes: { email: { personal: true } },
      }\n`,
    })
    // Missing processing register fails under gdpr.
    const missingRegister = check(dir, ['--json'])
    expect([missingRegister.code, report(missingRegister).profile, failed(missingRegister)]).toEqual([1, 'gdpr', ['processing-register']])

    // Keeping logs forever (0) fails GDPR storage limitation (Art. 5(1)(e)).
    const foreverLogs = check(dir, ['--json'], { LOG_RETENTION_DAYS: '0' })
    expect(failed(foreverLogs)).toContain('log-retention')

    // Generating the register makes the gdpr profile pass cleanly.
    const gen = Bun.spawnSync([process.execPath, '--no-env-file', CLI, 'gdpr:register'], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? tmpdir(), APP_KEY: KEY },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(gen.exitCode, `${gen.stdout}\n${gen.stderr}`).toBe(0)
    const fresh = check(dir, ['--json'])
    expect([fresh.code, failed(fresh)]).toEqual([0, []])
    expect(report(fresh).checks.find(c => c.id === 'processing-register')?.status).toBe('pass')

    // Editing the committed register out of sync makes processing-register fail.
    writeFileSync(join(dir, 'database/processing-register.md'), '# stale register\n')
    const stale = check(dir, ['--json'])
    expect([stale.code, failed(stale)]).toEqual([1, ['processing-register']])
  }, 120_000)
  it('synthesizes the AWS stack and checks CloudTrail, 14 CIS alarms, GuardDuty, AWS Config, VPC flow logs, private subnets, SSH, and ALB hardening with --cloud (stacksjs/stacks#3619, #3620, #3621, #3622)', () => {
    const cloudConfig = `export const tsCloud = {
  project: { name: 'Fixture', slug: 'fixture', region: 'us-east-1' },
  mode: 'serverless',
  environments: { production: { type: 'production' } },
  infrastructure: { containers: { api: { port: 3000 } } },
}
export default {}
`
    // Under soc2, withComplianceDefaults turns CloudTrail, GuardDuty, AWS Config, VPC flow logs, private subnets, and ALB hardening on.
    const soc2Cloud = project({ 'config/cloud.ts': cloudConfig })
    const passSoc2 = check(soc2Cloud, ['--cloud', '--json'])
    const soc2Report = report(passSoc2)
    expect([passSoc2.code, failed(passSoc2)]).toEqual([0, []])
    expect(soc2Report.checks.find(c => c.id === 'cloud-cloudtrail')?.status).toBe('pass')
    expect(soc2Report.checks.find(c => c.id === 'cloud-cis-alarms')?.status).toBe('pass')
    expect(soc2Report.checks.find(c => c.id === 'cloud-guardduty')?.status).toBe('pass')
    expect(soc2Report.checks.find(c => c.id === 'cloud-aws-config')?.status).toBe('pass')
    expect(soc2Report.checks.find(c => c.id === 'cloud-vpc-flow-logs')?.status).toBe('pass')
    expect(soc2Report.checks.find(c => c.id === 'cloud-private-subnets')?.status).toBe('pass')
    expect(soc2Report.checks.find(c => c.id === 'cloud-ssh-restricted')?.status).toBe('pass')
    expect(soc2Report.checks.find(c => c.id === 'cloud-alb-waf')?.status).toBe('pass')
    expect(soc2Report.checks.find(c => c.id === 'cloud-alb-access-logs')?.status).toBe('pass')
    expect(soc2Report.checks.find(c => c.id === 'cloud-alb-deletion-protection')?.status).toBe('pass')

    // Under hipaa, retention is 2192 days (6 years) for both CloudTrail and VPC flow logs.
    const hipaaCloud = project({
      'config/compliance.ts': "export default { profile: 'hipaa' }\n",
      'config/logging.ts': 'export default { retentionDays: 2200 }\n',
      'config/cloud.ts': cloudConfig,
    })
    const passHipaa = check(hipaaCloud, ['--cloud', '--profile', 'hipaa', '--json'])
    const hipaaReport = report(passHipaa)
    expect([passHipaa.code, failed(passHipaa)]).toEqual([0, []])
    expect(hipaaReport.checks.find(c => c.id === 'cloud-cloudtrail')?.detail).toContain('2192 days')
    expect(hipaaReport.checks.find(c => c.id === 'cloud-vpc-flow-logs')?.detail).toContain('2192 days')
    expect(hipaaReport.checks.find(c => c.id === 'cloud-alb-waf')?.status).toBe('pass')
    expect(hipaaReport.checks.find(c => c.id === 'cloud-alb-access-logs')?.status).toBe('pass')
    expect(hipaaReport.checks.find(c => c.id === 'cloud-alb-deletion-protection')?.status).toBe('pass')

    // Explicitly turning CloudTrail, GuardDuty, AWS Config, flow logs, private subnets, or ALB hardening off fails each check.
    const disabledCloud = project({
      'config/cloud.ts': `export const tsCloud = {
  project: { name: 'Fixture', slug: 'fixture', region: 'us-east-1' },
  mode: 'serverless',
  environments: { production: { type: 'production' } },
  infrastructure: {
    containers: { api: { port: 3000 } },
    security: { cloudtrail: false, guardDuty: false, awsConfig: false },
    network: { flowLogs: false, privateSubnets: false },
    loadBalancer: { waf: false, accessLogs: false, deletionProtection: false },
  },
}
export default {}
`,
    })
    const failDisabled = check(disabledCloud, ['--cloud', '--json'])
    expect([failDisabled.code, failed(failDisabled)]).toEqual([1, [
      'cloud-cloudtrail',
      'cloud-cis-alarms',
      'cloud-guardduty',
      'cloud-aws-config',
      'cloud-vpc-flow-logs',
      'cloud-private-subnets',
      'cloud-alb-waf',
      'cloud-alb-access-logs',
      'cloud-alb-deletion-protection',
    ]])
  }, 120_000)
})

it('compliance:check reports the effective controls for each sensitive field', () => {
  const defineModel = join(root, 'storage/framework/core/orm/src/define-model.ts')
  const directory = project({
    'config/compliance.ts': "export default { profile: 'hipaa' }",
    'app/Models/ClinicalChart.ts': `
import { defineModel } from ${JSON.stringify(defineModel)}
export default defineModel({
  name: 'ClinicalChart',
  table: 'clinical_charts',
  attributes: { diagnosis: { sensitive: true } },
})
`,
  })
  const found = report(check(directory, ['--json'])).checks.find(finding => finding.id === 'sensitive-fields')
  expect(found?.status).toBe('pass')
  expect(found?.detail).toContain('ClinicalChart.diagnosis (encrypted, hidden by default, personal, read-audited, excluded from search, log-redacted)')
  expect(check(directory, []).stdout).toContain('ClinicalChart.diagnosis')
})
