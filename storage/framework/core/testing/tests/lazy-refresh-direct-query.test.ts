import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireDbConfigLock, db, initializeDbConfig } from '@stacksjs/database'
import { lazilyRefreshDatabase, resetLazyRefreshDatabase } from '../src/database'

describe('lazilyRefreshDatabase wired into database pre-query hook', () => {
  let releaseLock: () => void
  let tempDir: string

  beforeAll(async () => {
    releaseLock = await acquireDbConfigLock()
    tempDir = mkdtempSync(join(tmpdir(), 'stacks-lazy-db-'))
    initializeDbConfig({
      app: { env: 'testing' },
      database: {
        default: 'sqlite',
        connections: {
          sqlite: { database: join(tempDir, 'lazy.sqlite') },
        },
      },
    })
  })

  afterEach(() => {
    resetLazyRefreshDatabase()
  })

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true })
    releaseLock()
  })

  it('triggers lazy refresh automatically on direct db.selectFrom and db.unsafe queries', async () => {
    let customRefreshes = 0
    const ctrl = lazilyRefreshDatabase({
      registerHooks: false,
      refresh: async () => {
        customRefreshes++
        await db.unsafe('CREATE TABLE IF NOT EXISTS lazy_direct (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT)').execute()
        await db.unsafe('DELETE FROM lazy_direct').execute()
        await db.unsafe('INSERT INTO lazy_direct (label) VALUES (?)', [`seeded-${customRefreshes}`]).execute()
      },
    })

    // Before any query, nothing has refreshed yet
    ctrl.beginTest()
    expect(ctrl.isRefreshed()).toBe(false)
    expect(ctrl.refreshCount()).toBe(0)

    // Direct db.selectFrom triggers the refresh automatically
    const rows = await db.selectFrom('lazy_direct').selectAll().execute()
    expect(ctrl.isRefreshed()).toBe(true)
    expect(ctrl.refreshCount()).toBe(1)
    expect(rows).toHaveLength(1)
    expect((rows[0] as Record<string, unknown>).label).toBe('seeded-1')

    // Second query in the same test does NOT re-refresh
    await db.unsafe('INSERT INTO lazy_direct (label) VALUES (?)', ['second']).execute()
    const afterSecond = await db.selectFrom('lazy_direct').selectAll().execute()
    expect(ctrl.refreshCount()).toBe(1)
    expect(afterSecond).toHaveLength(2)

    await ctrl.endTest()

    // Next test that never queries DB never triggers refresh
    ctrl.beginTest()
    expect(ctrl.isRefreshed()).toBe(false)
    expect(ctrl.refreshCount()).toBe(1)
    await ctrl.endTest()

    // Next test using direct db.unsafe triggers refresh again
    ctrl.beginTest()
    const unsafeRows = await db.unsafe('SELECT label FROM lazy_direct').execute()
    expect(ctrl.isRefreshed()).toBe(true)
    expect(ctrl.refreshCount()).toBe(2)
    expect(unsafeRows).toHaveLength(1)
    expect((unsafeRows[0] as Record<string, unknown>).label).toBe('seeded-2')

    await ctrl.reset()
  })
})
