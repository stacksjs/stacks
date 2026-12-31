import type {
  CreateIndexOptions,
  EnqueuedTask,
  Index,
  IndexOptions,
  IndexesResults,
  ScopedSearchKeyOptions,
  SearchAlias,
  SearchCuration,
  SearchEngineDriver,
  SearchEngineHealth,
  SearchEngineMetrics,
  SearchEngineMultiSearchOptions,
  SearchEngineMultiSearchQuery,
  SearchEngineMultiSearchResponse,
  SearchEngineSearchParams,
  SearchEngineSearchResponse,
  SearchFilter,
  SearchImportOptions,
  SearchImportResult,
  SearchImportSource,
  SearchKey,
  SearchKeyInfo,
  SearchKeyOptions,
  SearchPreset,
} from '@stacksjs/types'
import type {
  Dictionary,
  Faceting,
  PaginationSettings,
  Settings,
  Synonyms,
  TypoTolerance,
} from 'meilisearch'
import { createHash, createHmac } from 'node:crypto'
import { searchEngine } from '@stacksjs/config'
import { unsupportedFeature } from '../errors'
import { guardedHealth } from '../health'
import { assertSafeField, DEFAULT_SEARCH_LIMIT, isObjectFilter, resolveSearchParams, sortToList } from '../params'
import { documentsFrom } from '../import-source'
import { validateSearchSchema } from '../schema'

export interface ZigSearchConfig {
  mode?: 'server' | 'embedded'
  /** Full base URL (e.g. `https://pool.searchhq.org`). Takes precedence over `protocol`/`host`/`port`. */
  url?: string
  host?: string
  port?: number
  protocol?: 'http' | 'https'
  apiKey?: string
  namespace?: string
  dataDir?: string
  /** Optional override path to the `zig-search` JS/FFI binding module (for local dev/tests). */
  bindingPath?: string
}

interface EmbeddedCollectionLike {
  put: (doc: Record<string, unknown> | Array<Record<string, unknown>>) => void
  delete: (id: string | number) => void
  commit: () => void
  optimize: () => void
  get: <T = Record<string, unknown>>(id: string | number) => T | null
  search: <T = Record<string, unknown>>(query?: Record<string, unknown>) => {
    found: number
    found_exact: boolean
    hits: Array<{ document: T, score?: Record<string, number>, vector_distance?: number, hybrid_score?: number }>
    facets?: Array<{ column: string, distinct: number, values: Array<{ value: string | number, count: number }> }>
  }
  stats: () => { documents: number, segments: number, fresh: number, removed: number }
  snapshot: (destPath: string) => void
  close: () => void
}

interface EmbeddedEngineLike {
  dataDir: string
  collection: (name: string, schema?: Record<string, unknown>) => EmbeddedCollectionLike
  hasCollection: (name: string) => boolean
  listCollections: () => string[]
  dropCollection: (name: string) => void
  upsertAlias: (alias: string, target: string) => { alias: string, index: string }
  getAlias: (alias: string) => { alias: string, index: string } | null
  listAliases: () => Array<{ alias: string, index: string }>
  deleteAlias: (alias: string) => void
  close: () => void
}

let _embedded: EmbeddedEngineLike | null = null
const _embeddedSettings = new Map<string, Record<string, unknown>>()

function cfg(): ZigSearchConfig {
  return (searchEngine as unknown as { zigSearch?: ZigSearchConfig }).zigSearch ?? {}
}

function isEmbedded(): boolean {
  return cfg().mode === 'embedded'
}

function baseUrl(): string {
  const c = cfg()
  if (c.url && c.url.trim())
    return c.url.trim().replace(/\/+$/, '')

  const protocol = c.protocol || 'http'
  const host = c.host || '127.0.0.1'
  const defaultPort = protocol === 'https' ? 443 : 80
  const port = c.port ?? (protocol === 'https' ? 443 : 8108)
  return port === defaultPort ? `${protocol}://${host}` : `${protocol}://${host}:${port}`
}

function headers(extra?: Record<string, string>): Record<string, string> {
  const c = cfg()
  const out: Record<string, string> = { 'Content-Type': 'application/json' }
  if (c.apiKey) out.Authorization = `Bearer ${c.apiKey}`
  if (c.namespace) out['X-Namespace'] = c.namespace
  if (extra) Object.assign(out, extra)
  return out
}

async function request<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  init?: { signal?: AbortSignal, rawBody?: string, contentType?: string },
): Promise<T> {
  const res = await fetch(`${baseUrl()}${path}`, {
    method,
    headers: headers(init?.contentType ? { 'Content-Type': init.contentType } : undefined),
    body: init?.rawBody !== undefined ? init.rawBody : (body === undefined ? undefined : JSON.stringify(body)),
    signal: init?.signal,
  })
  const text = await res.text()
  let parsed: unknown = text

  if (text.length > 0) {
    try { parsed = JSON.parse(text) }
    catch { /* keep raw text */ }
  }

  if (!res.ok) {
    const record = typeof parsed === 'object' && parsed !== null
      ? parsed as { error?: { message?: string }, message?: string }
      : undefined
    const msg = record
      ? (record.error?.message ?? record.message ?? `HTTP ${res.status}`)
      : (text || `HTTP ${res.status}`)
    const err = new Error(`[search/zig-search] ${method} ${path} failed (${res.status}): ${msg}`) as Error & { status?: number }
    err.status = res.status
    throw err
  }

  return parsed as T
}

async function embeddedEngine(): Promise<EmbeddedEngineLike> {
  if (_embedded) return _embedded

  const c = cfg()
  const modPath = c.bindingPath || 'zig-search'
  const mod = await import(modPath) as { EmbeddedEngine: new (dataDir: string, sync?: boolean) => EmbeddedEngineLike }
  const dataDir = c.dataDir || '.zig-search-data'
  _embedded = new mod.EmbeddedEngine(dataDir, false)
  return _embedded
}

function resetClient(): void {
  if (_embedded) {
    _embedded.close()
    _embedded = null
  }

  _embeddedSettings.clear()
}

function quoteVal(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)

  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function toZigFilter(filter: SearchFilter | undefined): string | undefined {
  if (filter == null || filter === '') return undefined
  if (typeof filter === 'string') return filter

  if (Array.isArray(filter)) {
    const parts = filter.map((item) => {
      if (Array.isArray(item)) return `(${item.join(' OR ')})`

      return `(${item})`
    }).filter(Boolean)
    return parts.length > 0 ? parts.join(' AND ') : undefined
  }

  if (!isObjectFilter(filter)) {
    throw new TypeError(`[search/zig-search] Unsupported filter: ${JSON.stringify(filter)}`)
  }

  const clauses: string[] = []

  for (const [field, value] of Object.entries(filter)) {
    assertSafeField('zig-search', field)
    if (value === undefined) continue

    if (value === null) clauses.push(`NOT ${field} EXISTS`)
    else if (Array.isArray(value)) clauses.push(`${field} IN [${value.map(quoteVal).join(', ')}]`)
    else clauses.push(`${field} = ${quoteVal(value)}`)
  }

  return clauses.length > 0 ? clauses.join(' AND ') : undefined
}

function schemaToNative(name: string, options?: CreateIndexOptions): Record<string, unknown> {
  const fields: string[] = []
  const columns: Array<{ name: string, type: 'int' | 'float' | 'keyword' | 'geo' }> = []
  const vectors: Array<{ name: string, dims: number, metric?: string, quantization?: string }> = []

  if (options?.schema) {
    validateSearchSchema(name, options.schema)

    for (const f of options.schema.fields) {
      if (f.type === 'string' || f.type === 'string[]' || f.type === 'string*' || f.type === 'auto') {
        if (f.index !== false) fields.push(f.name)
        if (f.facet || f.sort) columns.push({ name: f.name, type: 'keyword' })
      }
      else if (f.type === 'int32' || f.type === 'int64' || f.type === 'bool') {
        columns.push({ name: f.name, type: 'int' })
      }
      else if (f.type === 'float') {
        columns.push({ name: f.name, type: 'float' })
      }
      else if (f.type === 'geopoint') {
        columns.push({ name: f.name, type: 'geo' })
      }
      else if (f.type === 'float[]') {
        const numDim = (f as { num_dim?: unknown }).num_dim
        if (typeof numDim === 'number')
          vectors.push({ name: f.name, dims: numDim })
      }
    }
  }
  else if (options?.sampleDocument) {
    for (const [k, v] of Object.entries(options.sampleDocument)) {
      if (k === (options.primaryKey ?? 'id')) continue

      if (typeof v === 'string') {
        fields.push(k)
        columns.push({ name: k, type: 'keyword' })
      }
      else if (typeof v === 'number') {
        columns.push({ name: k, type: Number.isInteger(v) ? 'int' : 'float' })
      }
      else if (typeof v === 'boolean') {
        columns.push({ name: k, type: 'int' })
      }
    }
  }

  if (fields.length === 0) {
    const searchable = options?.settings?.searchableAttributes?.filter(a => a !== '*')
    if (searchable && searchable.length > 0) fields.push(...searchable)
    else fields.push(options?.primaryKey ?? 'id')
  }

  const stem = options?.schema?.stem
  return {
    id: options?.primaryKey ?? 'id',
    fields,
    columns,
    ...(stem && stem !== 'none' ? { text: { stem } } : {}),
    ...(vectors.length > 0 ? { vectors } : {}),
  }
}

function buildSearchPayload(params: SearchEngineSearchParams): Record<string, unknown> {
  const { query, limit, offset, filter, sort, geo } = resolveSearchParams(params, searchEngine.perPage ?? DEFAULT_SEARCH_LIMIT)
  const payload: Record<string, unknown> = {
    q: query,
    limit,
    offset,
    count: true,
  }

  const filters: string[] = []
  const baseFilter = toZigFilter(filter)
  if (baseFilter) filters.push(`(${baseFilter})`)

  if (geo?.near && geo.radiusKm) {
    filters.push(`geo_radius(${geo.field}, ${geo.near.lat}, ${geo.near.lng}, ${Math.round(geo.radiusKm * 1000)})`)
  }

  if (geo?.box) {
    const [south, west, north, east] = geo.box
    filters.push(`geo_box(${geo.field}, ${south}, ${west}, ${north}, ${east})`)
  }

  if (filters.length > 0) payload.filter = filters.join(' AND ')

  const sortRules = sortToList('zig-search', sort).map((rule) => {
    const [col, dir] = rule.split(':')
    return dir === 'desc' ? `-${col}` : col!
  })

  if (geo?.sort && geo.near) {
    const prefix = geo.sort === 'desc' ? '-' : ''
    sortRules.push(`${prefix}${geo.field}@${geo.near.lat}:${geo.near.lng}`)
  }

  if (sortRules.length > 0) {
    payload.sort = isEmbedded() ? sortRules : sortRules.join(',')
  }

  const rawParams = params as Record<string, unknown>

  if (Array.isArray(rawParams.facets) && rawParams.facets.length > 0) {
    payload.facets = isEmbedded() ? rawParams.facets : (rawParams.facets as string[]).join(',')
  }

  if (typeof rawParams.distinct === 'string' && rawParams.distinct.length > 0) {
    payload.group_by = rawParams.distinct
    payload.group_limit = 1
  }

  if (rawParams.vector) payload.vector = rawParams.vector
  if (rawParams.hybrid) payload.hybrid = rawParams.hybrid
  const typos = rawParams.typos ?? rawParams.num_typos
  if (typeof typos === 'number' && Number.isFinite(typos))
    payload.typos = typos
  const timeoutMs = rawParams.timeout_ms ?? rawParams.timeoutMs
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)
    payload.timeout_ms = Math.round(timeoutMs)
  return payload
}

interface ZigRawSearchResponse<T> {
  found: number
  hits: Array<{ document: T, score?: Record<string, number>, vector_distance?: number, hybrid_score?: number }>
  facets?: Array<{ column: string, values: Array<{ value: string | number, count: number }> }>
}

function normalizeSearchResponse<T extends object>(
  raw: ZigRawSearchResponse<T>,
  query: string,
  limit: number,
  offset: number,
  processingTimeMs: number,
): SearchEngineSearchResponse<T> {
  const hits = raw.hits.map((h) => {
    const meta: Record<string, unknown> = {}
    if (h.score) meta.score = h.score
    if (h.vector_distance !== undefined) meta.vectorDistance = h.vector_distance
    if (h.hybrid_score !== undefined) meta.hybridScore = h.hybrid_score
    return Object.keys(meta).length > 0 ? { ...h.document, _meta: meta } : h.document
  })
  const response: SearchEngineSearchResponse<T> = {
    hits,
    query,
    processingTimeMs,
    limit,
    offset,
    estimatedTotalHits: raw.found,
  }

  if (raw.facets && raw.facets.length > 0) {
    const dist: Record<string, Record<string, number>> = {}

    for (const f of raw.facets) {
      dist[f.column] = Object.fromEntries(f.values.map(v => [String(v.value), v.count]))
    }

    response.facetDistribution = dist
  }

  return response
}

async function search<T extends object = Record<string, unknown>>(index: string, params: SearchEngineSearchParams = {}): Promise<SearchEngineSearchResponse<T>> {
  const started = performance.now()
  const payload = buildSearchPayload(params)
  const query = String(payload.q ?? '')
  const limit = Number(payload.limit ?? 20)
  const offset = Number(payload.offset ?? 0)
  const signal = (params as { signal?: AbortSignal }).signal

  if (isEmbedded()) {
    const engine = await embeddedEngine()
    const res = engine.collection(index).search(payload) as ZigRawSearchResponse<T>
    return normalizeSearchResponse(res, query, limit, offset, Math.round(performance.now() - started))
  }

  const res = await request<ZigRawSearchResponse<T>>('POST', `/v1/collections/${encodeURIComponent(index)}/search`, payload, { signal })
  return normalizeSearchResponse<T>(res, query, limit, offset, Math.round(performance.now() - started))
}

async function multiSearch(
  searches: SearchEngineMultiSearchQuery[],
  common: SearchEngineSearchParams = {},
  options: SearchEngineMultiSearchOptions = {},
): Promise<SearchEngineMultiSearchResponse> {
  if (!Array.isArray(searches) || searches.length === 0) {
    throw new TypeError('[search/zig-search] multiSearch needs at least one search')
  }

  const settled = await Promise.all(searches.map(async ({ index, ...params }) => {
    try {
      const result = await search(index, { ...common, ...params, ...(options.signal ? { signal: options.signal } : {}) })
      return { ...result, index }
    }
    catch (error) {
      const status = (error as { status?: number })?.status
      const message = (error as Error)?.message ?? String(error)
      return { index, error: { message, ...(status ? { status } : {}) } }
    }
  }))

  if (options.union) {
    const { limit, offset } = resolveSearchParams(common, searchEngine.perPage ?? DEFAULT_SEARCH_LIMIT)
    const allHits = settled.flatMap(r => ('hits' in r && Array.isArray(r.hits) ? r.hits : []))
    const total = settled.reduce((acc, r) => acc + ('estimatedTotalHits' in r ? (r.estimatedTotalHits ?? 0) : 0), 0)
    return {
      results: [],
      union: {
        hits: allHits.slice(offset, offset + limit),
        query: String(common.q ?? common.query ?? ''),
        processingTimeMs: 0,
        limit,
        offset,
        estimatedTotalHits: total,
      },
    }
  }

  return { results: settled }
}

async function health(options: { timeoutMs?: number } = {}): Promise<SearchEngineHealth> {
  if (isEmbedded()) {
    await embeddedEngine()
    return { ok: true }
  }

  return guardedHealth(options.timeoutMs, async (signal) => {
    const res = await request<{ ok?: boolean }>('GET', '/health', undefined, { signal })
    return res.ok ? { ok: true } : { ok: false, detail: 'unhealthy' }
  })
}

async function metrics(): Promise<SearchEngineMetrics> {
  if (isEmbedded()) {
    const engine = await embeddedEngine()
    const indexes = engine.listCollections().map(name => ({
      name,
      documents: engine.collection(name).stats().documents,
    }))
    return {
      documents: indexes.reduce((s, i) => s + i.documents, 0),
      indexes,
      raw: { mode: 'embedded', dataDir: engine.dataDir },
    }
  }

  const [m, cols] = await Promise.all([
    request<Record<string, unknown>>('GET', '/metrics'),
    request<{ collections: Array<{ name: string, documents: number }> }>('GET', '/v1/collections'),
  ])
  const indexes = (cols.collections ?? []).map(c => ({ name: c.name, documents: Number(c.documents ?? 0) }))
  return {
    documents: indexes.reduce((s, i) => s + i.documents, 0),
    indexes,
    raw: m,
  }
}

function succeededTask(indexUid: string, extra?: { deleted?: number }): EnqueuedTask {
  return { taskUid: 0, indexUid, status: 'succeeded', ...extra } as unknown as EnqueuedTask
}

async function createIndex(name: string, options?: CreateIndexOptions): Promise<EnqueuedTask> {
  const native = schemaToNative(name, options)

  if (isEmbedded()) {
    const engine = await embeddedEngine()
    engine.collection(name, native)
    if (options?.settings) _embeddedSettings.set(name, { ...options.settings })
    return succeededTask(name)
  }

  try {
    await request('PUT', `/v1/collections/${encodeURIComponent(name)}`, native)
  }
  catch (err) {
    if ((err as { status?: number })?.status !== 409) throw err
  }

  return succeededTask(name)
}

async function getIndex(name: string): Promise<Index> {
  if (isEmbedded()) {
    const engine = await embeddedEngine()
    if (!engine.hasCollection(name)) throw new Error(`[search/zig-search] Collection \`${name}\` not found (404)`)

    const st = engine.collection(name).stats()
    return { uid: name, name, documents: st.documents } as unknown as Index
  }

  return request<Index>('GET', `/v1/collections/${encodeURIComponent(name)}`)
}

async function deleteIndex(name: string): Promise<EnqueuedTask> {
  if (isEmbedded()) {
    const engine = await embeddedEngine()
    engine.dropCollection(name)
    _embeddedSettings.delete(name)
    return succeededTask(name)
  }

  try {
    await request('DELETE', `/v1/collections/${encodeURIComponent(name)}`)
  }
  catch (err) {
    if ((err as { status?: number })?.status !== 404) throw err
  }

  return succeededTask(name)
}

async function updateIndex(indexName: string, _params: IndexOptions): Promise<EnqueuedTask> {
  return succeededTask(indexName)
}

async function listAllIndexes(): Promise<IndexesResults<Index[]>> {
  if (isEmbedded()) {
    const engine = await embeddedEngine()
    const results = engine.listCollections().map(name => ({ uid: name, name, documents: engine.collection(name).stats().documents })) as unknown as Index[]
    return { results, total: results.length, offset: 0, limit: results.length }
  }

  const res = await request<{ collections: Index[] }>('GET', '/v1/collections')
  const results = res.collections ?? []
  return { results, total: results.length, offset: 0, limit: results.length }
}

async function addDocuments(indexName: string, docs: Record<string, unknown>[]): Promise<EnqueuedTask> {
  if (!Array.isArray(docs)) throw new TypeError('[search/zig-search] addDocuments requires an array')
  if (docs.length === 0) return succeededTask(indexName)

  if (isEmbedded()) {
    const engine = await embeddedEngine()

    if (!engine.hasCollection(indexName)) {
      engine.collection(indexName, schemaToNative(indexName, { sampleDocument: docs[0] }))
    }

    const col = engine.collection(indexName)
    col.put(docs)
    col.commit()
    return succeededTask(indexName)
  }

  const ndjson = `${docs.map(d => JSON.stringify(d)).join('\n')}\n`
  await request('POST', `/v1/collections/${encodeURIComponent(indexName)}/documents`, undefined, {
    rawBody: ndjson,
    contentType: 'application/x-ndjson',
  })
  return succeededTask(indexName)
}

async function addDocument(indexName: string, doc: Record<string, unknown>): Promise<EnqueuedTask> {
  return addDocuments(indexName, [doc])
}

async function importDocuments(indexName: string, source: SearchImportSource, options: SearchImportOptions = {}): Promise<SearchImportResult> {
  const batchSize = options.batchSize ?? 1000
  if (!Number.isSafeInteger(batchSize) || batchSize < 1)
    throw new RangeError('batchSize must be a positive integer')

  const sampleSize = options.failureSampleSize ?? 20
  const batch: { doc: Record<string, unknown>, line: number }[] = []
  const result: SearchImportResult = { imported: 0, failed: 0, failureSample: [] }

  function refuse(line: number, error: string) {
    result.failed++
    if (result.failureSample.length < sampleSize)
      result.failureSample.push({ line, error })
  }

  async function flush() {
    if (!batch.length) return

    try {
      await addDocuments(indexName, batch.map(entry => entry.doc))
      result.imported += batch.length
    }
    catch (err) {
      for (const entry of batch)
        refuse(entry.line, err instanceof Error ? err.message : String(err))
    }

    batch.length = 0
    options.onProgress?.({ imported: result.imported, failed: result.failed })
  }

  for await (const entry of documentsFrom(source, 'zig-search')) {
    if (!entry.doc) {
      refuse(entry.line, entry.error ?? 'Invalid document')
      continue
    }

    batch.push({ doc: entry.doc, line: entry.line })
    if (batch.length >= batchSize) await flush()
  }

  await flush()
  return result
}

async function updateDocument(indexName: string, doc: Record<string, unknown>): Promise<EnqueuedTask> {
  return addDocuments(indexName, [doc])
}

async function updateDocuments(indexName: string, docs: Record<string, unknown>[]): Promise<EnqueuedTask> {
  return addDocuments(indexName, docs)
}

async function deleteDocument(indexName: string, id: number | string): Promise<EnqueuedTask> {
  if (isEmbedded()) {
    const engine = await embeddedEngine()
    const col = engine.collection(indexName)
    col.delete(id)
    col.commit()
    return succeededTask(indexName)
  }

  await request('DELETE', `/v1/collections/${encodeURIComponent(indexName)}/documents/${encodeURIComponent(String(id))}`)
  return succeededTask(indexName)
}

async function deleteDocuments(indexName: string, filters: string | string[]): Promise<EnqueuedTask> {
  let deleted = 0

  for (let round = 0; round < 1000; round++) {
    const found = await search(indexName, { q: '', filter: filters, limit: 1000 })
    const ids = found.hits.map(hit => hit.id).filter((id): id is string | number => id !== undefined)
    if (ids.length === 0) break

    for (const id of ids) {
      await deleteDocument(indexName, id)
      deleted++
    }

    if (found.hits.length < 1000) break
  }

  return succeededTask(indexName, { deleted })
}

async function deleteAllDocuments(indexName: string): Promise<EnqueuedTask> {
  let deleted = 0

  for (let round = 0; round < 1000; round++) {
    let found: SearchEngineSearchResponse

    try {
      found = await search(indexName, { q: '', limit: 1000 })
    }
    catch (err) {
      if ((err as { status?: number })?.status === 404) break

      throw err
    }

    const ids = found.hits.map(hit => hit.id).filter((id): id is string | number => id !== undefined)
    if (ids.length === 0) break

    for (const id of ids) {
      await deleteDocument(indexName, id)
      deleted++
    }

    if (found.hits.length < 1000) break
  }

  return succeededTask(indexName, { deleted })
}

async function getDocument<T extends object = Record<string, unknown>>(indexName: string, id: number | string): Promise<T> {
  if (isEmbedded()) {
    const engine = await embeddedEngine()
    const doc = engine.collection(indexName).get(id) as T | null | undefined
    if (!doc) throw new Error(`[search/zig-search] Document \`${id}\` not found (404)`)

    return doc
  }

  return request<T>('GET', `/v1/collections/${encodeURIComponent(indexName)}/documents/${encodeURIComponent(String(id))}`)
}

// ---- Aliases ----

async function upsertAlias(alias: string, index: string): Promise<SearchAlias> {
  if (isEmbedded()) {
    const engine = await embeddedEngine()
    return engine.upsertAlias(alias, index)
  }

  await request('PUT', `/v1/aliases/${encodeURIComponent(alias)}`, { collection: index })
  return { alias, index }
}

async function getAlias(alias: string): Promise<SearchAlias | null> {
  if (isEmbedded()) {
    const engine = await embeddedEngine()
    return engine.getAlias(alias)
  }

  const all = await listAliases()
  return all.find(a => a.alias === alias) ?? null
}

async function listAliases(): Promise<SearchAlias[]> {
  if (isEmbedded()) {
    const engine = await embeddedEngine()
    return engine.listAliases()
  }

  const res = await request<{ aliases: Array<{ alias: string, collection: string }> }>('GET', '/v1/aliases')
  return (res.aliases ?? []).map(a => ({ alias: a.alias, index: a.collection }))
}

async function deleteAlias(alias: string): Promise<void> {
  if (isEmbedded()) {
    const engine = await embeddedEngine()
    engine.deleteAlias(alias)
    return
  }

  await request('DELETE', `/v1/aliases/${encodeURIComponent(alias)}`)
}

// ---- Keys & Offline Scoped Keys (`zss_<id>.<b64url>.<hmac_hex>`) ----

export function deriveZigSearchScopedKey(parentKey: string, scope: { filter?: string, collections?: string, expires?: number }): string {
  if (!parentKey) throw new TypeError('[search/zig-search] createScopedSearchKey needs a parent key')

  const keyHash = createHash('sha256').update(parentKey).digest()
  const keyId = keyHash.subarray(0, 6).toString('hex')
  const payload = Buffer.from(JSON.stringify(scope), 'utf8').toString('base64url')
  const mac = createHmac('sha256', keyHash).update(payload).digest('hex')
  return `zss_${keyId}.${payload}.${mac}`
}

async function createSearchKey(options: SearchKeyOptions): Promise<SearchKey> {
  if (isEmbedded()) unsupportedFeature('zig-search', 'API keys in embedded mode', 'Use server mode for multi-tenant API keys.')
  const res = await request<{ id: string, key: string, namespace: string, role: string, collections: string, description: string }>('POST', '/v1/keys', {
    namespace: cfg().namespace || 'default',
    role: 'search',
    collections: options.indexes.join(','),
    description: options.description ?? 'Search-only key',
  })
  return {
    id: res.id,
    value: res.key,
    prefix: res.key.slice(0, 8),
    description: res.description,
    actions: options.actions ?? ['search'],
    indexes: options.indexes,
  }
}

async function createScopedSearchKey(parentKey: string, options: ScopedSearchKeyOptions = {}): Promise<string> {
  const scope: { filter?: string, collections?: string, expires?: number } = {}
  const filter = toZigFilter(options.filter)
  if (filter) scope.filter = filter
  if (options.indexes && options.indexes.length > 0) scope.collections = options.indexes.join(',')

  if (options.expiresAt) {
    const ts = Math.floor(options.expiresAt.getTime() / 1000)
    if (!Number.isFinite(ts)) throw new TypeError('[search/zig-search] expiresAt must be a valid Date')

    scope.expires = ts
  }

  return deriveZigSearchScopedKey(parentKey, scope)
}

async function listSearchKeys(): Promise<SearchKeyInfo[]> {
  if (isEmbedded()) return []

  const res = await request<{ keys: Array<{ id: string, description?: string, role: string, collections: string }> }>('GET', '/v1/keys')
  return (res.keys ?? []).map(k => ({
    id: k.id,
    description: k.description,
    actions: [k.role],
    indexes: k.collections.split(',').filter(Boolean),
  }))
}

async function revokeSearchKey(id: string): Promise<void> {
  if (isEmbedded()) return

  await request('DELETE', `/v1/keys/${encodeURIComponent(id)}`)
}

// ---- Settings, Synonyms, Curation & Presets ----

async function getSettings(index: string): Promise<Settings> {
  if (isEmbedded()) return (_embeddedSettings.get(index) ?? {}) as Settings

  return request<Settings>('GET', `/indexes/${encodeURIComponent(index)}/settings`)
}

async function updateSettings(index: string, settings: Settings): Promise<EnqueuedTask> {
  if (isEmbedded()) {
    _embeddedSettings.set(index, { ...(_embeddedSettings.get(index) ?? {}), ...settings })
    return succeededTask(index)
  }

  return request<EnqueuedTask>('PATCH', `/indexes/${encodeURIComponent(index)}/settings`, settings)
}

async function resetSettings(index: string): Promise<EnqueuedTask> {
  if (isEmbedded()) {
    _embeddedSettings.delete(index)
    return succeededTask(index)
  }

  return request<EnqueuedTask>('DELETE', `/indexes/${encodeURIComponent(index)}/settings`)
}

function subSetting<TValue, TUpdate = TValue>(key: string, path: string, defaultValue: TValue) {
  return {
    get: async (index: string): Promise<TValue> => {
      if (isEmbedded()) return (_embeddedSettings.get(index)?.[key] ?? defaultValue) as TValue

      return request<TValue>('GET', `/indexes/${encodeURIComponent(index)}/settings/${path}`)
    },
    update: async (index: string, value: TUpdate): Promise<EnqueuedTask> => {
      if (isEmbedded()) {
        _embeddedSettings.set(index, { ...(_embeddedSettings.get(index) ?? {}), [key]: value })
        return succeededTask(index)
      }

      return request<EnqueuedTask>('PUT', `/indexes/${encodeURIComponent(index)}/settings/${path}`, value)
    },
    reset: async (index: string): Promise<EnqueuedTask> => {
      if (isEmbedded()) {
        const cur = { ...(_embeddedSettings.get(index) ?? {}) }
        delete cur[key]
        _embeddedSettings.set(index, cur)
        return succeededTask(index)
      }

      return request<EnqueuedTask>('DELETE', `/indexes/${encodeURIComponent(index)}/settings/${path}`)
    },
  }
}

const filterable = subSetting<string[], string[] | null>('filterableAttributes', 'filterable-attributes', [])
const displayed = subSetting<string[], string[] | null>('displayedAttributes', 'displayed-attributes', ['*'])
const searchable = subSetting<string[], string[] | null>('searchableAttributes', 'searchable-attributes', ['*'])
const sortable = subSetting<string[], string[] | null>('sortableAttributes', 'sortable-attributes', [])
const pagination = subSetting<PaginationSettings>('pagination', 'pagination', { maxTotalHits: 1000 })
const synonyms = subSetting<Synonyms>('synonyms', 'synonyms', {})
const rankingRules = subSetting<string[], string[] | null>('rankingRules', 'ranking-rules', ['words', 'typo', 'proximity', 'attribute', 'sort', 'exactness'])
const distinctAttribute = subSetting<string | null>('distinctAttribute', 'distinct-attribute', null)
const faceting = subSetting<Faceting>('faceting', 'faceting', { maxValuesPerFacet: 100 })
const typoTolerance = subSetting<TypoTolerance, TypoTolerance | null>('typoTolerance', 'typo-tolerance', { enabled: true })
const dictionary = subSetting<Dictionary, Dictionary | null>('dictionary', 'dictionary', [])

async function listCurations(index: string): Promise<SearchCuration[]> {
  if (isEmbedded()) return []

  const res = await request<{ items?: SearchCuration[] }>('GET', `/curation_sets/${encodeURIComponent(index)}`)
  return res.items ?? []
}

async function upsertCuration(index: string, rule: SearchCuration): Promise<SearchCuration> {
  if (isEmbedded()) unsupportedFeature('zig-search', 'Curation rules in embedded mode', 'Use server mode for curation sets.')
  await request('PUT', `/curation_sets/${encodeURIComponent(index)}/items/${encodeURIComponent(rule.id)}`, rule)
  return rule
}

async function deleteCuration(index: string, id: string): Promise<void> {
  if (isEmbedded()) return

  await request('DELETE', `/curation_sets/${encodeURIComponent(index)}/items/${encodeURIComponent(id)}`)
}

interface ZigPreset { name: string, value: SearchPreset['params'] }

function fromPreset({ name, value }: ZigPreset): SearchPreset {
  return { name, params: value }
}

async function upsertPreset(name: string, value: SearchEngineSearchParams): Promise<SearchPreset> {
  if (isEmbedded()) unsupportedFeature('zig-search', 'Presets in embedded mode', 'Use server mode for stored presets.')
  return fromPreset(await request<ZigPreset>('PUT', `/presets/${encodeURIComponent(name)}`, { value }))
}

async function getPreset(name: string): Promise<SearchPreset | null> {
  if (isEmbedded()) return null

  try {
    return fromPreset(await request<ZigPreset>('GET', `/presets/${encodeURIComponent(name)}`))
  }
  catch (err) {
    if ((err as { status?: number })?.status === 404) return null

    throw err
  }
}

async function listPresets(): Promise<SearchPreset[]> {
  if (isEmbedded()) return []

  const res = await request<{ presets?: ZigPreset[] }>('GET', '/presets')
  return (res.presets ?? []).map(fromPreset)
}

async function deletePreset(name: string): Promise<void> {
  if (isEmbedded()) return

  await request('DELETE', `/presets/${encodeURIComponent(name)}`)
}

const zigSearch: SearchEngineDriver = {
  client: () => (isEmbedded() ? embeddedEngine() : { baseUrl: baseUrl() }) as unknown as ReturnType<SearchEngineDriver['client']>,
  resetClient,
  capabilities: {
    aliases: true,
    curation: true,
    presets: true,
    streamingImport: true,
    keys: { manage: true, scoped: true },
    multiSearch: { union: true, isolatedErrors: true },
    geo: { radius: true, box: true, sort: true, precision: false },
  },

  search,
  multiSearch,
  health,
  metrics,

  upsertAlias,
  getAlias,
  listAliases,
  deleteAlias,

  createSearchKey,
  createScopedSearchKey,
  listSearchKeys,
  revokeSearchKey,

  getIndex,
  createIndex,
  deleteIndex,
  updateIndex,
  listAllIndexes,
  listAllIndices: listAllIndexes,

  addDocument,
  addDocuments,
  importDocuments,
  updateDocument,
  updateDocuments,
  deleteDocument,
  deleteDocuments,
  deleteAllDocuments,
  getDocument,

  getFilterableAttributes: filterable.get,
  updateFilterableAttributes: filterable.update,
  resetFilterableAttributes: filterable.reset,

  getDisplayedAttributes: displayed.get,
  updateDisplayedAttributes: displayed.update,
  resetDisplayedAttributes: displayed.reset,

  getSearchableAttributes: searchable.get,
  updateSearchableAttributes: searchable.update,
  resetSearchableAttributes: searchable.reset,

  getSortableAttributes: sortable.get,
  updateSortableAttributes: sortable.update,
  resetSortableAttributes: sortable.reset,

  getSettings,
  updateSettings,
  resetSettings,

  getPagination: pagination.get,
  updatePagination: pagination.update,
  resetPagination: pagination.reset,

  getSynonyms: synonyms.get,
  updateSynonyms: synonyms.update,
  resetSynonyms: synonyms.reset,

  listCurations,
  upsertCuration,
  deleteCuration,

  upsertPreset,
  getPreset,
  listPresets,
  deletePreset,

  getRankingRules: rankingRules.get,
  updateRankingRules: rankingRules.update,
  resetRankingRules: rankingRules.reset,

  getDistinctAttribute: distinctAttribute.get,
  updateDistinctAttribute: distinctAttribute.update,
  resetDistinctAttribute: distinctAttribute.reset,

  getFaceting: faceting.get,
  updateFaceting: faceting.update,
  resetFaceting: faceting.reset,

  getTypoTolerance: typoTolerance.get,
  updateTypoTolerance: typoTolerance.update,
  resetTypoTolerance: typoTolerance.reset,

  getDictionary: dictionary.get,
  updateDictionary: dictionary.update,
  resetDictionary: dictionary.reset,
}

export default zigSearch
