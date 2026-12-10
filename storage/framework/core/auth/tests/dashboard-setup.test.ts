import { assertIsolatedOk, runIsolated, test, withDisposableDatabase } from '@stacksjs/testing'

test.each(['expiry', 'existing-account', 'concurrent-registration', 'self-registration'])('dashboard setup: %s', async (scenario) => {
  await withDisposableDatabase('sqlite', async (database) => {
    const result = await runIsolated('storage/framework/core/auth/tests/fixtures/dashboard-setup.ts', {
      env: { APP_ENV: 'test', ...database.env },
      envFile: false,
      preload: [],
      args: [scenario],
      timeoutMs: 20_000,
    })
    assertIsolatedOk(result, `dashboard setup ${scenario} passed`)
  })
}, 25_000)
