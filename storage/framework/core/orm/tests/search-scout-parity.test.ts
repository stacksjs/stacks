import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { configureOrm, getDatabase, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock } from '@stacksjs/database'
import { clearCollectionStore, resetSearchEngineDriver, setSearchEngineDriver } from '@stacksjs/search-engine'
import { defineModel, modelWorkSettled, withoutSyncingToSearch } from '../src'

describe('ORM Scout search parity', () => {
  let db: Database
  let releaseDbConfigLock: () => void

  const Article = defineModel({
    name: 'ScoutArticle',
    table: 'scout_articles',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      title: { type: 'string', fillable: true },
      status: { type: 'string', fillable: true, default: 'draft' },
    },
    traits: {
      useSearch: {
        index: 'scout_articles',
        searchable: ['title'],
        displayable: ['id', 'title', 'status'],
        filterable: ['status'],
        sortable: ['id'],
        shouldBeSearchable: (model: any) => model.status === 'published',
      },
    },
  } as const) as any

  const ShapedDoc = defineModel({
    name: 'ScoutShapedDoc',
    table: 'scout_shaped_docs',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      title: { type: 'string', fillable: true },
      visible: { type: 'number', fillable: true, default: 1 },
    },
    traits: {
      useSearch: {
        index: 'scout_shaped_docs',
        searchable: ['title'],
        shape: (model: any) => {
          const attrs = model?._attributes ?? model
          if (!attrs?.visible) return null
          return { id: String(attrs.id), title: attrs.title }
        },
      },
    },
  } as const) as any

  const SoftNote = defineModel({
    name: 'ScoutSoftNote',
    table: 'scout_soft_notes',
    primaryKey: 'id',
    autoIncrement: true,
    attributes: {
      title: { type: 'string', fillable: true },
      body: { type: 'string', fillable: true },
    },
    traits: {
      useSoftDeletes: true,
      useSearch: {
        index: 'scout_soft_notes',
        searchable: ['title', 'body'],
        displayable: ['id', 'title', 'body'],
        filterable: ['__soft_deleted'],
        softDelete: true,
      },
    },
  } as const) as any

  beforeAll(async () => {
    releaseDbConfigLock = await acquireDbConfigLock()
    await setSearchEngineDriver('collection')
    configureOrm({ database: ':memory:' })
    db = getDatabase()
    db.run(`CREATE TABLE scout_articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      status TEXT
    )`)
    db.run(`CREATE TABLE scout_shaped_docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      visible INTEGER DEFAULT 1
    )`)
    db.run(`CREATE TABLE scout_soft_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      body TEXT,
      deleted_at TEXT
    )`)
  })

  beforeEach(() => {
    clearCollectionStore()
    db.run('DELETE FROM scout_articles')
    db.run('DELETE FROM scout_shaped_docs')
    db.run('DELETE FROM scout_soft_notes')
  })

  afterAll(() => {
    clearCollectionStore()
    resetSearchEngineDriver()
    releaseOrm()
    releaseDbConfigLock()
  })

  it('honors shouldBeSearchable on create, update (including unpublishing removal), and makeAllSearchable', async () => {
    // Draft is NOT indexed
    const draft = await Article.create({ title: 'Secret Draft', status: 'draft' })
    await modelWorkSettled()
    expect(await Article.search('Secret').get()).toEqual([])

    // Publishing indexes it
    await Article.update(draft.id, { status: 'published' })
    await modelWorkSettled()
    const publishedHits = await Article.search('Secret').get() as any[]
    expect(publishedHits).toHaveLength(1)
    expect(publishedHits[0].title).toBe('Secret Draft')

    // Unpublishing removes it from the index instead of leaving a stale doc
    await Article.update(draft.id, { status: 'draft' })
    await modelWorkSettled()
    expect(await Article.search('Secret').get()).toEqual([])

    // makeAllSearchable also filters through shouldBeSearchable
    await Article.create({ title: 'Public Guide', status: 'published' })
    await modelWorkSettled()
    await Article.removeAllFromSearch()
    expect(await Article.search('Public').get()).toEqual([])

    const indexedCount = await Article.makeAllSearchable()
    expect(indexedCount).toBe(1)
    const afterReindex = await Article.search('Public').get() as any[]
    expect(afterReindex).toHaveLength(1)
  })

  it('deletes document from search index when shape() returns null on update', async () => {
    const doc = await ShapedDoc.create({ title: 'Visible Item', visible: 1 })
    await modelWorkSettled()
    expect((await ShapedDoc.search('Visible').get())).toHaveLength(1)

    // Flipping visible -> 0 causes shape() to return null, which must DELETE from index
    doc.visible = 0
    await doc.save()
    await modelWorkSettled()
    expect(await ShapedDoc.search('Visible').get()).toEqual([])
  })

  it('supports soft-delete search indexing with __soft_deleted, withTrashed, onlyTrashed, and afterRestore re-indexing', async () => {
    const n1 = await SoftNote.create({ title: 'Active Note', body: 'searchtoken' })
    const n2 = await SoftNote.create({ title: 'Deleted Note', body: 'searchtoken' })
    await modelWorkSettled()

    // Both indexed with __soft_deleted: false
    expect((await SoftNote.search('searchtoken').get())).toHaveLength(2)

    // Soft-delete n2 -> kept in index with __soft_deleted: true
    await SoftNote.softDelete(n2.id)
    await modelWorkSettled()

    const defaultHits = await SoftNote.search('searchtoken').get() as any[]
    expect(defaultHits.map(h => h.title)).toEqual(['Active Note'])

    const withTrashedHits = await SoftNote.search('searchtoken').withTrashed().get() as any[]
    expect(withTrashedHits.map(h => h.title).sort()).toEqual(['Active Note', 'Deleted Note'])

    const onlyTrashedHits = await SoftNote.search('searchtoken').onlyTrashed().get() as any[]
    expect(onlyTrashedHits.map(h => h.title)).toEqual(['Deleted Note'])
    expect(onlyTrashedHits[0].__soft_deleted).toBe(true)

    // Restore n2 -> afterRestore re-indexes with __soft_deleted: false
    await SoftNote.restore(n2.id)
    await modelWorkSettled()
    expect((await SoftNote.search('searchtoken').get())).toHaveLength(2)
    expect(await SoftNote.search('searchtoken').onlyTrashed().get()).toEqual([])

    // Force-delete n1 -> permanently removed from search index
    await SoftNote.forceDelete(n1.id)
    await modelWorkSettled()
    const remaining = await SoftNote.search('searchtoken').withTrashed().get() as any[]
    expect(remaining.map(h => h.title)).toEqual(['Deleted Note'])
  })

  it('suppresses search indexing inside withoutSyncingToSearch() and Model.withoutSyncingToSearch()', async () => {
    await withoutSyncingToSearch(async () => {
      await Article.create({ title: 'Unsynced One', status: 'published' })
    })
    await Article.withoutSyncingToSearch(async () => {
      await Article.create({ title: 'Unsynced Two', status: 'published' })
    })
    await modelWorkSettled()

    expect(await Article.search('Unsynced').get()).toEqual([])

    // Normal create outside scope still syncs
    await Article.create({ title: 'Synced Now', status: 'published' })
    await modelWorkSettled()
    expect((await Article.search('Synced').get())).toHaveLength(1)

    // removeAllFromSearch empties the index
    await Article.removeAllFromSearch()
    expect(await Article.search('Synced').get()).toEqual([])
  })
})
