import { test } from 'bun:test'
import { join } from 'node:path'
import { disposablePostgresUrl, withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

for (const dialect of ['sqlite', 'postgres'] as const) {
  test.skipIf(dialect === 'postgres' && !disposablePostgresUrl())(`${dialect}: simultaneous cart edits preserve quantities and totals`, async () => {
    await withDisposableDatabase(dialect, async (database) => {
      const result = await runIsolated(join(import.meta.dir, 'fixtures/cart-concurrency.ts'), {
        env: { APP_ENV: 'test', CART_TEST_DATABASE: database.name, APP_KEY: 'storefront-fixture', ...database.env },
        envFile: false,
        inheritEnv: false,
        preload: [],
        timeoutMs: 25_000,
      })
      assertIsolatedOk(result, 'cart edits OK')
    })
  }, 30_000)
}
