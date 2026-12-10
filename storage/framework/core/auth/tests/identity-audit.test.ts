import { test } from 'bun:test'
import { withDisposableDatabase } from '../../testing/src/disposable-database'
import { assertIsolatedOk, runIsolated } from '../../testing/src/isolated'

test('built-in role and permission changes are transactionally audited under a compliance profile', async () => {
  await withDisposableDatabase('sqlite', async (database) => {
    const result = await runIsolated(`${import.meta.dir}/fixtures/identity-audit.ts`, {
      env: { ...database.env, APP_ENV: 'test' },
      envFile: false,
      preload: [],
      timeoutMs: 20_000,
    })
    assertIsolatedOk(result, 'identity audit OK')
  })
}, 25_000)
