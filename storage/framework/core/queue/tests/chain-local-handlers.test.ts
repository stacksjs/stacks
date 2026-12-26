import { test } from 'bun:test'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

test('a process that only dispatches chains does not keep their handlers for good', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    assertIsolatedOk(await runIsolated(`${import.meta.dir}/fixtures/chain-local-handlers.ts`, {
      cwd: database.directory,
      env: { ...database.env, APP_ENV: 'test', QUEUE_DRIVER: 'database' },
      envFile: false,
      preload: [],
      timeoutMs: 30_000,
    }), 'chain local handlers OK')
  })
}, 40_000)
