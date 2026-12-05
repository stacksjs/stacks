import { beforeEach, describe, expect, test } from 'bun:test'
import collectionDriver, { clearCollectionStore } from '../src/drivers/collection'
import { castAsTextExpr, quoteDatabaseSearchIdent } from '../src/drivers/database'
import { reciprocalRankFusion, weightedScoreFusion } from '../src/hybrid'
import { assertSafeField, resolveGeo, resolveSearchParams, sortToList } from '../src/params'
import { SearchSchemaError, settingsFromSchema, validateSearchSchema } from '../src/schema'

describe('search-engine hardening: collection driver filters, precedence, prototype safety, and scoring', () => {
  beforeEach(() => {
    clearCollectionStore()
  })

  test('relational filters never match missing or null fields and handle != on undefined cleanly', async () => {
    await collectionDriver.addDocuments('items', [
      { id: '1', name: 'Cheap', price: 5, status: 'active' },
      { id: '2', name: 'Expensive', price: 50, status: 'archived' },
      { id: '3', name: 'NullPrice', price: null, status: null },
      { id: '4', name: 'MissingPrice' },
      { id: '5', name: 'ZeroPrice', price: 0, status: 'undefined' },
    ])

    const under10 = await collectionDriver.search('items', { q: '', filter: 'price < 10' })
    expect(under10.hits.map(h => h.id).sort()).toEqual(['1', '5'])

    const atMost10 = await collectionDriver.search('items', { q: '', filter: 'price <= 10' })
    expect(atMost10.hits.map(h => h.id).sort()).toEqual(['1', '5'])

    const atLeast0 = await collectionDriver.search('items', { q: '', filter: 'price >= 0' })
    expect(atLeast0.hits.map(h => h.id).sort()).toEqual(['1', '2', '5'])

    const over0 = await collectionDriver.search('items', { q: '', filter: 'price > 0' })
    expect(over0.hits.map(h => h.id).sort()).toEqual(['1', '2'])

    // Missing status must NOT be coerced to string "undefined"
    const notLiteralUndefined = await collectionDriver.search('items', { q: '', filter: 'status != "undefined"' })
    expect(notLiteralUndefined.hits.map(h => h.id).sort()).toEqual(['1', '2', '3', '4'])

    const onlyNull = await collectionDriver.search('items', { q: '', filter: 'price IS NULL' })
    expect(onlyNull.hits.map(h => h.id).sort()).toEqual(['3', '4'])

    const onlyNotNull = await collectionDriver.search('items', { q: '', filter: 'price IS NOT NULL' })
    expect(onlyNotNull.hits.map(h => h.id).sort()).toEqual(['1', '2', '5'])
  })

  test('quoted literals with AND/OR/parens and parenthesized boolean precedence evaluate accurately', async () => {
    await collectionDriver.addDocuments('catalog', [
      { id: '1', title: 'Tom AND Jerry', category: 'books', in_stock: true },
      { id: '2', title: 'Red OR Blue', category: 'games', in_stock: true },
      { id: '3', title: 'Out of stock book', category: 'books', in_stock: false },
      { id: '4', title: 'Out of stock game', category: 'games', in_stock: false },
      { id: '5', title: 'Widget (v2) "pro"', category: 'tools', in_stock: true },
    ])

    // Quoted AND/OR inside values must not split clauses
    const tom = await collectionDriver.search('catalog', { q: '', filter: 'title = "Tom AND Jerry"' })
    expect(tom.hits.map(h => h.id)).toEqual(['1'])

    const red = await collectionDriver.search('catalog', { q: '', filter: 'title = \'Red OR Blue\'' })
    expect(red.hits.map(h => h.id)).toEqual(['2'])

    const escaped = await collectionDriver.search('catalog', { q: '', filter: 'title = "Widget (v2) \\"pro\\""' })
    expect(escaped.hits.map(h => h.id)).toEqual(['5'])

    // Parenthesized OR combined with AND must NOT match out-of-stock books
    const grouped = await collectionDriver.search('catalog', {
      q: '',
      filter: '(category = "books" OR category = "games") AND in_stock = true',
    })
    expect(grouped.hits.map(h => h.id).sort()).toEqual(['1', '2'])

    // Nested parens + && / || aliases
    const nested = await collectionDriver.search('catalog', {
      q: '',
      filter: '((category = "books" || category = "tools") && in_stock = true)',
    })
    expect(nested.hits.map(h => h.id).sort()).toEqual(['1', '5'])

    // Malformed / unclosed filter expressions fail closed rather than bypassing filters
    const malformed = await collectionDriver.search('catalog', { q: '', filter: 'not a valid clause' })
    expect(malformed.hits).toEqual([])

    const unclosed = await collectionDriver.search('catalog', { q: '', filter: '(category = "books"' })
    expect(unclosed.hits).toEqual([])

    const trailingParen = await collectionDriver.search('catalog', { q: '', filter: 'category = "books")' })
    expect(trailingParen.hits).toEqual([])
  })

  test('prototype keys cannot leak through nested lookups or displayedAttributes projection', async () => {
    await collectionDriver.addDocuments('safe', [
      { id: '1', title: 'Plain', meta: { tag: 'ok' } },
    ])
    await collectionDriver.updateDisplayedAttributes('safe', ['title', 'toString', 'constructor'])

    const protoFilter = await collectionDriver.search('safe', { q: '', filter: 'toString IS NOT NULL' })
    expect(protoFilter.hits).toEqual([])

    const nestedProtoFilter = await collectionDriver.search('safe', { q: '', filter: 'meta.constructor IS NOT NULL' })
    expect(nestedProtoFilter.hits).toEqual([])

    const projected = await collectionDriver.search('safe', { q: 'plain' })
    expect(projected.hits).toHaveLength(1)
    expect(Object.prototype.hasOwnProperty.call(projected.hits[0], 'toString')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(projected.hits[0], 'constructor')).toBe(false)
    expect(projected.hits[0]!.title).toBe('Plain')
    expect(projected.hits[0]!.id).toBe('1')
  })

  test('Unicode, CJK, XSS payloads, duplicate query tokens, and pagination boundaries behave deterministically', async () => {
    await collectionDriver.addDocuments('docs', [
      { id: '1', title: '東京 検索エンジン', body: '日本語のドキュメント' },
      { id: '2', title: 'café résumé naïve', body: 'diacritics' },
      { id: '3', title: '<script>alert(1)</script>', body: 'xss probe' },
      { id: '4', title: 'rust', body: 'exact match' },
      { id: '5', title: 'rustacean', body: 'prefix match' },
      { id: '6', title: 'superrusty', body: 'substring match' },
    ])

    const cjk = await collectionDriver.search('docs', { q: '東京 検索' })
    expect(cjk.hits.map(h => h.id)).toEqual(['1'])

    const xss = await collectionDriver.search('docs', { q: '<script>' })
    expect(xss.hits.map(h => h.id)).toEqual(['3'])
    expect(xss.hits[0]!.title).toBe('<script>alert(1)</script>')

    // Exact > prefix > substring ranking, even with duplicate query tokens
    const ranked = await collectionDriver.search('docs', { q: 'rust rust' })
    expect(ranked.hits.map(h => h.id)).toEqual(['4', '5', '6'])

    // Pagination edges: limit=0 and offset past end
    const zeroLimit = await collectionDriver.search('docs', { q: '', limit: 0 })
    expect(zeroLimit.hits).toEqual([])
    expect(zeroLimit.estimatedTotalHits).toBe(6)

    const pastEnd = await collectionDriver.search('docs', { q: '', offset: 99, limit: 10 })
    expect(pastEnd.hits).toEqual([])
    expect(pastEnd.estimatedTotalHits).toBe(6)
  })

  test('importDocuments enforces create/update modes, failureSampleSize cap, and ReadableStream JSONL', async () => {
    await collectionDriver.addDocument('imp', { id: '1', name: 'Original', extra: 'keep' })

    const jsonl = [
      JSON.stringify({ id: '1', name: 'Duplicate' }),
      JSON.stringify({ name: 'NoId1' }),
      JSON.stringify({ name: 'NoId2' }),
      JSON.stringify({ id: '2', name: 'Created' }),
    ].join('\n')

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(jsonl))
        controller.close()
      },
    })

    let lastProgress: { imported: number, failed: number } | undefined
    const created = await collectionDriver.importDocuments('imp', stream, {
      action: 'create',
      failureSampleSize: 2,
      onProgress: p => { lastProgress = p },
    })

    expect(created.imported).toBe(1)
    expect(created.failed).toBe(3)
    expect(created.failureSample).toHaveLength(2)
    expect(lastProgress).toEqual({ imported: 1, failed: 3 })

    // Action update merges with existing document
    async function* updates() {
      yield { id: '1', name: 'Updated' }
    }
    const updated = await collectionDriver.importDocuments('imp', updates(), { action: 'update' })
    expect(updated.imported).toBe(1)
    const doc1 = await collectionDriver.getDocument('imp', '1')
    expect(doc1.name).toBe('Updated')
    expect(doc1.extra).toBe('keep')
  })
})

describe('search-engine hardening: hybrid fusion validation and score normalization', () => {
  test('reciprocalRankFusion rejects negative, NaN, and Infinity weights with RangeError', () => {
    const list = [{ id: 'a' }]
    expect(() => reciprocalRankFusion([list], { weights: [-0.5] })).toThrow(RangeError)
    expect(() => reciprocalRankFusion([list], { weights: [Number.NaN] })).toThrow(RangeError)
    expect(() => reciprocalRankFusion([list], { weights: [Number.POSITIVE_INFINITY] })).toThrow(RangeError)
    expect(() => reciprocalRankFusion([list, list], { weights: [1, Number.NEGATIVE_INFINITY] })).toThrow(RangeError)

    // Zero weight is valid and yields score 0
    const zeroed = reciprocalRankFusion([list], { weights: [0] })
    expect(zeroed[0]!.score).toBe(0)
  })

  test('weightedScoreFusion handles all-zero weights, non-positive uniform scores, and NaN raw scores without NaN output', () => {
    const kw = [{ id: 'a', score: 0 }, { id: 'b', score: 0 }]
    const vec = [{ id: 'a', score: -5 }, { id: 'c', score: Number.NaN }]

    // All-zero weights must produce finite 0 instead of 0 / 0 = NaN
    const zeroWeight = weightedScoreFusion(kw, vec, { keywordWeight: 0, vectorWeight: 0 })
    for (const r of zeroWeight) {
      expect(Number.isFinite(r.score)).toBe(true)
      expect(r.score).toBe(0)
    }

    // Uniform <= 0 scores normalize to 0; NaN score in vec falls back to 1/rank (0.5 vs -5)
    const res = weightedScoreFusion(kw, vec, { keywordWeight: 0.5, vectorWeight: 0.5 })
    for (const r of res) {
      expect(Number.isFinite(r.score)).toBe(true)
    }
    const entryC = res.find(r => r.id === 'c')
    expect(entryC?.score).toBeCloseTo(0.5, 10)
  })
})

describe('search-engine hardening: schema validation, params, geo, and SQL identifier safety', () => {
  test('validateSearchSchema and settingsFromSchema catch malformed schemas and track ignored attributes', () => {
    expect(() => validateSearchSchema('idx', { fields: [] })).toThrow(SearchSchemaError)
    expect(() => validateSearchSchema('idx', { fields: [{ name: ' ', type: 'string' }] })).toThrow(SearchSchemaError)
    expect(() => validateSearchSchema('idx', {
      fields: [{ name: 'a', type: 'string' }, { name: 'a', type: 'int32' }],
    })).toThrow(SearchSchemaError)
    expect(() => validateSearchSchema('idx', {
      fields: [{ name: 'id', type: 'int64' }],
    })).toThrow(SearchSchemaError)
    expect(() => validateSearchSchema('idx', {
      fields: [{ name: 'title', type: 'string' }],
      defaultSortingField: 'title',
    })).toThrow(SearchSchemaError)
    expect(() => validateSearchSchema('idx', {
      fields: [{ name: 'rank', type: 'int32', optional: true }],
      defaultSortingField: 'rank',
    })).toThrow(SearchSchemaError)
    expect(() => validateSearchSchema('idx', {
      fields: [{ name: 'title', type: 'string' }],
      tokenSeparators: ['ab'],
    })).toThrow(SearchSchemaError)

    const { settings, ignored } = settingsFromSchema({
      fields: [
        { name: 'id', type: 'string' },
        { name: 'title', type: 'string', infix: true, locale: 'en' },
        { name: 'secret', type: 'string', index: false, store: false },
        { name: 'location', type: 'geopoint' },
        { name: 'price', type: 'float', sort: true, facet: true },
      ],
      defaultSortingField: 'price',
    }, '_geo')

    expect(settings.searchableAttributes).toEqual(['title'])
    expect(settings.filterableAttributes).toEqual(['_geo', 'price'])
    expect(settings.sortableAttributes).toEqual(['_geo', 'price'])
    expect(ignored).toEqual(['title.infix', 'title.locale', 'secret.store', 'defaultSortingField'])
  })

  test('resolveSearchParams, resolveGeo, assertSafeField, and database quoting reject unsafe inputs', () => {
    expect(() => resolveSearchParams({ limit: -1 })).toThrow(TypeError)
    expect(() => resolveSearchParams({ limit: 1.5 })).toThrow(TypeError)
    expect(() => resolveSearchParams({ offset: Number.NaN })).toThrow(TypeError)
    expect(() => resolveSearchParams({ page: 0 })).toThrow(TypeError)

    expect(() => resolveGeo({ field: 'loc; DROP TABLE x', near: { lat: 0, lng: 0 }, radiusKm: 1 })).toThrow()
    expect(() => resolveGeo({ field: 'loc', near: { lat: 91, lng: 0 }, radiusKm: 1 })).toThrow(TypeError)
    expect(() => resolveGeo({ field: 'loc', near: { lat: 0, lng: -181 }, radiusKm: 1 })).toThrow(TypeError)
    expect(() => resolveGeo({ field: 'loc', box: [10, 0, 5, 10] })).toThrow(TypeError)
    expect(() => resolveGeo({ field: 'loc', radiusKm: 5 })).toThrow(TypeError)
    expect(() => resolveGeo({ field: 'loc', near: { lat: 0, lng: 0 }, sort: false })).toThrow(TypeError)
    expect(() => resolveGeo({ field: 'loc', near: { lat: 0, lng: 0 }, sort: false, radiusKm: 5, precisionKm: 1 })).toThrow(TypeError)

    expect(() => assertSafeField('test', 'a; b')).toThrow()
    expect(() => assertSafeField('test', '1field')).toThrow()
    expect(() => assertSafeField('test', 'a..b')).toThrow()
    expect(sortToList('test', { price: 'DESC', name: 'asc' })).toEqual(['price:desc', 'name:asc'])

    expect(quoteDatabaseSearchIdent('order', 'sqlite')).toBe('"order"')
    expect(quoteDatabaseSearchIdent('order', 'mysql')).toBe('`order`')
    expect(castAsTextExpr('title', 'postgres')).toBe('CAST("title" AS TEXT)')
    expect(castAsTextExpr('title', 'mysql')).toBe('CAST(`title` AS CHAR)')
    expect(() => quoteDatabaseSearchIdent('users; --', 'sqlite')).toThrow(/unsafe SQL identifier/i)
  })
})
