import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { SQL } from 'bun'
import { DEFAULT_MIGRATION_LOCK_TIMEOUT_MS, resolveMigrationLockTimeoutMs } from '../src/migration-lock-timeout'

/**
 * On Postgres an `ALTER TABLE` waits for every open transaction on its table,
 * and each later query on that table queues behind the waiting `ALTER`. With
 * no limit, one long transaction during a deploy stops the release that is
 * still serving traffic. The migration connection gives up after a while
 * instead.
 *
 * The wiring runs in fixtures/migration-lock-timeout.ts, in its own process
 * and in a directory holding only an app's config, so no `.env` is read. The
 * live case skips unless STACKS_TEST_POSTGRES_URL names a local server.
 */
async function runFixture(options: { mode: 'wiring' | 'live', connection: Record<string, unknown>, safety?: Record<string, unknown>, env?: Record<string, string> }): Promise<{ code: number, output: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'stacks-migration-lock-timeout-'))
  try {
    const bunfig = join(directory, 'bunfig.toml')
    await writeFile(bunfig, '# No application preloads: the fixture configures what it needs.\n')
    await mkdir(join(directory, 'config'))
    await writeFile(join(directory, 'config/database.ts'), `export default ${JSON.stringify({
      default: 'postgres',
      connections: { postgres: options.connection },
      safety: options.safety,
    })}\n`)
    const child = Bun.spawn([process.execPath, `--config=${bunfig}`, '--no-env-file', join(import.meta.dir, 'fixtures/migration-lock-timeout.ts'), options.mode], {
      cwd: directory,
      env: {
        ...process.env,
        APP_ENV: 'testing',
        DB_CONNECTION: 'postgres',
        DB_HOST: String(options.connection.host),
        DB_PORT: String(options.connection.port),
        DB_DATABASE: String(options.connection.name),
        DB_USERNAME: String(options.connection.username),
        DB_PASSWORD: String(options.connection.password),
        DB_MIGRATE_LOCK_TIMEOUT_MS: '',
        ...options.env,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 40_000)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      return { code, output: `${stdout}\n${stderr}` }
    }
    finally {
      clearTimeout(watchdog)
      child.kill('SIGKILL')
    }
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}

describe('the migration lock timeout setting', () => {
  test('is five seconds unless set', () => {
    expect(DEFAULT_MIGRATION_LOCK_TIMEOUT_MS).toBe(5000)
    expect(resolveMigrationLockTimeoutMs(undefined, undefined)).toBe(5000)
    expect(resolveMigrationLockTimeoutMs(undefined, '')).toBe(5000)
  })

  test('comes from the config, and the environment wins over it', () => {
    expect(resolveMigrationLockTimeoutMs(2000, undefined)).toBe(2000)
    expect(resolveMigrationLockTimeoutMs(2000, '9000')).toBe(9000)
    expect(resolveMigrationLockTimeoutMs(2000, 9000)).toBe(9000)
  })

  test('0 waits without a limit, as Postgres reads it', () => {
    expect(resolveMigrationLockTimeoutMs(0, undefined)).toBe(0)
    expect(resolveMigrationLockTimeoutMs(2000, '0')).toBe(0)
  })

  test('a value that is no duration falls through to the next one', () => {
    expect(resolveMigrationLockTimeoutMs(2000, 'soon')).toBe(2000)
    expect(resolveMigrationLockTimeoutMs(-1, '-5')).toBe(5000)
    expect(resolveMigrationLockTimeoutMs(Number.NaN, undefined)).toBe(5000)
    // Past the 32-bit integer Postgres keeps it in, every connection would fail to open.
    expect(resolveMigrationLockTimeoutMs(undefined, '99999999999')).toBe(5000)
  })

  test('is whole milliseconds, and never rounds down to no limit', () => {
    expect(resolveMigrationLockTimeoutMs(1500.4, undefined)).toBe(1500)
    expect(resolveMigrationLockTimeoutMs(0.2, undefined)).toBe(1)
  })
})

// Nothing listens on port 1, so the migration itself fails; the settings it connects with are what is read.
const unreachable = { name: 'stacks', host: '127.0.0.1', port: 1, username: 'stacks', password: 'secret' }

test('the migration connection carries the timeout and the app connection does not', async () => {
  const byDefault = await runFixture({ mode: 'wiring', connection: unreachable, env: { EXPECTED_LOCK_TIMEOUT: '5000' } })
  expect(byDefault.code, byDefault.output).toBe(0)
  const configured = await runFixture({ mode: 'wiring', connection: unreachable, safety: { lockTimeoutMs: 1234 }, env: { EXPECTED_LOCK_TIMEOUT: '1234' } })
  expect(configured.code, configured.output).toBe(0)
}, 90_000)

const server = process.env.STACKS_TEST_POSTGRES_URL

test.skipIf(!server)('a migration gives up on a table another transaction holds', async () => {
  const url = new URL(server!)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    throw new Error('The migration lock timeout test requires a local disposable database server')

  const name = `stacks_lock_timeout_${crypto.randomUUID().replaceAll('-', '')}`
  // Pass `database` explicitly beside the URL so PGDATABASE in CI cannot steer
  // Bun.SQL away from the disposable database onto the maintenance database.
  const admin = new SQL(url.href, { max: 1, database: decodeURIComponent(url.pathname.slice(1)) || undefined })
  await admin.unsafe(`CREATE DATABASE "${name}"`)
  const target = new URL(url)
  target.pathname = `/${name}`
  const holder = new SQL(target.href, { max: 1, database: name })
  try {
    await holder.unsafe('CREATE TABLE held (id int)')
    await holder.begin(async (tx) => {
      await tx.unsafe('LOCK TABLE held IN ACCESS SHARE MODE')
      const run = await runFixture({
        mode: 'live',
        connection: { name, host: url.hostname, port: Number(url.port || 5432), username: decodeURIComponent(url.username), password: decodeURIComponent(url.password) },
        env: {
          DB_MIGRATE_LOCK_TIMEOUT_MS: '500',
          DB_SSL: url.searchParams.get('ssl') === 'true' ? 'true' : 'false',
        },
      })
      expect(run.code, run.output).toBe(0)
      expect(run.output).toContain('held its lock for more than 500ms')
      expect(run.output).not.toContain('migrate:fresh')
    })
  }
  finally {
    await holder.close()
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    await admin.close()
  }
}, 60_000)
