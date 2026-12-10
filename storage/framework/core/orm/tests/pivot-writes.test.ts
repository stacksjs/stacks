import { assertIsolatedOk, disposablePostgresUrl, runIsolated, test, withDisposableDatabase } from '@stacksjs/testing'

for (const dialect of ['sqlite', 'postgres'] as const) {
  test.skipIf(dialect === 'postgres' && !disposablePostgresUrl())(`belongsToMany writes use the resolved pivot on ${dialect}`, async () => {
    await withDisposableDatabase(dialect, async (database) => {
      const run = await runIsolated('storage/framework/core/orm/tests/fixtures/pivot-writes.ts', {
        env: { APP_ENV: 'test', ...database.env },
        envFile: false,
        preload: [],
        timeoutMs: 30_000,
      })
      assertIsolatedOk(run, 'pivot writes OK')
    })
  }, 35_000)
}
