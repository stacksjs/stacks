import type {
  CreateIndexOptions,
  EnqueuedTask,
  Index,
  IndexesResults,
  IndexOptions,
  SearchAlias,
  SearchCollectionSchema,
  SearchEngineDriver,
  SearchEngineHealth,
  SearchEngineMetrics,
  SearchEngineMultiSearchOptions,
  SearchEngineMultiSearchQuery,
  SearchEngineMultiSearchResponse,
  SearchEngineSearchParams,
  SearchEngineSearchResponse,
  SearchFilter,
} from '@stacksjs/types'
import type {
  Dictionary,
  Faceting,
  PaginationSettings,
  Settings,
  Synonyms,
  TypoTolerance,
} from 'meilisearch'
import { searchEngine } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { assertSafeField, DEFAULT_SEARCH_LIMIT, isObjectFilter, resolveSearchParams } from '../params'
import { validateSearchSchema } from '../schema'
import { unsupportedFeature } from '../errors'
import { guardedHealth, toNumber } from '../health'
import type { ResolvedGeo } from '../params'

interface OpenSearchMeta {
  filterableAttributes?: string[] | null
  searchableAttributes?: string[] | null
  sortableAttributes?: string[] | null
  displayedAttributes?: string[] | null
  pagination?: PaginationSettings
  synonyms?: Synonyms
  rankingRules?: string[] | null
  distinctAttribute?: string | null
  faceting?: Faceting
  typoTolerance?: TypoTolerance | null
  dictionary?: Dictionary | null
}

interface OpenSearchMappingResponse {
  [index: string]: {
    mappings?: {
      _meta?: {
        stacks?: OpenSearchMeta
      }
    }
  }
}

interface OpenSearchClusterStats {
  nodes?: { jvm?: { mem?: { heap_used_in_bytes?: unknown } } }
  indices?: { store?: { size_in_bytes?: unknown }, docs?: { count?: unknown } }
}

interface OpenSearchCatIndex {
  'index': string
  'docs.count'?: string
}

interface OpenSearchBulkResult {
  errors?: boolean
  items?: Array<{ index?: { status?: number | string } }>
}

interface OpenSearchDocumentResponse {
  _id: string
  _source?: Record<string, unknown>
}

interface OpenSearchHit {
  _id: string
  _source?: Record<string, unknown>
  sort?: unknown[]
}

interface OpenSearchResponse {
  took?: number
  hits?: {
    total?: number | { value?: number }
    hits?: OpenSearchHit[]
  }
}

class OpenSearchRequestError extends Error {
  constructor(
    public status: number,
    method: string,
    path: string,
    detail: string,
  ) {
    super(`[search/opensearch] ${method} ${path} failed (${status}): ${detail}`)
  }
}

function configuration(): { baseUrl: string, auth: string } {
  const options = searchEngine.opensearch
  const configuredHost = String(options?.host || 'localhost').replace(/\/+$/, '')
  const hasProtocol = /^https?:\/\//i.test(configuredHost)
  const protocol = String(options?.protocol || 'http').replace(/:$/, '')
  const port = Number(options?.port || 9200)
  let baseUrl = `${protocol}://${configuredHost}${port ? `:${port}` : ''}`

  if (hasProtocol) {
    const url = new URL(configuredHost)
    if (!url.port && options?.port)
      url.port = String(options.port)
    baseUrl = url.toString().replace(/\/+$/, '')
  }

  return { baseUrl, auth: String(options?.auth || '') }
}

function headers(contentType = 'application/json'): Record<string, string> {
  const { auth } = configuration()
  return {
    'Content-Type': contentType,
    ...(auth ? { Authorization: `Basic ${Buffer.from(auth, 'utf8').toString('base64')}` } : {}),
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

function withDefaultTimeout(signal?: AbortSignal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
}

async function request<T>(
  method: string,
  path: string,
  body?: Record<string, unknown> | string,
  contentType?: string,
  signal?: AbortSignal,
): Promise<T> {
  const { baseUrl } = configuration()
  const result = await fetch(`${baseUrl}${path}`, {
    method,
    headers: headers(contentType),
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    signal: withDefaultTimeout(signal),
  })

  if (!result.ok) {
    const detail = await result.text()
    throw new OpenSearchRequestError(result.status, method, path, detail || result.statusText)
  }

  const text = await result.text()
  return (text ? JSON.parse(text) : {}) as T
}

function indexPath(index: string): string {
  return `/${encodeURIComponent(index)}`
}

function task(index: string, type: EnqueuedTask['type']): EnqueuedTask {
  return {
    taskUid: Date.now(),
    indexUid: index,
    status: 'succeeded',
    type,
    enqueuedAt: new Date().toISOString(),
  }
}

async function getMeta(index: string): Promise<OpenSearchMeta> {
  const result = await request<OpenSearchMappingResponse>('GET', `${indexPath(index)}/_mapping`)
  return result[index]?.mappings?._meta?.stacks || {}
}

async function updateMeta(index: string, patch: Partial<OpenSearchMeta>): Promise<EnqueuedTask> {
  let current: OpenSearchMeta

  try {
    current = await getMeta(index)
  }
  catch (error) {
    if (!(error instanceof OpenSearchRequestError) || error.status !== 404)
      throw error

    await request('PUT', indexPath(index))
    current = {}
  }

  await request('PUT', `${indexPath(index)}/_mapping`, {
    _meta: {
      stacks: { ...current, ...patch },
    },
  })
  return task(index, 'settingsUpdate')
}

/**
 * The contract's filter as OpenSearch filter clauses.
 *
 * A string is query-string syntax and an array is several of them, all
 * required. An object is `{ field: value }`; it used to be JSON-stringified
 * into a query string, which matched nothing, and is now a `match_phrase` per
 * field (any of the values, for an array). Field names are JSON keys here, not
 * DSL, but are still held to the same rule as the other drivers.
 */
function filterClauses(filter: SearchFilter | undefined): Record<string, unknown>[] {
  if (filter == null || filter === '')
    return []
  if (typeof filter === 'string')
    return [{ query_string: { query: filter } }]

  if (Array.isArray(filter)) {
    return filter.filter(Boolean).map(clause => ({
      query_string: { query: Array.isArray(clause) ? clause.map(c => `(${c})`).join(' OR ') : clause },
    }))
  }

  if (!isObjectFilter(filter))
    throw new TypeError(`[search/opensearch] Unsupported filter: ${JSON.stringify(filter)}`)

  const clauses: Record<string, unknown>[] = []

  for (const [field, value] of Object.entries(filter)) {
    assertSafeField('opensearch', field)
    if (value === undefined)
      continue

    if (value === null) {
      clauses.push({ bool: { must_not: { exists: { field } } } })
    }
    else if (Array.isArray(value)) {
      clauses.push({ bool: { should: value.map(v => ({ match_phrase: { [field]: v } })), minimum_should_match: 1 } })
    }
    else {
      clauses.push({ match_phrase: { [field]: value } })
    }
  }

  return clauses
}

/**
 * The geo parameters as OpenSearch `geo_distance` / `geo_bounding_box`
 * filters and a `_geo_distance` sort (in metres). OpenSearch has no distance
 * buckets, so `precisionKm` is refused.
 */
function openSearchGeo(geo: ResolvedGeo): { filters: Record<string, unknown>[], sort?: Record<string, unknown> } {
  if (geo.precisionKm)
    unsupportedFeature('opensearch', 'A distance sort with `precisionKm` buckets', 'OpenSearch orders by exact distance; drop `precisionKm`.')
  const filters: Record<string, unknown>[] = []
  if (geo.near && geo.radiusKm)
    filters.push({ geo_distance: { distance: `${geo.radiusKm}km`, [geo.field]: { lat: geo.near.lat, lon: geo.near.lng } } })

  if (geo.box) {
    const [south, west, north, east] = geo.box
    filters.push({ geo_bounding_box: { [geo.field]: { top_left: { lat: north, lon: west }, bottom_right: { lat: south, lon: east } } } })
  }

  const sort = geo.sort && geo.near
    ? { _geo_distance: { [geo.field]: { lat: geo.near.lat, lon: geo.near.lng }, order: geo.sort, unit: 'm' } }
    : undefined
  return { filters, sort }
}

interface OpenSearchRequestBody {
  body: Record<string, unknown>
  query: string
  limit: number
  offset: number
  geo?: ResolvedGeo
  geoSorted: boolean
}

/** A contract search as an OpenSearch `_search` body. */
function openSearchRequest(params: SearchEngineSearchParams | string): OpenSearchRequestBody {
  const { query: queryText, limit, offset, filter, sort, geo } = resolveSearchParams(params, searchEngine.perPage ?? DEFAULT_SEARCH_LIMIT)
  const extra: SearchEngineSearchParams = typeof params === 'string' ? {} : params
  const geoRules = geo ? openSearchGeo(geo) : { filters: [] }
  const filters = [...filterClauses(filter), ...geoRules.filters]
  const textQuery = queryText
    ? { multi_match: { query: queryText, fields: extra.attributesToSearchOn || ['*'] } }
    : { match_all: {} }
  const query = filters.length > 0
    ? { bool: { must: [textQuery], filter: filters } }
    : textQuery

  const normalizeSortEntry = (entry: unknown): Record<string, { order: 'asc' | 'desc' }> => {
    if (typeof entry === 'string') {
      const idx = entry.lastIndexOf(':')

      if (idx > 0) {
        const field = entry.slice(0, idx)
        const dir = entry.slice(idx + 1).toLowerCase()

        if (dir === 'asc' || dir === 'desc') {
          assertSafeField('opensearch', field)
          return { [field]: { order: dir } }
        }
      }

      assertSafeField('opensearch', entry)
      return { [entry]: { order: 'asc' } }
    }

    if (isObjectFilter(entry)) {
      const keys = Object.keys(entry)

      if (keys.length === 1) {
        const field = keys[0]!
        // Block Painless `_script` and any non-field sort DSL injection.
        if (field.startsWith('_'))
          throw new TypeError(`[search/opensearch] Disallowed sort field "${field}"`)

        assertSafeField('opensearch', field)
        const spec = (entry as Record<string, unknown>)[field]
        const rawOrder = typeof spec === 'string'
          ? spec
          : (isObjectFilter(spec) && typeof spec.order === 'string' ? spec.order : undefined)
        const dir = rawOrder?.toLowerCase()
        if (dir === 'asc' || dir === 'desc')
          return { [field]: { order: dir } }
      }
    }

    throw new TypeError(`[search/opensearch] Unsupported sort entry: ${JSON.stringify(entry)}`)
  }

  const callerSort = sort
    ? (isObjectFilter(sort)
        ? Object.entries(sort).map(([field, dir]) => {
            assertSafeField('opensearch', field)
            return { [field]: { order: String(dir).toLowerCase() === 'desc' ? 'desc' : 'asc' } }
          })
        : Array.isArray(sort)
          ? sort.map(normalizeSortEntry)
          : [normalizeSortEntry(sort)])
    : undefined
  const sortRules = geoRules.sort
    ? [...(callerSort === undefined ? [] : Array.isArray(callerSort) ? callerSort : [callerSort]), geoRules.sort]
    : callerSort

  return {
    body: {
      query,
      from: offset,
      size: limit,
      ...(sortRules ? { sort: sortRules } : {}),
      ...(extra.attributesToRetrieve ? { _source: extra.attributesToRetrieve } : {}),
    },
    query: queryText,
    limit,
    offset,
    geo,
    geoSorted: Boolean(geoRules.sort),
  }
}

function toSearchResponse(result: OpenSearchResponse, request: OpenSearchRequestBody): SearchEngineSearchResponse {
  const { geo, geoSorted } = request
  const total = typeof result.hits?.total === 'number'
    ? result.hits.total
    : Number(result.hits?.total?.value || 0)
  const hits = (result.hits?.hits || []).map((hit) => {
    const doc: Record<string, unknown> = { id: hit._source?.id ?? hit._id, ...hit._source }
    // The distance sort is the last rule, so its value is the hit's last sort value.
    const distance = geoSorted ? hit.sort?.at(-1) : undefined
    if (geo && typeof distance === 'number')
      doc._meta = { geoDistanceMeters: { [geo.field]: distance } }
    return doc
  })

  return {
    hits,
    estimatedTotalHits: total,
    processingTimeMs: Number(result.took || 0),
    query: request.query,
    limit: request.limit,
    offset: request.offset,
  }
}

async function search<T extends object = Record<string, unknown>>(index: string, params: SearchEngineSearchParams | string = {}): Promise<SearchEngineSearchResponse<T>> {
  const built = openSearchRequest(params)
  const result = await request<OpenSearchResponse>('POST', `${indexPath(index)}/_search`, built.body)
  return toSearchResponse(result, built) as SearchEngineSearchResponse<T>
}

/**
 * Several searches through `_msearch`, one NDJSON header and body per search.
 * OpenSearch answers each separately, so a failing search is reported in its
 * own entry. There is no merged ranking across indices, so `union` throws.
 */
async function multiSearch(
  searches: SearchEngineMultiSearchQuery[],
  common: SearchEngineSearchParams = {},
  options: SearchEngineMultiSearchOptions = {},
): Promise<SearchEngineMultiSearchResponse> {
  if (options.union)
    unsupportedFeature('opensearch', 'A merged (union) multi-search', 'OpenSearch ranks each search separately; search one index pattern instead.')
  if (!Array.isArray(searches) || searches.length === 0)
    throw new TypeError('[search/opensearch] multiSearch needs at least one search')

  const built = searches.map(({ index, ...params }) => ({ index, ...openSearchRequest({ ...common, ...params }) }))
  const ndjson = `${built.map(b => `${JSON.stringify({ index: b.index })}\n${JSON.stringify(b.body)}`).join('\n')}\n`
  const { responses } = await request<{ responses?: Array<OpenSearchResponse & { error?: { reason?: string, type?: string }, status?: number }> }>(
    'POST',
    '/_msearch',
    ndjson,
    'application/x-ndjson',
    options.signal,
  )

  return {
    results: built.map((b, i) => {
      const response = responses?.[i]

      if (!response || response.error) {
        const message = response?.error?.reason ?? response?.error?.type ?? 'OpenSearch returned no response for this search'
        return { index: b.index, error: { message, ...(response?.status ? { status: response.status } : {}) } }
      }

      return { ...toSearchResponse(response, b), index: b.index }
    }),
  }
}

/** `GET /_cluster/health`: green or yellow can serve searches, red cannot. */
async function health(options: { timeoutMs?: number } = {}): Promise<SearchEngineHealth> {
  return guardedHealth(options.timeoutMs, async (signal) => {
    const result = await request<{ status?: string }>('GET', '/_cluster/health', undefined, undefined, signal)
    return result.status === 'green' || result.status === 'yellow'
      ? { ok: true, detail: `cluster ${result.status}` }
      : { ok: false, detail: `cluster ${result.status ?? 'unknown'}` }
  })
}

/** Heap, store size and document counts from `_cluster/stats` and `_cat/indices`. */
async function metrics(): Promise<SearchEngineMetrics> {
  const [stats, indices] = await Promise.all([
    request<OpenSearchClusterStats>('GET', '/_cluster/stats'),
    request<OpenSearchCatIndex[]>('GET', '/_cat/indices?format=json&h=index,docs.count').catch(() => [] as OpenSearchCatIndex[]),
  ])
  return {
    memoryBytes: toNumber(stats.nodes?.jvm?.mem?.heap_used_in_bytes),
    diskBytes: toNumber(stats.indices?.store?.size_in_bytes),
    documents: toNumber(stats.indices?.docs?.count),
    indexes: indices.filter(i => !i.index.startsWith('.')).map(i => ({ name: i.index, documents: toNumber(i['docs.count']) ?? 0 })),
    raw: { stats, indices },
  }
}

/*
 * Aliases: OpenSearch's own. Repointing is one `_aliases` request removing the
 * alias from every index and adding it to the new one, which OpenSearch
 * applies atomically.
 */
async function upsertAlias(alias: string, index: string): Promise<SearchAlias> {
  if (!alias || !index)
    throw new TypeError('[search/opensearch] upsertAlias needs an alias and the index it points at')

  const current = await getAlias(alias)
  await request('POST', '/_aliases', {
    actions: [
      ...(current ? [{ remove: { index: current.index, alias } }] : []),
      { add: { index, alias } },
    ],
  })
  return { alias, index }
}

async function getAlias(alias: string): Promise<SearchAlias | null> {
  try {
    const result = await request<Record<string, unknown>>('GET', `/_alias/${encodeURIComponent(alias)}`)
    const index = Object.keys(result)[0]
    return index ? { alias, index } : null
  }
  catch (error) {
    if (error instanceof OpenSearchRequestError && error.status === 404) return null

    throw error
  }
}

async function listAliases(): Promise<SearchAlias[]> {
  const rows = await request<Array<{ alias: string, index: string }>>('GET', '/_cat/aliases?format=json&h=alias,index')
  return rows.filter(row => !row.alias.startsWith('.')).map(row => ({ alias: row.alias, index: row.index }))
}

async function deleteAlias(alias: string): Promise<void> {
  try {
    await request('DELETE', `/_all/_alias/${encodeURIComponent(alias)}`)
  }
  catch (error) {
    if (!(error instanceof OpenSearchRequestError && error.status === 404)) throw error
  }
}

const noKeys = 'OpenSearch access is controlled by its security plugin (users, roles and document-level security), not per-index API keys.'

const OPENSEARCH_TYPES: Record<string, string> = {
  string: 'text',
  int32: 'integer',
  int64: 'long',
  float: 'double',
  bool: 'boolean',
  geopoint: 'geo_point',
  object: 'object',
}

/**
 * A declared schema as OpenSearch mappings.
 *
 * Arrays are the element type (OpenSearch has no array type). A text field
 * that is a facet or sortable gets a `keyword` sub-field, which is what
 * aggregations and sorting read. `index: false` maps to `index: false`
 * (`enabled: false` on an object). Wildcard and `auto` fields are left to
 * dynamic mapping; tokenizer options have no direct equivalent here and are
 * reported at debug level.
 */
export function mappingsFromSchema(index: string, schema: SearchCollectionSchema): Record<string, unknown> {
  const properties: Record<string, Record<string, unknown>> = {}
  const ignored: string[] = []

  for (const field of schema.fields) {
    const base = field.type.replace(/\[\]$/, '')
    const type = OPENSEARCH_TYPES[base]

    if (!type) {
      ignored.push(`${field.name} (${field.type})`)
      continue
    }

    const property: Record<string, unknown> = { type }
    if (type === 'text' && (field.facet || field.sort))
      property.fields = { keyword: { type: 'keyword', ignore_above: 256 } }

    if (field.index === false) {
      if (type === 'object') property.enabled = false
      else property.index = false
    }

    properties[field.name] = property
    if (field.infix || field.locale) ignored.push(`${field.name}.${field.infix ? 'infix' : 'locale'}`)
  }

  if (schema.tokenSeparators?.length) ignored.push('tokenSeparators')
  if (schema.symbolsToIndex?.length) ignored.push('symbolsToIndex')
  if (schema.defaultSortingField) ignored.push('defaultSortingField')
  if (ignored.length > 0)
    log.debug(`[search/opensearch] ${index}: no OpenSearch mapping for ${ignored.join(', ')}; ignored`)

  return { properties }
}

/**
 * Create the index. The options are the OpenSearch create-index body, as
 * before; a declared `schema` is translated into its `mappings`.
 */
async function createIndex(index: string, options: CreateIndexOptions = {}): Promise<EnqueuedTask> {
  const { schema, ...rest } = options ?? {}
  const body = rest as Record<string, unknown> & { mappings?: { properties?: Record<string, unknown> } }

  if (schema) {
    validateSearchSchema(index, schema)
    const mapped = mappingsFromSchema(index, schema) as { properties: Record<string, unknown> }
    body.mappings = {
      ...body.mappings,
      properties: { ...mapped.properties, ...body.mappings?.properties },
    }
  }

  await request('PUT', indexPath(index), body)
  return task(index, 'indexCreation')
}

async function getIndex(index: string): Promise<Index<Record<string, unknown>>> {
  return await request<Index<Record<string, unknown>>>('GET', indexPath(index))
}

async function updateIndex(index: string, options: IndexOptions): Promise<EnqueuedTask> {
  await request('PUT', `${indexPath(index)}/_settings`, options as Record<string, unknown>)
  return task(index, 'indexUpdate')
}

async function deleteIndex(index: string): Promise<EnqueuedTask> {
  try {
    await request('DELETE', indexPath(index))
  }
  catch (error) {
    if (!(error instanceof OpenSearchRequestError) || error.status !== 404)
      throw error
  }

  return task(index, 'indexDeletion')
}

async function listAllIndexes(): Promise<IndexesResults<Index[]>> {
  const indexes = await request<OpenSearchCatIndex[]>('GET', '/_cat/indices?format=json')
  const results = indexes.map(item => ({
    uid: item.index,
    primaryKey: null,
    createdAt: null,
    updatedAt: null,
  })) as unknown as Index[]
  return { results, total: results.length, limit: results.length, offset: 0 }
}

async function addDocument(index: string, document: Record<string, unknown>): Promise<EnqueuedTask> {
  const id = document?.id ?? document?.objectID
  const path = id === undefined || id === null
    ? `${indexPath(index)}/_doc?refresh=wait_for`
    : `${indexPath(index)}/_doc/${encodeURIComponent(String(id))}?refresh=wait_for`
  await request(id === undefined || id === null ? 'POST' : 'PUT', path, document)
  return task(index, 'documentAdditionOrUpdate')
}

const OPENSEARCH_BULK_BATCH_SIZE = 1000

async function addDocuments(index: string, documents: Record<string, unknown>[]): Promise<EnqueuedTask> {
  if (!Array.isArray(documents))
    throw new TypeError('[search/opensearch] addDocuments requires an array of documents')
  if (documents.length === 0)
    return task(index, 'documentAdditionOrUpdate')

  for (let start = 0; start < documents.length; start += OPENSEARCH_BULK_BATCH_SIZE) {
    const chunk = documents.slice(start, start + OPENSEARCH_BULK_BATCH_SIZE)
    const lines = chunk.flatMap((document) => {
      const id = document?.id ?? document?.objectID
      return [
        JSON.stringify({ index: { _index: index, ...(id === undefined || id === null ? {} : { _id: id }) } }),
        JSON.stringify(document),
      ]
    })
    const result = await request<OpenSearchBulkResult>(
      'POST',
      '/_bulk?refresh=wait_for',
      `${lines.join('\n')}\n`,
      'application/x-ndjson',
    )

    if (result.errors) {
      const failed = result.items?.filter(item => Number(item.index?.status || 0) >= 400) || []
      throw new Error(`[search/opensearch] Bulk indexing failed for ${failed.length} document(s)`)
    }
  }

  return task(index, 'documentAdditionOrUpdate')
}

async function getDocument<T extends object = Record<string, unknown>>(index: string, id: number | string, fields?: string[] | Record<string, unknown>): Promise<T> {
  const rawFields = fields && !Array.isArray(fields) && 'fields' in fields ? fields.fields : fields
  const source = rawFields ? `?_source=${encodeURIComponent(Array.isArray(rawFields) ? rawFields.join(',') : String(rawFields))}` : ''
  const result = await request<OpenSearchDocumentResponse>('GET', `${indexPath(index)}/_doc/${encodeURIComponent(String(id))}${source}`)
  return { id: result._source?.id ?? result._id, ...result._source } as unknown as T
}

async function deleteDocument(index: string, id: number): Promise<EnqueuedTask> {
  await request('DELETE', `${indexPath(index)}/_doc/${encodeURIComponent(String(id))}?refresh=wait_for`)
  return task(index, 'documentDeletion')
}

async function deleteDocuments(index: string, filters: string | string[]): Promise<EnqueuedTask> {
  const clauses = (Array.isArray(filters) ? filters : [filters]).filter(Boolean)
  // An empty filter used to become match_all, so a filter that happened to be
  // blank emptied the index. Emptying it is its own, explicit, call.
  if (clauses.length === 0)
    throw new Error(`[search/opensearch] deleteDocuments on "${index}" needs a filter. Use deleteAllDocuments to empty the index.`)

  await request('POST', `${indexPath(index)}/_delete_by_query?refresh=true`, {
    query: { bool: { filter: clauses.map(query => ({ query_string: { query } })) } },
  })
  return task(index, 'documentDeletion')
}

/**
 * Empty the index and keep its mappings and settings. A missing index is
 * already empty.
 */
async function deleteAllDocuments(index: string): Promise<EnqueuedTask> {
  try {
    await request('POST', `${indexPath(index)}/_delete_by_query?refresh=true`, { query: { match_all: {} } })
  }
  catch (error) {
    if (!(error instanceof OpenSearchRequestError) || error.status !== 404)
      throw error
  }

  return task(index, 'documentDeletion')
}

function metaAccessors<K extends keyof OpenSearchMeta>(key: K, fallback: NonNullable<OpenSearchMeta[K]> | null) {
  return {
    get: async (index: string): Promise<NonNullable<OpenSearchMeta[K]>> => ((await getMeta(index))[key] ?? fallback) as NonNullable<OpenSearchMeta[K]>,
    update: async (index: string, value: OpenSearchMeta[K]): Promise<EnqueuedTask> => updateMeta(index, { [key]: value }),
    reset: async (index: string): Promise<EnqueuedTask> => updateMeta(index, { [key]: fallback }),
  }
}

const filterable = metaAccessors('filterableAttributes', [])
const searchable = metaAccessors('searchableAttributes', [])
const sortable = metaAccessors('sortableAttributes', [])
const displayed = metaAccessors('displayedAttributes', [])
const pagination = metaAccessors('pagination', {})
const synonyms = metaAccessors('synonyms', {})
const rankingRules = metaAccessors('rankingRules', [])
const distinctAttribute = metaAccessors('distinctAttribute', null)
const faceting = metaAccessors('faceting', {})
const typoTolerance = metaAccessors('typoTolerance', {})
const dictionary = metaAccessors('dictionary', [])

async function getSettings(index: string): Promise<Settings> {
  const meta = await getMeta(index)
  return {
    filterableAttributes: meta.filterableAttributes || [],
    searchableAttributes: meta.searchableAttributes || [],
    sortableAttributes: meta.sortableAttributes || [],
    displayedAttributes: meta.displayedAttributes || [],
    pagination: meta.pagination || {},
    synonyms: meta.synonyms || {},
    rankingRules: meta.rankingRules || [],
    distinctAttribute: meta.distinctAttribute ?? null,
    faceting: meta.faceting || {},
    typoTolerance: meta.typoTolerance || {},
    dictionary: meta.dictionary || [],
  }
}

async function updateSettings(index: string, settings: Settings): Promise<EnqueuedTask> {
  const supported: Array<keyof OpenSearchMeta> = [
    'filterableAttributes',
    'searchableAttributes',
    'sortableAttributes',
    'displayedAttributes',
    'pagination',
    'synonyms',
    'rankingRules',
    'distinctAttribute',
    'faceting',
    'typoTolerance',
    'dictionary',
  ]
  const source = settings as Record<string, unknown>
  const patch = Object.fromEntries(supported.filter(key => key in source).map(key => [key, source[key]])) as Partial<OpenSearchMeta>
  return await updateMeta(index, patch)
}

async function resetSettings(index: string): Promise<EnqueuedTask> {
  return await updateMeta(index, {
    filterableAttributes: [],
    searchableAttributes: [],
    sortableAttributes: [],
    displayedAttributes: [],
    pagination: {},
    synonyms: {},
    rankingRules: [],
    distinctAttribute: null,
    faceting: {},
    typoTolerance: {},
    dictionary: [],
  })
}

const streamHint = 'Use addDocuments in batches; the streamed import is implemented for Typesense.'

const noCuration = 'OpenSearch has no curation API here: use a pinned query in a search template.'
const noPresets = 'Use an OpenSearch search template instead.'

const opensearch: SearchEngineDriver = {
  capabilities: {
    aliases: true,
    curation: false,
    presets: false,
    streamingImport: false,
    keys: { manage: false, scoped: false },
    multiSearch: { union: false, isolatedErrors: true },
    geo: { radius: true, box: true, sort: true, precision: false },
  },
  client: () => ({ request, configuration }) as unknown as ReturnType<SearchEngineDriver['client']>,
  search,
  multiSearch,

  health,
  metrics,

  upsertAlias,
  getAlias,
  listAliases,
  deleteAlias,

  createSearchKey: async () => unsupportedFeature('opensearch', 'Search API keys', noKeys),
  createScopedSearchKey: async () => unsupportedFeature('opensearch', 'Scoped search keys', noKeys),
  listSearchKeys: async () => unsupportedFeature('opensearch', 'Search API keys', noKeys),
  revokeSearchKey: async () => unsupportedFeature('opensearch', 'Search API keys', noKeys),
  createIndex,
  getIndex,
  updateIndex,
  deleteIndex,
  listAllIndexes,
  listAllIndices: listAllIndexes,
  addDocument,
  addDocuments,
  importDocuments: async () => unsupportedFeature('opensearch', 'A streamed import', streamHint),
  updateDocument: addDocument,
  updateDocuments: addDocuments,
  getDocument,
  deleteDocument,
  deleteDocuments,
  deleteAllDocuments,
  getFilterableAttributes: filterable.get,
  updateFilterableAttributes: filterable.update,
  resetFilterableAttributes: filterable.reset,
  getSearchableAttributes: searchable.get,
  updateSearchableAttributes: searchable.update,
  resetSearchableAttributes: searchable.reset,
  getSortableAttributes: sortable.get,
  updateSortableAttributes: sortable.update,
  resetSortableAttributes: sortable.reset,
  getDisplayedAttributes: displayed.get,
  updateDisplayedAttributes: displayed.update,
  resetDisplayedAttributes: displayed.reset,
  getSettings,
  updateSettings,
  resetSettings,
  getPagination: pagination.get,
  updatePagination: pagination.update,
  resetPagination: pagination.reset,
  getSynonyms: synonyms.get,
  updateSynonyms: synonyms.update,
  resetSynonyms: synonyms.reset,

  listCurations: async () => unsupportedFeature('opensearch', 'Curation (pinned and hidden results)', noCuration),
  upsertCuration: async () => unsupportedFeature('opensearch', 'Curation (pinned and hidden results)', noCuration),
  deleteCuration: async () => unsupportedFeature('opensearch', 'Curation (pinned and hidden results)', noCuration),
  upsertPreset: async () => unsupportedFeature('opensearch', 'Search presets', noPresets),
  getPreset: async () => unsupportedFeature('opensearch', 'Search presets', noPresets),
  listPresets: async () => unsupportedFeature('opensearch', 'Search presets', noPresets),
  deletePreset: async () => unsupportedFeature('opensearch', 'Search presets', noPresets),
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

export default opensearch
