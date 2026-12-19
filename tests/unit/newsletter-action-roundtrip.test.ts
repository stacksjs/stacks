import { assertIsolatedOk, runIsolated, test, withDisposableDatabase } from '@stacksjs/testing'

test('newsletter confirmation and welcome links complete a single list signup', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    const result = await runIsolated('tests/unit/fixtures/newsletter-action-roundtrip.ts', {
      env: { ...database.env, APP_ENV: 'test', APP_KEY: 'test-only-newsletter-actions', MAIL_MAILER: 'capture' },
      envFile: false,
      preload: [],
      timeoutMs: 25_000,
    })
    assertIsolatedOk(result, 'newsletter actions OK')
  })
}, 30_000)
