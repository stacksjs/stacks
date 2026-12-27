import type { PruneAnalyticsEventsOptions } from '@stacksjs/analytics'
import { expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'
import { createMemoryInventoryHoldStore } from '@stacksjs/commerce'
import prune from '../../../defaults/app/Jobs/Analytics/PruneAnalyticsEventsJob'
import expire from '../../../defaults/app/Jobs/Commerce/ReleaseExpiredHoldsJob'

const instant = new Date('2025-03-02T12:00:00.000Z')
const queued = JSON.parse(JSON.stringify({ now: instant }))

test('queued analytics pruning uses the original cutoff after JSON serialization', async () => {
  const db = {
    deleteFrom: () => ({ where: () => ({ executeTakeFirst: () => 0 }) }),
  } as unknown as PruneAnalyticsEventsOptions['db']
  expect(await prune.handle!({ ...queued, olderThanDays: 1, db })).toMatchObject({ cutoff: '2025-03-01T12:00:00.000' })
})

test('a serialized hold sweep releases only holds due at the scheduled time', async () => {
  const store = createMemoryInventoryHoldStore()
  const now = instant.getTime()
  for (const delta of [0, 1]) {
    await store.saveHold({
      id: String(delta), cartId: 1, productId: 1, quantity: 1, status: 'active',
      createdAt: now - 100, updatedAt: now - 100, expiresAt: now + delta,
    })
  }
  expect(await expire.handle!({ ...queued, store })).toEqual({ released: 1, holdIds: ['0'] })
  await expect(expire.handle!({ now: 1.5, store })).rejects.toThrow()
})

test('queued cart recovery keeps the intended idle-time window', async () => {
  const commerce = await import('@stacksjs/commerce')
  const { default: recover } = await import('../../../defaults/app/Jobs/Commerce/DispatchAbandonedCartRecoveryJob')
  const support = await import('../../../defaults/app/Jobs/Support')
  const migrated = spyOn(support, 'jobTablesExist').mockResolvedValue(true)
  const scan = spyOn(commerce, 'dispatchAbandonedCartRecovery').mockResolvedValue({ scanned: 0, dispatched: 0, failed: 0, results: [] })
  try {
    await recover.handle!({ ...queued, secret: 'fixture' })
    expect(scan.mock.calls[0]?.[0].now).toEqual(instant)
  }
  finally {
    scan.mockRestore()
    migrated.mockRestore()
  }
})

test('queued quarantine cleanup keeps the scheduled retention cutoff', async () => {
  const malware = await import('@stacksjs/malware')
  const { default: cleanup } = await import('../../../defaults/app/Jobs/PruneQuarantinedFilesJob')
  const remove = spyOn(malware, 'pruneQuarantine').mockResolvedValue({ pruned: 0, retentionDays: 30 })
  try {
    await cleanup.handle(queued)
    expect(remove.mock.calls[0]?.[0]?.now).toEqual(instant)
  }
  finally {
    remove.mockRestore()
  }
})

test('a missing optional table skips the sweep, but unrelated errors still reach retries', async () => {
  const store = createMemoryInventoryHoldStore()
  for (const message of ['no such table: inventory_holds', 'relation "public.inventory_holds" does not exist', "Table 'shop.inventory_holds' doesn't exist"]) {
    store.expireActiveHolds = async () => { throw new Error(message) }
    expect(await expire.handle!({ store })).toMatchObject({ skipped: true })
  }
  for (const message of ['no such table: audit_log', "Storage target doesn't exist"]) {
    store.expireActiveHolds = async () => { throw new Error(message) }
    await expect(expire.handle!({ store })).rejects.toThrow(message)
  }
})

test('cart recovery records a failed listener and continues with the next cart', async () => {
  const result = await runIsolated(join(import.meta.dir, 'fixtures/cart-recovery.ts'), {
    mode: 'test', envFile: false, inheritEnv: false, preload: [], timeoutMs: 20_000,
  })
  assertIsolatedOk(result)
}, 25_000)

test('daily analytics rollups honor configured batch and memory limits', async () => {
  const { default: rollup } = await import('../../../defaults/app/Jobs/Analytics/RollupDailyAnalyticsJob')
  const query = {
    select: () => query,
    where: () => query,
    execute: () => [
      { name: 'one', properties: { visitorHash: 'a' } },
      { name: 'two', properties: { visitorHash: 'b' } },
    ],
  }
  const db = { selectFrom: () => query } as unknown as PruneAnalyticsEventsOptions['db']
  const options = { db, persist: false, date: '2025-03-01' }
  await expect(rollup.handle!({ ...options, batchSize: 0 })).rejects.toThrow('batchSize')
  expect(await rollup.handle!({ ...options, maxCardinality: 1, maxUniqueVisitors: 1 })).toMatchObject({
    totalEvents: 2,
    uniqueVisitors: 1,
    eventsByName: { 'one': 1, '(other)': 1 },
  })
})

test('the commerce recovery jobs do nothing, quietly, in an app without commerce', async () => {
  const result = await runIsolated(join(import.meta.dir, 'fixtures/commerce-recovery-no-tables.ts'), {
    mode: 'test', envFile: false, inheritEnv: false, preload: [], timeoutMs: 20_000,
  })
  assertIsolatedOk(result)
}, 25_000)

test('the commerce recovery jobs act on the config of the app, not on defaults read too early', async () => {
  const result = await runIsolated(join(import.meta.dir, 'fixtures/commerce-recovery-late-config.ts'), {
    mode: 'test', envFile: false, inheritEnv: false, preload: [], timeoutMs: 20_000,
  })
  assertIsolatedOk(result)
}, 25_000)

test('the other default jobs do nothing, quietly, without their tables', async () => {
  const result = await runIsolated(join(import.meta.dir, 'fixtures/default-jobs-no-tables.ts'), {
    mode: 'test', envFile: false, inheritEnv: false, preload: [], timeoutMs: 20_000,
  })
  assertIsolatedOk(result)
}, 25_000)

test('analytics events are deleted only as the app asks', async () => {
  const result = await runIsolated(join(import.meta.dir, 'fixtures/analytics-retention.ts'), {
    mode: 'test', envFile: false, inheritEnv: false, preload: [], timeoutMs: 20_000,
  })
  assertIsolatedOk(result)
}, 25_000)
