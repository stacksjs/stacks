/**
 * `buddy access:review` (stacksjs/stacks#3606): every account with its roles,
 * direct permissions, second factors, last sign-in and whether it is disabled
 * (stacksjs/stacks#3605), as a table, JSON or CSV. The data itself is pinned
 * against a seeded database on every dialect in
 * `core/auth/tests/access-review.test.ts`; this file proves the formats and
 * runs the real CLI against a seeded SQLite file.
 */
import type { AccessReview } from '@stacksjs/auth'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { accessReviewCsv, accessReviewFindings, csvCell, formatAccessReview } from '../src/commands/access-review'

const review: AccessReview = {
  version: 1,
  generatedAt: '2030-06-01T00:00:00.000Z',
  users: [
    { id: 1, email: 'ada@example.com', name: 'Ada, Admin', roles: [{ name: 'admin', guard: 'web' }, { name: 'support', guard: 'api' }], directPermissions: [],
      mfa: { totp: true, passkeys: 1 }, lastLoginAt: '2030-05-30T10:00:00.000Z', disabled: false, disabledAt: null, createdAt: '2030-01-01T00:00:00.000Z' },
    { id: 2, email: 'grace@example.com', name: '=cmd()', roles: [], directPermissions: [{ name: 'billing.refund', guard: 'web' }],
      mfa: { totp: false, passkeys: 2 }, lastLoginAt: null, disabled: false, disabledAt: null, createdAt: null },
    { id: 3, email: 'linus@example.com', name: null, roles: [], directPermissions: [],
      mfa: { totp: false, passkeys: 0 }, lastLoginAt: '2030-01-15T00:00:00.000Z', disabled: false, disabledAt: null, createdAt: null },
    // Left in May: no second factor and long unused, but disabled, so not a finding.
    { id: 4, email: 'former@example.com', name: 'Former', roles: [{ name: 'editor', guard: 'web' }], directPermissions: [],
      mfa: { totp: false, passkeys: 0 }, lastLoginAt: '2029-01-01T00:00:00.000Z', disabled: true, disabledAt: '2030-05-01T09:00:00.000Z', createdAt: null },
  ],
}

describe('access review formats', () => {
  it('escapes a CSV cell and defuses a spreadsheet formula', () => {
    expect(csvCell('plain')).toBe('plain')
    expect(csvCell('a, b')).toBe('"a, b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    for (const formula of ['=1+1', '+1', '-1', '@SUM(A1)', '\tx'])
      expect(csvCell(formula).replace(/^"/, '').startsWith(`'`)).toBe(true)
    expect(csvCell(null)).toBe('')
    expect(csvCell(true)).toBe('true')
    expect(csvCell(2)).toBe('2')
  })

  it('writes one CSV row per account, guards named when not web', () => {
    expect(accessReviewCsv(review)).toBe([
      'id,email,name,roles,direct_permissions,totp,passkeys,last_login_at,disabled,disabled_at,created_at',
      '1,ada@example.com,"Ada, Admin",admin; support (api),,true,1,2030-05-30T10:00:00.000Z,false,,2030-01-01T00:00:00.000Z',
      `2,grace@example.com,'=cmd(),,billing.refund,false,2,,false,,`,
      '3,linus@example.com,,,,false,0,2030-01-15T00:00:00.000Z,false,,',
      '4,former@example.com,Former,editor,,false,0,2029-01-01T00:00:00.000Z,true,2030-05-01T09:00:00.000Z,',
      '',
    ].join('\n'))
  })

  it('counts the accounts a reviewer looks at first', () => {
    // Linus last signed in 137 days before the review; Grace never has. The
    // disabled account cannot sign in, so it is counted only as disabled.
    expect(accessReviewFindings(review)).toEqual({ withoutMfa: 1, neverSignedIn: 1, stale: 1, disabled: 1 })
  })

  it('prints an aligned table and the findings', () => {
    expect(formatAccessReview(review)).toBe([
      'Access review of 4 accounts, 2030-06-01T00:00:00.000Z',
      '',
      '  ID  EMAIL               ROLES                 DIRECT PERMISSIONS  MFA              LAST SIGN-IN  DISABLED',
      '   1  ada@example.com     admin, support (api)  -                   totp, 1 passkey  2030-05-30    -',
      '   2  grace@example.com   -                     billing.refund      2 passkeys       never         -',
      '   3  linus@example.com   -                     -                   none             2030-01-15    -',
      '   4  former@example.com  editor                -                   none             2029-01-01    2030-05-01',
      '',
      '1 account has no second factor.',
      '1 account has never signed in.',
      '1 account has not signed in for more than 90 days.',
      '1 account is disabled and cannot sign in.',
      '',
    ].join('\n'))
    expect(formatAccessReview({ ...review, users: [] })).toBe('No accounts can sign in yet.\n')
  })
})

const root = resolve(import.meta.dir, '../../../../..')
const CLI = join(root, 'storage/framework/core/buddy/src/cli.ts')
const KEY = `base64:${'k'.repeat(44)}`
const made: string[] = []

afterAll(() => {
  for (const directory of made) rmSync(directory, { recursive: true, force: true })
})

describe('buddy access:review', () => {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-access-review-'))
  made.push(directory)
  const database = join(directory, 'database/stacks.sqlite')
  // A shell's env and the database, nothing from this repository's `.env`.
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? tmpdir(), APP_KEY: KEY,
    APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: database }

  function run(args: string[]): { code: number, stdout: string, stderr: string } {
    const child = Bun.spawnSync([process.execPath, '--no-env-file', CLI, 'access:review', ...args], { cwd: directory, env, stdout: 'pipe', stderr: 'pipe' })
    return { code: child.exitCode ?? -1, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
  }

  it('lists exactly the seeded accounts', () => {
    mkdirSync(join(directory, 'storage/framework/core'), { recursive: true })
    mkdirSync(join(directory, 'config'), { recursive: true })
    mkdirSync(join(directory, 'database'), { recursive: true })
    symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir')
    symlinkSync(join(root, 'storage/framework/core/buddy'), join(directory, 'storage/framework/core/buddy'), 'dir')
    writeFileSync(join(directory, 'package.json'), '{"name":"access-review-fixture","private":true}')
    writeFileSync(join(directory, 'bunfig.toml'), 'preload = []\n')
    writeFileSync(join(directory, 'config/database.ts'), `export default { default: 'sqlite', connections: { sqlite: { database: ${JSON.stringify(database)} } } }\n`)

    const seed = Bun.spawnSync([process.execPath, `--config=${join(directory, 'bunfig.toml')}`, '--no-env-file', join(import.meta.dir, 'fixtures/access-review-seed.ts')], {
      cwd: join(root, 'storage/framework/core/buddy'), env, stdout: 'pipe', stderr: 'pipe',
    })
    expect(seed.exitCode, `${seed.stdout}\n${seed.stderr}`).toBe(0)

    const json = run(['--json'])
    expect(json.code, json.stderr).toBe(0)
    const parsed = JSON.parse(json.stdout) as AccessReview
    expect(parsed.version).toBe(1)
    expect(parsed.users).toEqual([
      { id: 1, email: 'ada@example.com', name: 'Ada Admin', roles: [{ name: 'admin', guard: 'web' }], directPermissions: [],
        mfa: { totp: true, passkeys: 0 }, lastLoginAt: '2030-02-03T04:05:06.000Z', disabled: false, disabledAt: null, createdAt: '2030-01-01T00:00:00.000Z' },
      { id: 2, email: 'grace@example.com', name: '=HYPERLINK("https://evil.example","refund")', roles: [], directPermissions: [{ name: 'billing.refund', guard: 'web' }],
        mfa: { totp: false, passkeys: 0 }, lastLoginAt: null, disabled: false, disabledAt: null, createdAt: '2030-01-01T00:00:00.000Z' },
      { id: 3, email: 'former@example.com', name: 'Former', roles: [], directPermissions: [],
        mfa: { totp: false, passkeys: 0 }, lastLoginAt: null, disabled: true, disabledAt: '2030-02-20T08:00:00.000Z', createdAt: '2030-01-01T00:00:00.000Z' },
    ])
  }, 120_000)

  it('writes the same accounts as CSV, with the formula defused', () => {
    const csv = run(['--csv'])
    expect(csv.code, csv.stderr).toBe(0)
    expect(csv.stdout.trimEnd().split('\n')).toEqual([
      'id,email,name,roles,direct_permissions,totp,passkeys,last_login_at,disabled,disabled_at,created_at',
      '1,ada@example.com,Ada Admin,admin,,true,0,2030-02-03T04:05:06.000Z,false,,2030-01-01T00:00:00.000Z',
      `2,grace@example.com,"'=HYPERLINK(""https://evil.example"",""refund"")",,billing.refund,false,0,,false,,2030-01-01T00:00:00.000Z`,
      '3,former@example.com,Former,,,false,0,,true,2030-02-20T08:00:00.000Z,2030-01-01T00:00:00.000Z',
    ])
  }, 60_000)

  it('prints the table by default and refuses two formats at once', () => {
    const text = run([])
    expect(text.code, text.stderr).toBe(0)
    expect(text.stdout).toContain('Access review of 3 accounts')
    expect(text.stdout).toContain('1 account has no second factor.')
    expect(text.stdout).toContain('1 account is disabled and cannot sign in.')

    const both = run(['--json', '--csv'])
    expect(both.code).toBe(9)
    expect(`${both.stdout}${both.stderr}`).toContain('Pick one of --json and --csv.')
  }, 60_000)
})
