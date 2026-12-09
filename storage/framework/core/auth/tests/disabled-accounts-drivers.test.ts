import { SQL } from 'bun'
import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * disableUser() and enableUser() (stacksjs/stacks#3605) on SQLite, and on
 * Postgres and MySQL when STACKS_TEST_POSTGRES_URL / STACKS_TEST_MYSQL_URL
 * name a disposable local server: two operators disabling one account at
 * once change it once, a step that fails rolls every table back, and the
 * moment it was disabled reads back as written. Every sign-in path a disabled
 * account is refused on is proved in disabled-accounts.test.ts.
 */
for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
  const connection = dialect === 'postgres' ? process.env.STACKS_TEST_POSTGRES_URL : process.env.STACKS_TEST_MYSQL_URL
  test.concurrent.skipIf(dialect !== 'sqlite' && !connection)(`${dialect} disables and enables an account in one locked transaction`, async () => {
    const url = dialect === 'sqlite' ? undefined : new URL(connection!)
    if (url && (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.port || ['5432', '3306'].includes(url.port)))
      throw new Error('The disabled accounts drivers test needs a local disposable database server on a non-default port')
    const directory = await mkdtemp(join(tmpdir(), 'stacks-disabled-drivers-'))
    const name = `stacks_disabled_${crypto.randomUUID().replaceAll('-', '')}`
    const admin = url ? new SQL(url.href, { max: 1 }) : undefined
    const quoted = dialect === 'mysql' ? `\`${name}\`` : `"${name}"`
    let created = false
    try {
      const config = join(directory, 'bunfig.toml')
      await writeFile(config, 'preload = []\n')
      if (admin) { await admin.unsafe(`CREATE DATABASE ${quoted}`); created = true }
      const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/fixtures/disabled-accounts-drivers.ts`], {
        cwd: join(import.meta.dir, '..'),
        env: {
          ...process.env, APP_ENV: 'test', MAIL_MAILER: 'log', DB_CONNECTION: dialect, DB_QUERY_LOGGING_ENABLED: 'false',
          DB_DATABASE_PATH: dialect === 'sqlite' ? join(directory, 'disabled.sqlite') : ':memory:', STACKS_DISABLED_DRIVERS_DIR: directory,
          ...(url ? { DB_DATABASE: name, DB_HOST: url.hostname, DB_PORT: url.port, DB_USERNAME: decodeURIComponent(url.username),
            DB_PASSWORD: decodeURIComponent(url.password), DB_SSL: url.searchParams.get('ssl') === 'true' ? 'true' : 'false' } : {}),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const watchdog = setTimeout(() => child.kill(), 50_000)
      try {
        const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
        expect(code, `${stdout}\n${stderr}`).toBe(0)
        expect(stdout).toContain(`disabled accounts on ${dialect} OK`)
      }
      finally { clearTimeout(watchdog); child.kill(); await child.exited }
    }
    finally {
      try { if (created) await admin!.unsafe(`DROP DATABASE ${quoted}${dialect === 'postgres' ? ' WITH (FORCE)' : ''}`) }
      finally {
        try { await admin?.close() }
        finally { await rm(directory, { recursive: true, force: true }) }
      }
    }
  }, 60_000)
}
