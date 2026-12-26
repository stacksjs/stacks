import { test } from 'bun:test'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

test('a batch is read and counted in the store that holds it, and ends with its transaction', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/batch-store.ts`, {
      cwd: database.directory,
      env: { ...database.env, APP_ENV: 'test', QUEUE_DRIVER: 'database' },
      envFile: false,
      preload: [],
      timeoutMs: 30_000,
    }), 'batch store OK')
  })
}, 40_000)
