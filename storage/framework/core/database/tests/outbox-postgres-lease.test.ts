import { test } from 'bun:test'
import { join } from 'node:path'
import { disposablePostgresUrl, withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

const fixture = join(import.meta.dir, 'fixtures/outbox-postgres-lease.ts')

for (const dialect of ['sqlite', 'postgres'] as const) {
  const fake = dialect === 'sqlite'
  test.skipIf(!fake && !disposablePostgresUrl())(`a slow batch is not delivered twice (${fake ? 'postgres statements on sqlite' : 'postgres'})`, async () => {
    await withDisposableDatabase(dialect, async (database) => {
      assertIsolatedOk(await runIsolated(fixture, {
        cwd: database.directory,
        env: { ...database.env, APP_ENV: 'test', ...(fake ? { DB_CONNECTION: 'postgres', OUTBOX_FAKE: '1' } : {}) },
        envFile: false,
        preload: [],
        timeoutMs: 30_000,
      }), 'outbox lease OK')
    })
  }, 40_000)
}
