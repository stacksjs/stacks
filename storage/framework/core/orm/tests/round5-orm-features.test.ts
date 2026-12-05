import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { acquireDbConfigLock } from '@stacksjs/database'
import { serializeCursor } from '@stacksjs/pagination'
import { configureOrm, getDatabase, releaseOrm } from '@stacksjs/query-builder'
import {
  clearMorphMap,
  defineModel,
  enforceMorphMap,
  isMorphMapEnforced,
  loadRelations,
  MorphMapViolationError,
  normalizeSearchDocumentId,
  parseCursor,
  registerMorphMap,
  resetMorphMap,
  resolveMorphAlias,
} from '../src'

const Article = defineModel({
  name: 'Round5Article',
  table: 'r5_articles',
  primaryKey: 'id',
  autoIncrement: true,
  traits: {
    useTimestamps: true,
    useSoftDeletes: true,
    useUuid: true,
  },
  attributes: {
    title: { type: 'string', fillable: true },
    summary: { type: 'string', fillable: true },
    status: { type: 'string', fillable: true },
    views: { type: 'number', fillable: true },
    slug: { type: 'string', fillable: true },
  },
  morphMany: {
    notes: { model: 'Round5Note', morphName: 'notable' },
  },
} as const)

const UnmappedVideo = defineModel({
  name: 'Round5UnmappedVideo',
  table: 'r5_unmapped_videos',
  primaryKey: 'id',
  autoIncrement: true,
  attributes: {
    title: { type: 'string', fillable: true },
  },
  morphMany: {
    notes: { model: 'Round5Note', morphName: 'notable' },
  },
} as const)

const Note = defineModel({
  name: 'Round5Note',
  table: 'r5_notes',
  primaryKey: 'id',
  autoIncrement: true,
  attributes: {
    body: { type: 'string', fillable: true },
    notable_type: { type: 'string', fillable: true },
    notable_id: { type: 'number', fillable: true },
  },
  morphTo: {
    notable: { typeColumn: 'notable_type', idColumn: 'notable_id' },
  },
} as const)

describe('@stacksjs/orm Round 5+6 features & fixes', () => {
  let unlock: () => void

  beforeAll(async () => {
    unlock = await acquireDbConfigLock()
    configureOrm({ database: ':memory:' })
    const raw = getDatabase()
    raw.run(`CREATE TABLE r5_articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT,
      title TEXT,
      summary TEXT,
      status TEXT,
      views INTEGER DEFAULT 0,
      slug TEXT,
      created_at TEXT,
      updated_at TEXT,
      deleted_at TEXT
    )`)
    raw.run(`CREATE TABLE r5_unmapped_videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT
    )`)
    raw.run(`CREATE TABLE r5_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      body TEXT,
      notable_type TEXT,
      notable_id INTEGER
    )`)

    raw.run(
      `INSERT INTO r5_articles (uuid, title, summary, status, views, slug, created_at, updated_at, deleted_at) VALUES
       ('u-1', 'Alpha Guide', 'Intro to Bun', 'published', 100, 'alpha', '2026-01-01', '2026-01-02', NULL),
       ('u-2', 'Beta Guide', 'Alpha tricks', 'draft', 50, 'beta', '2026-01-01', '2026-01-02', NULL),
       ('u-3', 'Gamma Post', 'Something else', 'published', 200, 'gamma', '2026-01-01', '2026-01-02', NULL),
       ('u-4', 'Delta Alpha', 'Alpha everywhere', 'archived', 10, 'delta', '2026-01-01', '2026-01-02', NULL)`,
    )
    raw.run(`INSERT INTO r5_unmapped_videos (title) VALUES ('Clip 1')`)
    raw.run(
      `INSERT INTO r5_notes (body, notable_type, notable_id) VALUES
       ('Mapped note', 'article', 1),
       ('Unmapped class note', 'Round5UnmappedVideo', 1)`,
    )
  })

  afterEach(() => {
    resetMorphMap()
  })

  afterAll(() => {
    resetMorphMap()
    releaseOrm()
    unlock()
  })

  describe('whereAny / whereAll / whereNone', () => {
    test('static and chained whereAny matches rows where ANY column satisfies predicate', async () => {
      const anyRows = await Article.whereAny(['title', 'summary'], 'like', '%Alpha%').orderBy('id', 'asc').get()
      expect(anyRows.map((r: any) => r.slug)).toEqual(['alpha', 'beta', 'delta'])

      const chained = await Article.where('status', 'published').whereAny(['title', 'summary'], 'like', '%Alpha%').get()
      expect(chained.map((r: any) => r.slug)).toEqual(['alpha'])
    })

    test('whereAll matches rows where ALL columns satisfy predicate', async () => {
      const allRows = await Article.whereAll(['title', 'summary'], 'like', '%Alpha%').get()
      expect(allRows.map((r: any) => r.slug)).toEqual(['delta'])
    })

    test('whereNone matches rows where NONE of the columns satisfy predicate', async () => {
      const noneRows = await Article.whereNone(['title', 'summary'], 'like', '%Alpha%').get()
      expect(noneRows.map((r: any) => r.slug)).toEqual(['gamma'])
    })

    test('validates identifiers and operators against SQL injection', () => {
      expect(() => Article.whereAny(['title; DROP TABLE r5_articles--'], '=', 'x')).toThrow()
      expect(() => Article.whereAny(['title'], 'OR 1=1 --' as any, 'x')).toThrow()
    })
  })

  describe('Model.replicate(except?)', () => {
    test('clones attributes stripping PK, timestamps, deleted_at, uuid, and caller except list, returning an unsaved model ready for save()', async () => {
      const raw = getDatabase()
      raw.run(`UPDATE r5_articles SET deleted_at = '2026-02-01' WHERE id = 4`)
      const original = await (Article as any).withTrashed().where('id', 4).first()
      expect(original).toBeTruthy()
      expect(original.id).toBe(4)
      expect(original.uuid).toBe('u-4')
      expect(original.deleted_at).toBe('2026-02-01')

      const copy = original.replicate(['slug'])
      expect(copy._exists).toBe(false)
      expect(copy.id).toBeUndefined()
      expect(copy.uuid).toBeUndefined()
      expect(copy.created_at).toBeUndefined()
      expect(copy.updated_at).toBeUndefined()
      expect(copy.deleted_at).toBeUndefined()
      expect(copy.slug).toBeUndefined()
      expect(copy.title).toBe('Delta Alpha')
      expect(copy.summary).toBe('Alpha everywhere')
      expect(copy.views).toBe(10)

      copy.slug = 'delta-copy'
      copy.status = 'published'
      await copy.save()

      expect(copy.id).toBeGreaterThan(4)
      expect(copy.uuid).toBeTruthy()
      expect(copy.uuid).not.toBe('u-4')

      // Clean up inserted row & restore deleted_at on row 4 so other tests stay deterministic
      raw.run('DELETE FROM r5_articles WHERE id = ?', [copy.id])
      raw.run('UPDATE r5_articles SET deleted_at = NULL WHERE id = 4')
    })
  })

  describe('eachById and chunkMap', () => {
    test('eachById iterates every matching model in keyset batches and supports early termination', async () => {
      const seen: Array<{ slug: string, idx: number }> = []
      const completed = await Article.eachById(2, (item, idx) => {
        seen.push({ slug: item.slug, idx })
      })
      expect(completed).toBe(true)
      expect(seen).toEqual([
        { slug: 'alpha', idx: 0 },
        { slug: 'beta', idx: 1 },
        { slug: 'gamma', idx: 2 },
        { slug: 'delta', idx: 3 },
      ])

      const early: string[] = []
      const stopped = await Article.eachById(2, (item) => {
        early.push(item.slug)
        if (early.length === 2) return false
      })
      expect(stopped).toBe(false)
      expect(early).toEqual(['alpha', 'beta'])
    })

    test('chunkMap maps items across chunks and respects explicit orderBy', async () => {
      const slugs = await Article.chunkMap(2, (item, idx) => `${idx}:${item.slug}`)
      expect(slugs).toEqual(['0:alpha', '1:beta', '2:gamma', '3:delta'])

      const byViews = await Article.orderBy('views', 'desc').chunkMap(2, (item: any) => item.slug)
      expect(byViews).toEqual(['gamma', 'alpha', 'beta', 'delta'])

      await expect(Article.eachById(0, () => {})).rejects.toThrow(RangeError)
      await expect(Article.chunkMap(-1, x => x)).rejects.toThrow(RangeError)
    })
  })

  describe('strict enforceMorphMap & MorphMapViolationError', () => {
    test('registerMorphMap remains non-enforcing while enforceMorphMap throws MorphMapViolationError for unmapped models', async () => {
      registerMorphMap({ article: 'Round5Article' })
      expect(isMorphMapEnforced()).toBe(false)
      expect(resolveMorphAlias('Round5Article')).toBe('article')
      expect(resolveMorphAlias('Round5UnmappedVideo')).toBe('Round5UnmappedVideo')

      enforceMorphMap({ article: 'Round5Article' })
      expect(isMorphMapEnforced()).toBe(true)
      expect(resolveMorphAlias('Round5Article')).toBe('article')
      expect(() => resolveMorphAlias('Round5UnmappedVideo')).toThrow(MorphMapViolationError)

      // Mapped morphMany read succeeds
      const art = await Article.find(1)
      await loadRelations([art], 'notes')
      expect(art.notes).toHaveLength(1)
      expect(art.notes[0].body).toBe('Mapped note')

      // Unmapped morphMany read throws MorphMapViolationError instead of leaking internal class/table name
      const vid = await UnmappedVideo.find(1)
      await expect(loadRelations([vid], 'notes')).rejects.toThrow(MorphMapViolationError)

      // Mapped morphTo read succeeds
      const mappedNote = await Note.find(1)
      await loadRelations([mappedNote], 'notable')
      expect(mappedNote.notable?.id).toBe(1)

      // Unmapped morphTo read throws MorphMapViolationError
      const unmappedNote = await Note.find(2)
      await expect(loadRelations([unmappedNote], 'notable')).rejects.toThrow(MorphMapViolationError)

      clearMorphMap()
      expect(isMorphMapEnforced()).toBe(false)
    })
  })

  describe('useSearch UUID/string PK preservation & parseCursor opaque envelopes', () => {
    test('normalizeSearchDocumentId preserves UUID and non-numeric string PKs instead of NaN', () => {
      expect(normalizeSearchDocumentId(42)).toBe(42)
      expect(normalizeSearchDocumentId('42')).toBe(42)
      expect(normalizeSearchDocumentId('550e8400-e29b-41d4-a716-446655440000')).toBe('550e8400-e29b-41d4-a716-446655440000')
      expect(normalizeSearchDocumentId('usr_abc123')).toBe('usr_abc123')
      expect(normalizeSearchDocumentId(9007199254740995n)).toBe('9007199254740995')
      expect(Number.isNaN(normalizeSearchDocumentId('550e8400-e29b-41d4-a716-446655440000'))).toBe(false)
    })

    test('parseCursor decodes opaque base64url cursors without misparsing strings starting with "["', () => {
      const encodedStr = serializeCursor('[1,2]')!
      const encodedTuple = serializeCursor([1, 2])!
      const encodedBig = serializeCursor(9007199254740993n)!

      expect(parseCursor(encodedStr)).toBe('[1,2]')
      expect(typeof parseCursor(encodedStr)).toBe('string')
      expect(parseCursor(encodedTuple)).toEqual([1, 2])
      expect(parseCursor(encodedBig)).toBe(9007199254740993n)
      // Legacy raw cursors remain backwards-compatible and bracket-prefixed strings are not misparsed
      expect(parseCursor('legacy_42')).toBe('legacy_42')
      expect(parseCursor('[raw-bracket-string]')).toBe('[raw-bracket-string]')
    })
  })
})
