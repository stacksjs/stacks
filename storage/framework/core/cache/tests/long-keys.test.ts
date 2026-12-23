import { SQL } from 'bun'
import { describe, expect, test } from 'bun:test'
import { disposablePostgresUrl, withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { DatabaseCacheStore, SingleStoreCacheStore } from '../src'
import { storedKey } from '../src/drivers/long-keys'

const long = `report:${'x'.repeat(300)}`

describe('keys longer than the key column', () => {
  test('a key that fits is stored as it is, counted in characters', () => {
    expect(storedKey('a'.repeat(255))).toEqual({ stored: 'a'.repeat(255) })
    // 255 characters, 510 UTF-16 units.
    expect(storedKey('😀'.repeat(255))).toEqual({ stored: '😀'.repeat(255) })
  })

  test('a longer one keeps its start, fits, and stays distinct', () => {
    const { stored, long: whole } = storedKey(long)
    expect(whole).toBe(long)
    expect([...stored].length).toBeLessThanOrEqual(255)
    expect(stored.startsWith(long.slice(0, 180))).toBe(true)
    expect(storedKey(`${long}y`).stored).not.toBe(stored)
    expect(storedKey('😀'.repeat(256)).stored.isWellFormed()).toBe(true)
  })

  test('MySQL and SingleStore never send a key the column would refuse', async () => {
    const seen: Array<{ sql: string, params: unknown[] }> = []
    const unsafe = async (sql: string, params: unknown[] = []): Promise<unknown> => {
      seen.push({ sql, params })
      return /information_schema/.test(sql) ? [{ name: 'long_key' }] : Object.assign([], { affectedRows: 1 })
    }
    const mysql = new DatabaseCacheStore({ dialect: 'mysql', db: { unsafe }, prefix: 'app' })
    const singlestore = new SingleStoreCacheStore({ prefix: 'app' })
    Object.assign(singlestore, { sql: { unsafe, begin: async (step: (tx: unknown) => Promise<unknown>) => await step({ unsafe }) } })
    for (const store of [mysql, singlestore]) {
      seen.length = 0
      await store.set(long, 1)
      await store.add(long, 1)
      await store.increment(long)
      await store.get(long)
      await store.mget([long])
      await store.getTtl(long)
      await store.ttl(long, 5)
      await store.take(long)
      await store.compareAndDelete(long, 'me')
      await store.del(long)
      await store.keys('report:*')
      const inserts = seen.filter(({ sql }) => sql.startsWith('INSERT'))
      expect(inserts.length).toBeGreaterThanOrEqual(3)
      for (const { sql, params } of inserts) {
        expect(sql).toContain('long_key')
        expect(params[3]).toBe(`app:${long}`)
      }
      for (const { sql, params } of seen.filter(({ sql }) => !sql.startsWith('INSERT')))
        expect(params, sql).not.toContain(`app:${long}`)
      expect(seen.at(-1)!.sql).toContain('COALESCE(long_key, cache_key)')
    }
  })

  test('a table the app manages itself without the column says what to add', async () => {
    const store = new DatabaseCacheStore({ dialect: 'postgres', autoCreate: false, db: { unsafe: async () => [] } })
    await store.set('short', 1)
    await expect(store.set(long, 1)).rejects.toThrow('long_key')
  })

  test('a prefix too long to match on is refused', async () => {
    const store = new DatabaseCacheStore({ dialect: 'postgres', prefix: 'p'.repeat(200), db: { unsafe: async () => [] } })
    await expect(store.get('key')).rejects.toThrow('at most 179 characters')
  })

  test.skipIf(!disposablePostgresUrl())('Postgres: every operation, on a table an earlier release made', async () => {
    await withDisposableDatabase('postgres', async (database) => {
      const sql = new SQL(database.sqlOptions!)
      const db = { unsafe: async (query: string, params: unknown[] = []) => await sql.unsafe(query, params as any[]) }
      try {
        await db.unsafe('CREATE TABLE stacks_cache (cache_key VARCHAR(255) PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT NULL)')
        await db.unsafe(`INSERT INTO stacks_cache VALUES ('app:old', '"kept"', NULL)`)
        const open = (prefix: string) => new DatabaseCacheStore({ dialect: 'postgres', db, prefix })
        // Several processes start at once and all find the column missing.
        await Promise.all(Array.from({ length: 4 }, () => open('app').get('old')))
        const store = open('app')
        const other = open('other')
        const sibling = `${long}-sibling`

        expect(await store.get<string>('old')).toBe('kept')
        await store.set(long, { rows: 1 }, 60)
        await store.set(sibling, 'sibling')
        await other.set(long, 'theirs')
        expect(await store.get<{ rows: number }>(long)).toEqual({ rows: 1 })
        expect(await store.mget([long, sibling, 'old'])).toEqual({ [long]: { rows: 1 }, [sibling]: 'sibling', old: 'kept' })
        expect((await store.keys()).sort()).toEqual(['old', long, sibling].sort())
        expect(await store.keys('*-sibling')).toEqual([sibling])
        expect(await store.add(long, 'again')).toBe(false)
        expect(await store.increment(`${long}:count`)).toBe(1)
        expect(await store.increment(`${long}:count`, 4)).toBe(5)
        expect(await store.ttl(sibling, 60)).toBe(true)
        expect(await store.getTtl(sibling)).toBeGreaterThan(Date.now())
        expect(await store.take<string>(sibling)).toBe('sibling')
        expect(await store.del(long)).toBe(1)
        expect(await store.has(long)).toBe(false)
        await store.flush()
        expect(await store.keys()).toEqual([])
        expect(await other.get<string>(long)).toBe('theirs')
      }
      finally {
        await sql.end()
      }
    })
  }, 30_000)
})
