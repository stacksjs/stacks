import { test } from 'bun:test'
import { join } from 'node:path'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

test('tenants, posts, confirmed passwords, remember-me and passkey options keep to their account', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    assertIsolatedOk(await runIsolated(join(import.meta.dir, 'fixtures/account-boundaries.ts'), {
      env: { ...database.env, APP_ENV: 'test' },
      envFile: false,
      preload: [],
      timeoutMs: 30_000,
    }), 'account boundaries OK')
  }, { prefix: 'stacks_boundaries' })
}, 60_000)
