/**
 * `buddy user:disable` and `user:enable` (stacksjs/stacks#3605), run as the
 * real CLI against a seeded SQLite file: the account is named by id or by
 * email address, disabling revokes its session and API key and nobody
 * else's, each change is recorded as a security event, and running a command
 * again changes nothing. What a disabled account can no longer do, on every
 * sign-in path, is proved in `core/auth/tests/disabled-accounts.test.ts`.
 */
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { accountStatusMessage } from '../src/commands/user'

describe('user:disable and user:enable messages', () => {
  const account = { id: 1, email: 'ada@example.com' }
  const on = new Date('2030-01-02T03:04:05.000Z')

  it('says what disabling revoked', () => {
    expect(accountStatusMessage(account, 'disable', { changed: true, disabledAt: on, revokedApiKeys: 2 }))
      .toBe('Disabled ada@example.com. It cannot sign in, its sessions and tokens are revoked, and 2 API keys were revoked.')
    expect(accountStatusMessage(account, 'disable', { changed: true, disabledAt: on, revokedApiKeys: 1 }))
      .toBe('Disabled ada@example.com. It cannot sign in, its sessions and tokens are revoked, and 1 API key was revoked.')
  })

  it('says when nothing changed', () => {
    expect(accountStatusMessage(account, 'disable', { changed: false, disabledAt: on, revokedApiKeys: 0 }))
      .toBe('ada@example.com was already disabled on 2030-01-02. Nothing changed.')
    expect(accountStatusMessage(account, 'enable', { changed: false, disabledAt: null, revokedApiKeys: 0 }))
      .toBe('ada@example.com is not disabled. Nothing changed.')
  })

  it('says that enabling restores nothing disabling revoked', () => {
    expect(accountStatusMessage(account, 'enable', { changed: true, disabledAt: null, revokedApiKeys: 0 }))
      .toBe('Enabled ada@example.com. It can sign in again; the sessions, tokens and API keys it had stay revoked.')
  })
})

describe('user:disable and user:enable', () => {
  const source = readFileSync(join(import.meta.dir, '../src/commands/user.ts'), 'utf8')

  it('are registered for lazy loading', () => {
    const lazy = readFileSync(join(import.meta.dir, '../src/lazy-commands.ts'), 'utf8')
    expect(lazy).toContain(`'user:disable':`)
    expect(lazy).toContain(`'user:enable':`)
  })

  // The record of a change is written after the change commits. On SQLite it
  // lands before the process exits whether or not anything waits for it, so
  // the runs below cannot tell; over a network connection to Postgres or
  // MySQL, a process that exits first loses the record.
  it('wait for the security event records before exiting', () => {
    const body = source.slice(source.indexOf('async function changeAccountStatus'), source.indexOf('export function user('))
    const settled = body.indexOf('await securityEventsSettled()')
    expect(settled).toBeGreaterThan(-1)
    expect(settled).toBeLessThan(body.indexOf('process.exit(ExitCode.Success)'))
  })
})

const root = resolve(import.meta.dir, '../../../../..')
const CLI = join(root, 'storage/framework/core/buddy/src/cli.ts')
const KEY = `base64:${'k'.repeat(44)}`
const made: string[] = []

afterAll(() => {
  for (const directory of made) rmSync(directory, { recursive: true, force: true })
})

describe('buddy user:disable and user:enable', () => {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-user-status-'))
  made.push(directory)
  const database = join(directory, 'database/stacks.sqlite')
  // A shell's env and the database, nothing from this repository's `.env`.
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? tmpdir(), APP_KEY: KEY,
    APP_ENV: 'test', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: database }

  function run(args: string[]): { code: number, output: string } {
    const child = Bun.spawnSync([process.execPath, '--no-env-file', CLI, ...args], { cwd: directory, env, stdout: 'pipe', stderr: 'pipe' })
    return { code: child.exitCode ?? -1, output: `${child.stdout.toString()}${child.stderr.toString()}` }
  }

  function rows<T>(sql: string): T[] {
    const sqlite = new Database(database, { readonly: true })
    try {
      return sqlite.query(sql).all() as T[]
    }
    finally {
      sqlite.close()
    }
  }

  const state = () => ({
    disabled: rows<{ id: number, disabled: number }>('SELECT id, disabled_at IS NOT NULL AS disabled FROM users ORDER BY id'),
    sessions: rows<{ user_id: number }>('SELECT user_id FROM sessions ORDER BY user_id'),
    keys: rows<{ name: string, revoked: number }>('SELECT name, revoked_at IS NOT NULL AS revoked FROM api_keys ORDER BY name'),
    events: rows<{ event: string, user_id: string }>('SELECT event, user_id FROM security_events ORDER BY event'),
  })

  it('disables an account named by its email address, and only that account', () => {
    mkdirSync(join(directory, 'storage/framework/core'), { recursive: true })
    mkdirSync(join(directory, 'config'), { recursive: true })
    mkdirSync(join(directory, 'database'), { recursive: true })
    symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir')
    symlinkSync(join(root, 'storage/framework/core/buddy'), join(directory, 'storage/framework/core/buddy'), 'dir')
    writeFileSync(join(directory, 'package.json'), '{"name":"user-status-fixture","private":true}')
    writeFileSync(join(directory, 'bunfig.toml'), 'preload = []\n')
    writeFileSync(join(directory, 'config/database.ts'), `export default { default: 'sqlite', connections: { sqlite: { database: ${JSON.stringify(database)} } } }\n`)
    writeFileSync(join(directory, 'config/auth.ts'), 'export default { securityEvents: true }\n')

    const seed = Bun.spawnSync([process.execPath, `--config=${join(directory, 'bunfig.toml')}`, '--no-env-file', join(import.meta.dir, 'fixtures/user-status-seed.ts')], {
      cwd: join(root, 'storage/framework/core/buddy'), env, stdout: 'pipe', stderr: 'pipe',
    })
    expect(seed.exitCode, `${seed.stdout}\n${seed.stderr}`).toBe(0)

    // Matched the way sign-in matches an address, case ignored.
    const disabled = run(['user:disable', 'ADA@example.com'])
    expect(disabled.code, disabled.output).toBe(0)
    expect(disabled.output).toContain('Disabled ada@example.com. It cannot sign in, its sessions and tokens are revoked, and 1 API key was revoked.')
    expect(state()).toEqual({
      disabled: [{ id: 1, disabled: 1 }, { id: 2, disabled: 0 }],
      sessions: [{ user_id: 2 }],
      keys: [{ name: 'key-1', revoked: 1 }, { name: 'key-2', revoked: 0 }],
      events: [{ event: 'api-key:revoked', user_id: '1' }, { event: 'user:disabled', user_id: '1' }],
    })
  }, 120_000)

  it('changes nothing when the account is already disabled', () => {
    const again = run(['user:disable', '1'])
    expect(again.code, again.output).toBe(0)
    expect(again.output).toMatch(/ada@example\.com was already disabled on \d{4}-\d{2}-\d{2}\. Nothing changed\./)
    expect(state().events).toHaveLength(2)
  }, 60_000)

  it('enables the account named by its id, and leaves what was revoked revoked', () => {
    const enabled = run(['user:enable', '1'])
    expect(enabled.code, enabled.output).toBe(0)
    expect(enabled.output).toContain('Enabled ada@example.com.')
    expect(state()).toEqual({
      disabled: [{ id: 1, disabled: 0 }, { id: 2, disabled: 0 }],
      sessions: [{ user_id: 2 }],
      keys: [{ name: 'key-1', revoked: 1 }, { name: 'key-2', revoked: 0 }],
      events: [{ event: 'api-key:revoked', user_id: '1' }, { event: 'user:disabled', user_id: '1' }, { event: 'user:enabled', user_id: '1' }],
    })

    const again = run(['user:enable', 'ada@example.com'])
    expect(again.code, again.output).toBe(0)
    expect(again.output).toContain('ada@example.com is not disabled. Nothing changed.')
  }, 60_000)

  it('refuses an account that does not exist, and changes nothing', () => {
    for (const named of ['999', 'nobody@example.com', 'ada', '0']) {
      const missing = run(['user:disable', named])
      expect(missing.code, missing.output).toBe(1)
      expect(missing.output).toContain(`No account has the id or email address \`${named}\`.`)
    }
    expect(state().disabled).toEqual([{ id: 1, disabled: 0 }, { id: 2, disabled: 0 }])
  }, 120_000)
})
