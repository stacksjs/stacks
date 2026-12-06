import { test } from 'bun:test'
import { join } from 'node:path'
import { disposablePostgresUrl, withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

/**
 * Account settings over a real database: changing the email address through a
 * signed link sent to the new address, and the provider accounts linked to a
 * signed-in user.
 */
for (const dialect of ['sqlite', 'postgres'] as const) {
  test.skipIf(dialect === 'postgres' && !disposablePostgresUrl())(`${dialect}: email change links and linked provider accounts`, async () => {
    await withDisposableDatabase(dialect, async (database) => {
      assertIsolatedOk(await runIsolated(join(import.meta.dir, 'fixtures/account-self-service.ts'), {
        env: { ...database.env, APP_ENV: 'test', STACKS_ACCOUNT_DIRECTORY: database.directory },
        envFile: false,
        preload: [],
        timeoutMs: 30_000,
      }), 'account self-service OK')
    }, { prefix: 'stacks_account' })
  }, 90_000)
}
