import { test } from 'bun:test'
import { join } from 'node:path'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'

// The commerce harness owns the database configuration for its process.
test('checkout rejects changed carts without consuming inventory or sending receipts', async () => {
  const result = await runIsolated(join(import.meta.dir, 'fixtures/checkout-conflict.ts'), {
    mode: 'test', envFile: false, preload: [], timeoutMs: 20_000,
  })
  assertIsolatedOk(result)
}, 25_000)
