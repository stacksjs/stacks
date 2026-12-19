import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { configureOrm, getDatabase, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock } from '@stacksjs/database'
import collectionDriver, { clearCollectionStore } from '../src/drivers/collection'
import databaseDriver, { configureDatabaseSearch } from '../src/drivers/database'
import nullDriver from '../src/drivers/null'
import { resetSearchEngineDriver, setSearchEngineDriver, useSearchEngine } from '../src'

const CONTRACT = join(import.meta.dir, '..', '..', 'types', 'src', 'search-engine.ts')

function contractMembers(): string[] {
  const source = readFileSync(CONTRACT, 'utf-8')
  const body = source.slice(source.indexOf('export interface SearchEngineDriver {'))
  const block = body.slice(0, body.indexOf('\n}\n'))
  return [...block.matchAll(/^ {2}(\w+)(\?)?:/gm)].filter(m => !m[2]).map(m => m[1]!)
}

describe('Scout zero-dependency drivers (database, collection, null)', () => {
  const members = contractMembers()

  for (const [name, driver] of Object.entries({
    database: databaseDriver,
    collection: collectionDriver,
    null: nullDriver,
  })) {
    it(`${name} driver implements every SearchEngineDriver contract member`, () => {
      const missing = members.filter(
        member => member !== 'capabilities' && typeof (driver as unknown as Record<string, unknown>)[member] !== 'function',
      )
      expect(missing).toEqual([])
      expect(typeof driver.capabilities?.geo).toBe('object')
    })
  }

  describe('collection driver (in-memory)', () => {
    beforeEach(() => {
      clearCollectionStore()
    })

    it('refuses blank filters for bulk deletion', async () => {
      await collectionDriver.addDocument('posts', { id: 1 })
      for (const filter of ['', '   ', [], ['']])
        await expect(collectionDriver.deleteDocuments('posts', filter)).rejects.toThrow(/filter/i)

      expect(await collectionDriver.getDocument('posts', 1)).toEqual({ id: 1 })
    })

    it('preserves fields when emplacing existing records and inserts new ones', async () => {
      await collectionDriver.addDocument('books', { id: 1, title: 'Tides', copies: 1 })
      const result = await collectionDriver.importDocuments('books', [
        { id: 1, copies: 3 },
        { id: 2, title: 'Coast' },
      ], { action: 'emplace' })
      expect(result.imported).toBe(2)
      expect(await collectionDriver.getDocument('books', 1)).toEqual({ id: 1, title: 'Tides', copies: 3 })
      expect(await collectionDriver.getDocument('books', 2)).toEqual({ id: 2, title: 'Coast' })
    })

    it('cannot overwrite a custom primary key with an unrelated id', async () => {
      await collectionDriver.createIndex('books', { primaryKey: 'isbn' })
      const book = { isbn: '123', title: 'Coast' }
      await collectionDriver.addDocument('books', book)
      const invalid = { id: '123', title: 'Tides' }
      const result = await collectionDriver.importDocuments('books', [invalid])
      expect(result.failed).toBe(1)
      await expect(collectionDriver.addDocument('books', invalid)).rejects.toThrow(/isbn/)
      await expect(collectionDriver.updateDocument('books', invalid)).rejects.toThrow(/isbn/)
      expect(await collectionDriver.getDocument('books', '123')).toEqual(book)
    })

    it('reports missing records on update without inserting them', async () => {
      const result = await collectionDriver.importDocuments('books', [{ id: 1, copies: 2 }], { action: 'update' })
      expect(result.failed).toBe(1)
      expect(result.imported).toBe(0)
      expect(result.failureSample[0]).toMatchObject({ line: 1, id: 1 })
      expect((await collectionDriver.search('books')).hits).toHaveLength(0)
    })

    it('pages a union once across indexes and ignores each search’s paging', async () => {
      await collectionDriver.addDocuments('books', [{ id: 1 }, { id: 2 }, { id: 3 }])
      await collectionDriver.addDocument('articles', { id: 4 })
      const result = await collectionDriver.multiSearch(
        [{ index: 'books', offset: 99, limit: 0 }, { index: 'articles', page: 2 }],
        { offset: 2, limit: 2 },
        { union: true },
      )
      expect(result.union?.hits.map(hit => hit.id)).toEqual([3, 4])
      expect(result.union?.estimatedTotalHits).toBe(4)
    })

    it('reports progress once per batch including failed rows', async () => {
      const progress: Array<{ imported: number, failed: number }> = []
      await collectionDriver.importDocuments('books', [{ id: 1 }, {}, {}, { id: 2 }], {
        batchSize: 2,
        onProgress: totals => progress.push(totals),
      })
      expect(progress).toEqual([{ imported: 1, failed: 1 }, { imported: 2, failed: 2 }])
    })

    it('supports indexing, tokenized search, filters, sorting, pagination, aliases, and multiSearch union', async () => {
      await collectionDriver.addDocuments('products', [
        { id: '1', name: 'Mechanical Keyboard', category: 'peripherals', price: 150, in_stock: true },
        { id: '2', name: 'Wireless Mouse', category: 'peripherals', price: 60, in_stock: true },
        { id: '3', name: 'Mechanical Watch', category: 'accessories', price: 300, in_stock: false },
        { id: '4', name: 'Ergonomic Keyboard', category: 'peripherals', price: 220, in_stock: true },
      ])

      // Token search + filter + sort
      const res = await collectionDriver.search('products', {
        q: 'keyboard',
        filter: { category: 'peripherals', in_stock: true },
        sort: 'price:desc',
      })
      expect(res.estimatedTotalHits).toBe(2)
      expect(res.hits.map(h => h.name)).toEqual(['Ergonomic Keyboard', 'Mechanical Keyboard'])

      // String filter + pagination
      const page2 = await collectionDriver.search('products', {
        q: '',
        filter: 'price >= 100 AND in_stock = true',
        sort: { price: 'asc' },
        limit: 1,
        offset: 1,
      })
      expect(page2.estimatedTotalHits).toBe(2)
      expect(page2.hits.map(h => h.name)).toEqual(['Ergonomic Keyboard'])

      // Aliases
      await collectionDriver.upsertAlias('products_live', 'products')
      const viaAlias = await collectionDriver.search('products_live', { q: 'mouse' })
      expect(viaAlias.hits.map(h => h.id)).toEqual(['2'])

      // Update + delete + deleteDocuments
      await collectionDriver.updateDocument('products', { id: '2', name: 'Pro Wireless Mouse' } as any)
      expect((await collectionDriver.getDocument('products', '2')).name).toBe('Pro Wireless Mouse')
      await collectionDriver.deleteDocuments('products', 'in_stock = false')
      expect((await collectionDriver.search('products', { q: 'watch' })).hits).toEqual([])

      // multiSearch union
      await collectionDriver.addDocument('articles', { id: 'a1', title: 'Best Mechanical Keyboards 2026' })
      const multi = await collectionDriver.multiSearch(
        [{ index: 'products', q: 'mechanical' }, { index: 'articles', q: 'mechanical' }],
        {},
        { union: true },
      )
      expect(multi.union?.hits.length).toBe(2)

      // Runtime driver switching via setSearchEngineDriver
      await setSearchEngineDriver('collection')
      expect((await useSearchEngine().search('products', { q: 'Pro' })).hits).toHaveLength(1)
      resetSearchEngineDriver()
    })
  })

  describe('database driver (zero-dependency SQL)', () => {
    let sqlite: Database
    let releaseLock: () => void

    beforeAll(async () => {
      releaseLock = await acquireDbConfigLock()
      configureOrm({ database: ':memory:' })
      sqlite = getDatabase()
      sqlite.run(`CREATE TABLE search_books (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT,
        author TEXT,
        genre TEXT,
        rating INTEGER,
        deleted_at TEXT
      )`)
      sqlite.run(`INSERT INTO search_books (title, author, genre, rating, deleted_at) VALUES
        ('Designing Data-Intensive Applications', 'Martin Kleppmann', 'systems', 5, NULL),
        ('Clean Architecture', 'Robert Martin', 'software', 4, NULL),
        ('Database Internals', 'Alex Petrov', 'systems', 5, NULL),
        ('Archived Systems Manual', 'Old Author', 'systems', 2, '2025-01-01 00:00:00')
      `)
    })

    afterAll(() => {
      databaseDriver.resetClient?.()
      releaseOrm()
      releaseLock()
    })

    it('runs tokenized LIKE matching, filters, __soft_deleted, sorting, and pagination against SQL', async () => {
      const res = await databaseDriver.search('search_books', {
        q: 'data',
        query_by: 'title,author',
        filter: { genre: 'systems', __soft_deleted: false },
        sort: 'title:asc',
      })
      expect(res.estimatedTotalHits).toBe(2)
      expect(res.hits.map(h => h.title)).toEqual([
        'Database Internals',
        'Designing Data-Intensive Applications',
      ])

      // Multi-token search across columns
      const multiToken = await databaseDriver.search('search_books', {
        q: 'martin systems',
        query_by: ['title', 'author', 'genre'],
        filter: { __soft_deleted: false },
      })
      expect(multiToken.hits.map(h => h.title)).toEqual(['Designing Data-Intensive Applications'])

      // Soft-deleted only
      const trashed = await databaseDriver.search('search_books', {
        q: 'systems',
        query_by: 'title,genre',
        filter: { __soft_deleted: true },
      })
      expect(trashed.hits.map(h => h.title)).toEqual(['Archived Systems Manual'])

      // Pagination + string filter
      const paged = await databaseDriver.search('search_books', {
        q: '',
        filter: 'rating >= 4',
        sort: 'rating:desc,title:asc',
        limit: 2,
        offset: 1,
      })
      expect(paged.estimatedTotalHits).toBe(3)
      expect(paged.hits.map(h => h.title)).toEqual([
        'Designing Data-Intensive Applications',
        'Clean Architecture',
      ])

      // Table alias mapping
      configureDatabaseSearch({ tableAliases: { books_index: 'search_books' } })
      const aliased = await databaseDriver.search('books_index', { q: 'Petrov', query_by: 'author' })
      expect(aliased.hits).toHaveLength(1)

      // Health & unsafe identifier rejection
      expect((await databaseDriver.health()).ok).toBe(true)
      await expect(databaseDriver.search('search_books; DROP TABLE users', { q: 'a' })).rejects.toThrow(/unsafe SQL identifier/i)
    })
  })

  describe('null driver', () => {
    it('no-ops writes and returns empty hits on search', async () => {
      const task = await nullDriver.addDocument('anything', { id: 1, title: 'Ignored' })
      expect(task.status).toBe('succeeded')
      const res = await nullDriver.search('anything', { q: 'Ignored' })
      expect(res.hits).toEqual([])
      expect(res.estimatedTotalHits).toBe(0)
      expect((await nullDriver.health()).ok).toBe(true)
    })
  })
})
