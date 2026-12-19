import { test } from 'bun:test'
import { join } from 'node:path'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

// The commerce harness owns the database configuration for its process.
test('storefront cart and checkout actions preserve totals and validate edits', async () => {
  const result = await runIsolated(join(import.meta.dir, 'fixtures/cart.ts'), {
    mode: 'test', envFile: false, inheritEnv: false, preload: [], timeoutMs: 20_000,
  })
  assertIsolatedOk(result)
}, 25_000)
