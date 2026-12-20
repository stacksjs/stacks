/**
 * stacksjs/stacks#3181: the Errors page reads must answer what the whole-table
 * reads did. See fixtures/error-aggregates.ts for what runs.
 *
 * The fixture runs west of UTC: `created_at` is stored as zoneless UTC, and
 * reading it with `new Date()` shifted first/last seen and the hourly timeline
 * by the server's offset, which a run in UTC cannot see.
 *
 * Each dialect gets its own disposable database. The server cases skip unless
 * STACKS_TEST_POSTGRES_URL / STACKS_TEST_MYSQL_URL name a local one, so CI and
 * a laptop without them still run the SQLite case.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { SQL } from 'bun'
import { expect, test } from 'bun:test'

for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
  const connection = dialect === 'postgres' ? process.env.STACKS_TEST_POSTGRES_URL : process.env.STACKS_TEST_MYSQL_URL
  test.concurrent.skipIf(dialect !== 'sqlite' && !connection)(`${dialect} error stats, timeline and groups match the whole-table reads`, async () => {
    const url = dialect === 'sqlite' ? undefined : new URL(connection!)
    if (url && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      throw new Error('Commerce error aggregate tests require a local disposable database server')
    const directory = await mkdtemp(join(tmpdir(), 'stacks-commerce-error-aggregates-'))
    const name = `stacks_error_aggregates_${crypto.randomUUID().replaceAll('-', '')}`
    const admin = url ? new SQL(url.href) : undefined
    const quoted = dialect === 'mysql' ? `\`${name}\`` : `"${name}"`
    let created = false
    try {
      const config = join(directory, 'bunfig.toml')
      await writeFile(config, 'preload = []\n')
      if (admin) { await admin.unsafe(`CREATE DATABASE ${quoted}`); created = true }
      const child = Bun.spawn([process.execPath, `--config=${config}`, '--no-env-file', `${import.meta.dir}/../src/tests/fixtures/error-aggregates.ts`], {
        env: {
          ...process.env, APP_ENV: 'test', TZ: 'America/Los_Angeles', DB_CONNECTION: dialect, DB_QUERY_LOGGING_ENABLED: 'false',
          DB_DATABASE_PATH: dialect === 'sqlite' ? join(directory, 'error-aggregates.sqlite') : ':memory:',
          STACKS_COMMERCE_ERROR_AGGREGATES_CONFIG: config,
          ...(url ? { DB_DATABASE: name, DB_HOST: url.hostname, DB_PORT: url.port || (dialect === 'mysql' ? '3306' : '5432'),
          DB_USERNAME: decodeURIComponent(url.username), DB_PASSWORD: decodeURIComponent(url.password),
          DB_SSL: url.searchParams.get('ssl') === 'true' ? 'true' : 'false' } : {}),
        }, stdout: 'pipe', stderr: 'pipe',
      })
      let timedOut = false
      const watchdog = setTimeout(() => { timedOut = true; child.kill() }, 55_000)
      try {
        const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
        expect(timedOut, 'commerce error aggregates must finish without a watchdog kill').toBe(false)
        expect(code, `${stdout}\n${stderr}`).toBe(0)
        expect(stdout).toContain('commerce error aggregates OK')
      }
      finally { clearTimeout(watchdog); child.kill() }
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
