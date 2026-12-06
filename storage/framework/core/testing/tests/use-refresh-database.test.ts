import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { acquireDbConfigLock, ensureDatabaseConfigLoaded, initializeDbConfig } from '@stacksjs/database'
import { resetConnection } from '@stacksjs/query-builder'
import { useRefreshDatabase } from '../src/database'

let releaseLock: () => void

beforeAll(async () => {
  releaseLock = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  resetConnection?.()
  initializeDbConfig({
    app: { env: 'testing' },
    database: {
      default: 'sqlite',
      connections: { sqlite: { database: ':memory:' } },
    },
  })
})

afterAll(() => {
  releaseLock?.()
})

describe('useRefreshDatabase({ auth })', () => {
  it('seeds rows with boolean-to-0/1 SQLite binding, supports pivot tables, and truncates cleanly', async () => {
    const { connection, seed, truncate, refresh } = useRefreshDatabase({
      auth: true,
      registerHooks: false,
      refresh: async () => {
        await connection.unsafe(`
          CREATE TABLE IF NOT EXISTS test_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 0,
            meta TEXT
          )
        `).execute()
        await connection.unsafe(`
          CREATE TABLE IF NOT EXISTS test_item_tag (
            item_id INTEGER NOT NULL,
            tag_id INTEGER NOT NULL,
            PRIMARY KEY (item_id, tag_id)
          )
        `).execute()
      },
    })

    await refresh()

    // Auth tables were migrated because auth: true
    const authTables = await connection.unsafe<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'oauth_access_tokens'`,
    ).execute()
    expect(authTables.length).toBe(1)

    // Seed with JS booleans (converted to 0/1 for SQLite) and JSON object
    const seeded = await seed('test_items', [
      { name: 'Alpha', is_active: true, meta: { tier: 1 } },
      { name: 'Beta', is_active: false },
    ])
    expect(seeded.length).toBe(2)
    expect(seeded[0]!.id).toBeGreaterThan(0)

    const rows = await connection.unsafe<{ id: number, name: string, is_active: number, meta: string | null }>(
      'SELECT id, name, is_active, meta FROM test_items ORDER BY id ASC',
    ).execute()
    expect(rows).toEqual([
      { id: seeded[0]!.id as number, name: 'Alpha', is_active: 1, meta: '{"tier":1}' },
      { id: seeded[1]!.id as number, name: 'Beta', is_active: 0, meta: null },
    ])

    // Seed composite-key pivot table (no id column) with onConflictIgnore
    await seed('test_item_tag', [
      { item_id: seeded[0]!.id, tag_id: 10 },
      { item_id: seeded[0]!.id, tag_id: 10 },
      { item_id: seeded[1]!.id, tag_id: 20 },
    ], { onConflictIgnore: true })

    const pivots = await connection.unsafe<{ item_id: number, tag_id: number }>(
      'SELECT item_id, tag_id FROM test_item_tag ORDER BY tag_id ASC',
    ).execute()
    expect(pivots).toEqual([
      { item_id: seeded[0]!.id as number, tag_id: 10 },
      { item_id: seeded[1]!.id as number, tag_id: 20 },
    ])

    // Truncate listed tables
    await truncate(['test_item_tag', 'test_items'])
    const remainingItems = await connection.unsafe<{ count: number }>('SELECT COUNT(*) AS count FROM test_items').execute()
    const remainingPivots = await connection.unsafe<{ count: number }>('SELECT COUNT(*) AS count FROM test_item_tag').execute()
    expect(remainingItems[0]!.count).toBe(0)
    expect(remainingPivots[0]!.count).toBe(0)
  })
})
