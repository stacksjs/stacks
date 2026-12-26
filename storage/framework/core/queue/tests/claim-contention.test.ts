import { test } from 'bun:test'
import process from 'node:process'
import { SQL } from 'bun'
import { disposablePostgresUrl, withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

// Workers that look at the same moment all see the same oldest job.
const fixture = `${import.meta.dir}/fixtures/claim-contention.ts`

for (const dialect of ['sqlite', 'postgres'] as const) {
  test.skipIf(dialect === 'postgres' && !disposablePostgresUrl())(`${dialect}: no worker leaves empty-handed while jobs are waiting`, async () => {
    await withDisposableDatabase(dialect, async (database) => {
      assertIsolatedOk(await runIsolated(fixture, { cwd: database.directory, env: { ...database.env, APP_ENV: 'test' }, envFile: false, preload: [], timeoutMs: 20_000 }), 'claim contention OK')
    })
  }, 30_000)
}

const mysql = process.env.STACKS_TEST_MYSQL_URL
test.skipIf(!mysql)('mysql: no worker leaves empty-handed while jobs are waiting', async () => {
  const url = new URL(mysql!)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('This test needs a local MySQL server')
  const name = `stacks_queue_claim_${crypto.randomUUID().replaceAll('-', '')}`
  const admin = new SQL(url.href)
  try {
    await admin.unsafe(`CREATE DATABASE ${name}`)
    assertIsolatedOk(await runIsolated(fixture, {
      env: { APP_ENV: 'test', DB_CONNECTION: 'mysql', DB_DATABASE: name, DB_HOST: url.hostname, DB_PORT: url.port || '3306', DB_USERNAME: decodeURIComponent(url.username), DB_PASSWORD: decodeURIComponent(url.password), DB_SSL: url.searchParams.get('ssl') === 'true' ? 'true' : 'false' },
      envFile: false,
      preload: [],
      timeoutMs: 20_000,
    }), 'claim contention OK')
  }
  finally {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`)
    await admin.close()
  }
}, 30_000)
