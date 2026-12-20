import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { configureOrm, getDatabase, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock } from '@stacksjs/database'
import databaseDriver, { castAsTextExpr, quoteDatabaseSearchIdent } from '../src/drivers/database'

describe('Database search driver SQL quoting & dialect-aware CAST', () => {
  describe('quoteDatabaseSearchIdent & castAsTextExpr', () => {
    it('quotes identifiers with double quotes for sqlite/postgres and backticks for mysql-family dialects', () => {
      expect(quoteDatabaseSearchIdent('order', 'sqlite')).toBe('"order"')
      expect(quoteDatabaseSearchIdent('group', 'postgres')).toBe('"group"')
      expect(quoteDatabaseSearchIdent('user', 'mysql')).toBe('`user`')
      expect(quoteDatabaseSearchIdent('key', 'singlestore')).toBe('`key`')
      expect(quoteDatabaseSearchIdent('select', 'vitess')).toBe('`select`')
    })

    it('rejects unsafe SQL identifiers', () => {
      expect(() => quoteDatabaseSearchIdent('users; DROP TABLE users', 'sqlite')).toThrow()
      expect(() => quoteDatabaseSearchIdent('col"name', 'postgres')).toThrow()
      expect(() => quoteDatabaseSearchIdent('col`name', 'mysql')).toThrow()
    })

    it('uses CAST(... AS CHAR) on MySQL-family dialects and CAST(... AS TEXT) on SQLite/Postgres', () => {
      expect(castAsTextExpr('key', 'mysql')).toBe('CAST(`key` AS CHAR)')
      expect(castAsTextExpr('order', 'singlestore')).toBe('CAST(`order` AS CHAR)')
      expect(castAsTextExpr('group', 'vitess')).toBe('CAST(`group` AS CHAR)')
      expect(castAsTextExpr('key', 'sqlite')).toBe('CAST("key" AS TEXT)')
      expect(castAsTextExpr('order', 'postgres')).toBe('CAST("order" AS TEXT)')
    })
  })

  describe('reserved-word tables and columns on live SQLite', () => {
    let releaseLock: () => void

    beforeAll(async () => {
      releaseLock = await acquireDbConfigLock()
      configureOrm({ database: ':memory:' })
      const sqlite = getDatabase()
      sqlite.run(`CREATE TABLE "order" (
        "id" INTEGER PRIMARY KEY AUTOINCREMENT,
        "group" TEXT,
        "user" TEXT,
        "key" TEXT,
        "deleted_at" TEXT
      )`)
      sqlite.run(`INSERT INTO "order" ("group", "user", "key", "deleted_at") VALUES
        ('alpha', 'alice', 'k-100', NULL),
        ('beta', 'bob', 'k-200', NULL),
        ('alpha', 'charlie', 'k-300', '2026-01-01 00:00:00')
      `)
    })

    afterAll(() => {
      databaseDriver.resetClient?.()
      releaseOrm()
      releaseLock()
    })

    it('searches, filters, sorts, projects, and fetches documents using reserved SQL keywords', async () => {
      await databaseDriver.updateDisplayedAttributes('order', ['group', 'user', 'key'])

      const res = await databaseDriver.search('order', {
        q: 'alice',
        query_by: ['user', 'key'],
        filter: { group: 'alpha', __soft_deleted: false },
        sort: 'key:desc',
      })
      expect(res.estimatedTotalHits).toBe(1)
      expect(res.hits).toEqual([{ id: 1, group: 'alpha', user: 'alice', key: 'k-100' }])

      const strFilter = await databaseDriver.search('order', {
        q: '',
        filter: 'group = "beta" AND deleted_at IS NULL',
        sort: 'user:asc',
      })
      expect(strFilter.estimatedTotalHits).toBe(1)
      expect(strFilter.hits[0]?.user).toBe('bob')

      // Introspect text columns automatically on reserved table name
      const autoIntrospect = await databaseDriver.search('order', {
        q: 'k-200',
      })
      expect(autoIntrospect.estimatedTotalHits).toBe(1)
      expect(autoIntrospect.hits[0]?.id).toBe(2)

      // getDocument on reserved table name
      const doc = await databaseDriver.getDocument('order', 1)
      expect(doc.user).toBe('alice')
    })

    it('finds exact non-ASCII text, which SQLite LOWER() does not fold', async () => {
      getDatabase().run(`INSERT INTO "order" ("group", "user", "key", "deleted_at") VALUES ('gamma', 'Émile', 'k-400', NULL)`)
      const res = await databaseDriver.search('order', { q: 'Émile', query_by: ['user'] })
      expect(res.hits.map((h: Record<string, unknown>) => h.user)).toEqual(['Émile'])
      // ASCII stays case-insensitive.
      const ascii = await databaseDriver.search('order', { q: 'ALICE', query_by: ['user'] })
      expect(ascii.hits.map((h: Record<string, unknown>) => h.user)).toEqual(['alice'])
    })
  })
})
