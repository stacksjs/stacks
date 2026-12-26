import { test } from 'bun:test'
import { join } from 'node:path'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

test('trait writes can be repeated, and every tag and category name gets a slug', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    assertIsolatedOk(await runIsolated(join(import.meta.dir, 'fixtures/trait-writes.ts'), {
      cwd: database.directory,
      env: { ...database.env, APP_ENV: 'test' },
      envFile: false,
      preload: [],
      timeoutMs: 30_000,
    }), 'trait writes OK')
  })
}, 40_000)
