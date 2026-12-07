/**
 * `buddy compliance:sync secureframe` run for real in a scratch project
 * against a local fake of the Secureframe API (stacksjs/stacks#3627): a dry
 * run until something is mapped, then the accounts pushed, the ones the app
 * removed deactivated, and each mapped evidence file attached to its test.
 *
 * The client's own requests (auth header, upload steps, paging, 429s) are
 * pinned in `core/compliance/tests/secureframe.test.ts`; this file proves the
 * command: config, the database, the bundle on disk and the exit codes.
 */
import type { FakeSecureframe } from '../../compliance/tests/fixtures/secureframe-fake'
import type { SyncReport } from '../src/compliance-sync'
import { Database } from 'bun:sqlite'
import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fakeSecureframe } from '../../compliance/tests/fixtures/secureframe-fake'

const root = resolve(import.meta.dir, '../../../../..')
const CLI = join(root, 'storage/framework/core/buddy/src/cli.ts')
// 32 distinct bytes: the app-key check refuses a key of repeated bytes.
const KEY = 'base64:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
const API_KEY = 'sf-key-123'
const API_SECRET = 'sf-secret-456'
const CONNECTION = '0b5f6a3e-6f0e-4a8e-9a43-0d6c2b7e1f10'
const TRANSPORT_TEST = '5d0b6f5e-1c1a-4f0e-8f3e-2a9c1b7d4e02'
const TESTS = [
  { id: '5d0b6f5e-1c1a-4f0e-8f3e-2a9c1b7d4e01', key: 'log_retention', title: 'Audit log retention' },
  { id: TRANSPORT_TEST, key: 'encryption_in_transit_web_app', title: 'Encryption in transit for web application(s)' },
]

interface Run { code: number, stdout: string, stderr: string }

function write(directory: string, files: Record<string, string>): void {
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, file)), { recursive: true })
    writeFileSync(join(directory, file), body)
  }
}

// Real, as the CLI resolves it: on macOS the temp directory is behind /var -> /private/var.
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-sync-')))
const database = join(directory, 'database/stacks.sqlite')
const evidenceRoot = join(directory, 'storage/compliance/evidence')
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
  'package.json': '{"name":"compliance-sync-fixture","private":true}',
  'bunfig.toml': 'preload = []\n',
  'config/app.ts': `export default { name: 'Fixture', env: 'test', key: '${KEY}', url: 'https://app.example.com' }\n`,
  // Every setting from the environment, so each run picks its own.
  'config/compliance.ts': [
    'export default {',
    `  profile: 'soc2',`,
    '  secureframe: {',
    '    apiKey: process.env.SECUREFRAME_API_KEY,',
    '    apiSecret: process.env.SECUREFRAME_API_SECRET,',
    '    apiUrl: process.env.FIXTURE_SECUREFRAME_URL,',
    '    connectionId: process.env.SECUREFRAME_CONNECTION_ID,',
    '    vendorName: process.env.FIXTURE_SECUREFRAME_VENDOR,',
    `    tests: JSON.parse(process.env.FIXTURE_SECUREFRAME_TESTS ?? '{}'),`,
    '  },',
    '}',
    '',
  ].join('\n'),
  'config/database.ts': `export default { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } } }\n`,
})

function seed(stage: 'accounts' | 'audit'): void {
  const child = Bun.spawnSync([process.execPath, `--config=${join(directory, 'bunfig.toml')}`, '--no-env-file', join(import.meta.dir, 'fixtures/compliance-evidence-seed.ts'), stage], {
    cwd: join(root, 'storage/framework/core/buddy'), env, stdout: 'pipe', stderr: 'pipe',
  })
  expect(child.exitCode, `${child.stdout}\n${child.stderr}`).toBe(0)
}

// What the transport probe asks: a plain HTTP page, so it needs no certificate.
const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok', { headers: { 'x-frame-options': 'DENY' } }) })

let fake: FakeSecureframe
function start(): FakeSecureframe {
  fake = fakeSecureframe({
    apiKey: API_KEY,
    apiSecret: API_SECRET,
    connections: [CONNECTION],
    tests: TESTS,
    userAccounts: [
      // Ada is still in the app; account 3 was removed from it; GitHub's 3 is another vendor's.
      { id: 'ua-1', third_party_id: '1', email: 'ada@example.com', active: true, vendor_name: 'Fixture App' },
      { id: 'ua-3', third_party_id: '3', email: 'linus@example.com', active: true, vendor_name: 'Fixture App' },
      { id: 'ua-9', third_party_id: '3', email: 'linus@example.com', active: true, vendor_name: 'GitHub' },
    ],
  })
  return fake
}

/** Everything mapped, against the fake. */
function mapped(extra: Record<string, string> = {}): Record<string, string> {
  return {
    SECUREFRAME_API_KEY: API_KEY,
    SECUREFRAME_API_SECRET: API_SECRET,
    SECUREFRAME_CONNECTION_ID: CONNECTION,
    FIXTURE_SECUREFRAME_URL: fake.url,
    FIXTURE_SECUREFRAME_VENDOR: 'Fixture App',
    FIXTURE_SECUREFRAME_TESTS: JSON.stringify({ retention: 'log_retention', transport: TRANSPORT_TEST }),
    ...extra,
  }
}

/** The CLI, run without blocking this process: the fake and the probed URL are served from here. */
async function sync(args: string[], extra: Record<string, string> = {}): Promise<Run> {
  const child = Bun.spawn([process.execPath, '--no-env-file', CLI, 'compliance:sync', ...args], {
    cwd: directory, env: { ...env, ...extra }, stdout: 'pipe', stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { code, stdout, stderr }
}

function report(run: Run): SyncReport {
  try {
    return JSON.parse(run.stdout)
  }
  catch {
    throw new Error(`not JSON (exit ${run.code}):\n${run.stdout}\n${run.stderr}`)
  }
}

const steps = (result: SyncReport): Array<[string, string]> => result.steps.map(step => [step.name, step.status])

afterEach(() => fake?.stop())
afterAll(() => {
  site.stop(true)
  rmSync(directory, { recursive: true, force: true })
})

describe('buddy compliance:sync secureframe', () => {
  it('is a dry run that sends nothing until a connection or a test is mapped', async () => {
    seed('accounts')
    start()
    for (const extra of [{}, { SECUREFRAME_API_KEY: API_KEY, SECUREFRAME_API_SECRET: API_SECRET, FIXTURE_SECUREFRAME_URL: fake.url }]) {
      const run = await sync(['secureframe', '--json'], extra)
      expect(run.code, run.stderr).toBe(0)
      const result = report(run)
      expect(result.dryRun).toBe('nothing is mapped yet: set compliance.secureframe.connectionId or compliance.secureframe.tests')
      expect(result.bundle).toBeNull()
      expect(result.steps).toEqual([
        { name: 'accounts', status: 'skipped', detail: '1 account to send; set compliance.secureframe.connectionId (SECUREFRAME_CONNECTION_ID) to the custom connection that takes them.' },
        { name: 'evidence', status: 'skipped', detail: 'No evidence file is mapped to a test; set compliance.secureframe.tests.' },
      ])
    }
    expect(fake.requests).toEqual([])
    expect(existsSync(evidenceRoot)).toBe(false)
  }, 120_000)

  it('with --dry-run says what it would send, sends nothing and collects nothing', async () => {
    start()
    const run = await sync(['secureframe', '--dry-run'], mapped())
    expect(run.code, run.stderr).toBe(0)
    expect(run.stdout).toContain('Secureframe sync, dry run (--dry-run)')
    expect(run.stdout).toMatch(/WOULD SEND\s+accounts\s+1 account to custom connection 0b5f6a3e-6f0e-4a8e-9a43-0d6c2b7e1f10, schema stacks_users\./)
    expect(run.stdout).toMatch(/WOULD SEND\s+removed accounts\s+Accounts Secureframe holds as active for Fixture App that the app no longer has would be deactivated\./)
    expect(run.stdout).toMatch(/WOULD SEND\s+retention\.json\s+to test log_retention\./)
    expect(run.stdout).toMatch(/WOULD SEND\s+transport\.json\s+to test 5d0b6f5e-1c1a-4f0e-8f3e-2a9c1b7d4e02\./)
    expect(run.stdout).toContain('Nothing was sent.')
    expect(fake.requests).toEqual([])
    expect(existsSync(evidenceRoot)).toBe(false)
  }, 120_000)

  it('pushes every account, deactivates the ones the app removed, and attaches each mapped file to its test', async () => {
    seed('audit')
    start()
    // Secureframe's rate limit, waited out and retried.
    fake.throttle(2, '0')
    const run = await sync(['secureframe', '--json', '--url', site.url.href], mapped())
    expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0)
    const result = report(run)
    expect(result.dryRun).toBeNull()
    // Files go in the bundle's order.
    expect(steps(result)).toEqual([['accounts', 'sent'], ['removed accounts', 'sent'], ['transport.json', 'sent'], ['retention.json', 'sent']])
    expect(result.steps[1]!.detail).toBe('1 account deactivated: 3.')

    // Every API request with the key and secret, the 429s included.
    expect(fake.requests.length).toBeGreaterThan(2)
    expect(new Set(fake.requests.map(request => request.authorization))).toEqual(new Set([`${API_KEY} ${API_SECRET}`]))
    expect(fake.requests.slice(0, 3).map(request => request.path)).toEqual([`/custom_connections/${CONNECTION}/data`, `/custom_connections/${CONNECTION}/data`, `/custom_connections/${CONNECTION}/data`])

    expect(fake.published).toEqual([
      {
        connectionId: CONNECTION,
        schemaSlug: 'stacks_users',
        partial: false,
        resources: [
          { id: '1', email: 'ada@example.com', active: true, admin: true, roles: 'admin', two_factor_enabled: true },
          { id: '2', email: 'grace@example.com', active: true, admin: false, roles: '', two_factor_enabled: false },
        ],
      },
      { connectionId: CONNECTION, schemaSlug: 'stacks_users', partial: true, resources: [{ id: '3', active: false }] },
    ])
    expect(fake.requests.find(request => request.path === '/user_accounts')?.query.q).toBe('vendor_name:"Fixture App" AND active:true')

    // The bundle that was sent is kept, and what Secureframe got is its files, byte for byte.
    expect(result.bundle).toStartWith(evidenceRoot)
    expect(statSync(result.bundle!).mode & 0o777).toBe(0o700)
    const date = JSON.parse(readFileSync(join(result.bundle!, 'retention.json'), 'utf8')).evidence.collectedAt.slice(0, 10)
    expect(fake.evidences.map(evidence => [evidence.testId, evidence.filename, evidence.contentType, evidence.activityCompletion])).toEqual([
      [TRANSPORT_TEST, `transport-${date}.json`, 'application/json', date],
      [TESTS[0]!.id, `retention-${date}.json`, 'application/json', date],
    ])
    for (const [evidence, file] of [[fake.evidences[0]!, 'transport.json'], [fake.evidences[1]!, 'retention.json']] as const) {
      const kept = readFileSync(join(result.bundle!, file), 'utf8')
      expect(new TextDecoder().decode(evidence.bytes)).toBe(kept)
      expect(JSON.parse(kept).evidence.collectedBy).toBe('buddy compliance:sync secureframe')
    }
    expect(JSON.parse(new TextDecoder().decode(fake.evidences[0]!.bytes)).data).toMatchObject({ url: site.url.href, headers: { 'x-frame-options': 'DENY' } })
  }, 120_000)

  it('fails a step it could not finish, says why, and never sends what it could not collect', async () => {
    start()
    const tests = JSON.stringify({ 'retention': 'log_retention', 'transport': TRANSPORT_TEST, 'audit-log': 'no_such_test' })
    // The transport probe cannot reach this URL, so transport.json is not collected.
    const run = await sync(['secureframe', '--json', '--url', 'http://127.0.0.1:1/'], mapped({ FIXTURE_SECUREFRAME_TESTS: tests }))
    expect(run.code).toBe(1)
    const result = report(run)
    expect(steps(result)).toEqual([['accounts', 'sent'], ['removed accounts', 'sent'], ['transport.json', 'failed'], ['audit-log.json', 'failed'], ['retention.json', 'sent']])
    expect(result.steps[2]!.detail).toStartWith(`Not attached to ${TRANSPORT_TEST}, since it could not be collected: Could not reach http://127.0.0.1:1/`)
    expect(result.steps[3]!.detail).toBe('Secureframe has no test with the key "no_such_test". Use the key shown on the test\'s page, or its id.')
    expect(fake.evidences.map(evidence => evidence.testId)).toEqual([TESTS[0]!.id])

    const refused = await sync(['secureframe', '--url', site.url.href], mapped({ SECUREFRAME_API_SECRET: 'wrong' }))
    expect(refused.code).toBe(1)
    expect(refused.stdout).toMatch(/FAILED\s+accounts\s+Secureframe did not accept the API key and secret while trying to publish stacks_users data to custom connection/)
    expect(refused.stdout).toMatch(/SKIPPED\s+removed accounts\s+Not compared, since the accounts were not sent\./)
    expect(refused.stdout).toMatch(/FAILED\s+retention\.json\s+Secureframe did not accept the API key and secret while trying to find the test log_retention/)
    expect(refused.stdout).toContain('3 steps failed; each says why.')
    expect(refused.stdout + refused.stderr).not.toContain('wrong')
  }, 120_000)

  it('deactivates nothing when the app has no accounts but Secureframe holds some', async () => {
    start()
    // The wrong database, not everyone leaving at once.
    const empty = join(directory, 'database/empty.sqlite')
    const sqlite = new Database(empty)
    sqlite.run('CREATE TABLE users (id INTEGER PRIMARY KEY, email VARCHAR(255))')
    sqlite.close()
    const run = await sync(['secureframe', '--json'], { ...mapped({ FIXTURE_SECUREFRAME_TESTS: '{}' }), DB_DATABASE_PATH: empty })
    expect(run.code).toBe(1)
    const result = report(run)
    expect(result.steps.find(step => step.name === 'removed accounts')).toEqual({
      name: 'removed accounts',
      status: 'failed',
      detail: 'The app has no accounts, but Secureframe holds 2 for Fixture App; nothing was deactivated. Check the app is reading the right database.',
    })
    expect(fake.published.filter(batch => batch.partial)).toEqual([])
  }, 120_000)

  it('refuses a config it cannot act on, and a platform it does not know', async () => {
    start()
    const half = await sync(['secureframe'], mapped({ SECUREFRAME_API_SECRET: '' }))
    expect(half.code).toBe(9)
    expect(half.stdout + half.stderr).toContain('compliance.secureframe sets apiKey but not apiSecret')

    const plain = await sync(['secureframe'], mapped({ FIXTURE_SECUREFRAME_URL: 'http://secureframe.example.com' }))
    expect(plain.code).toBe(9)
    expect(plain.stdout + plain.stderr).toContain('compliance.secureframe.apiUrl must use HTTPS')

    const unset = await sync(['secureframe'], mapped({ SECUREFRAME_API_KEY: '', SECUREFRAME_API_SECRET: '' }))
    expect(unset.code).toBe(9)
    expect(unset.stdout + unset.stderr).toContain('Set SECUREFRAME_API_KEY and SECUREFRAME_API_SECRET to sync with Secureframe')

    const other = await sync(['vanta'])
    expect(other.code).toBe(9)
    expect(other.stdout + other.stderr).toContain('buddy compliance:sync sends to secureframe, the one platform it knows; got "vanta".')
    expect(fake.requests).toEqual([])
  }, 120_000)
})
