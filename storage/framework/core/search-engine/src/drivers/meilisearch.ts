import type { Dictionary, DocumentOptions, EnqueuedTask, Faceting, Index, IndexesResults, IndexOptions, Meilisearch, PaginationSettings, SearchParams, Settings, Synonyms, TypoTolerance } from 'meilisearch'
import type { CreateIndexOptions, ScopedSearchKeyOptions, SearchEngineDriver, SearchEngineHealth, SearchEngineMetrics, SearchKey, SearchKeyInfo, SearchKeyOptions, SearchEngineMultiSearchOptions, SearchEngineMultiSearchQuery, SearchEngineMultiSearchResponse, SearchEngineSearchParams, SearchEngineSearchResponse, SearchFilter } from '@stacksjs/types'
import type { ResolvedGeo } from '../params'
import { searchEngine } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { assertSafeField, DEFAULT_SEARCH_LIMIT, isObjectFilter, resolveSearchParams, sortToList } from '../params'
import { settingsFromSchema, validateSearchSchema } from '../schema'
import { unsupportedFeature } from '../errors'
import { guardedHealth } from '../health'

// `meilisearch` is an opt-in dependency: it is only installed when the
// `meilisearch` search driver is selected in `config/search-engine.ts`.
// The constructor is resolved lazily so merely importing this module (e.g.
// as the default driver) never hard-requires the package.
let MeilisearchCtor: typeof import('meilisearch').Meilisearch | undefined
try {
  ({ Meilisearch: MeilisearchCtor } = await import('meilisearch'))
}
catch {
  // package not installed — client() throws a helpful opt-in error on use
}

let _client: Meilisearch | null = null

function client(): Meilisearch {
  if (!MeilisearchCtor) {
    throw new Error(
      'The `meilisearch` search driver is selected but the `meilisearch` package is not installed. '
      + 'It is an opt-in dependency - run `bun add meilisearch` to enable it, or switch drivers in `config/search-engine.ts`.',
    )
  }

  if (!_client) {
    const host = searchEngine.meilisearch?.host || 'http://127.0.0.1:7700'
    const apiKey = searchEngine.meilisearch?.apiKey || ''

    if (!host) {
      throw new Error('Meilisearch host is not configured. Please specify a search engine host.')
    }

    _client = new MeilisearchCtor({ host, apiKey })
  }

  return _client
}

/**
 * Reset the cached client (useful for reconfiguration or testing)
 */
function resetClient(): void {
  _client = null
}

/**
 * Meilisearch's own search options a caller may pass straight through.
 *
 * Meilisearch rejects a search carrying a key it does not know, and the
 * contract's params also carry other engines' names (Typesense's `query_by`,
 * which the ORM always sends), so only these reach the engine.
 */
const PASSTHROUGH_SEARCH_OPTIONS = [
  'attributesToRetrieve',
  'attributesToHighlight',
  'attributesToCrop',
  'attributesToSearchOn',
  'cropLength',
  'cropMarker',
  'distinct',
  'facets',
  'highlightPreTag',
  'highlightPostTag',
  'matchingStrategy',
  'showMatchesPosition',
  'showRankingScore',
] as const

/**
 * The geo parameters as Meilisearch filter and sort rules.
 *
 * Meilisearch keeps a document's coordinates in `_geo`, whatever field the
 * caller named, and has no distance buckets, so `precisionKm` is refused
 * rather than quietly ordering by exact distance.
 */
function meiliGeo(geo: ResolvedGeo): { filters: string[], sort?: string } {
  if (geo.precisionKm)
    unsupportedFeature('meilisearch', 'A distance sort with `precisionKm` buckets', 'Meilisearch orders by exact distance; drop `precisionKm`.')
  const filters: string[] = []
  if (geo.near && geo.radiusKm)
    filters.push(`_geoRadius(${geo.near.lat}, ${geo.near.lng}, ${Math.round(geo.radiusKm * 1000)})`)
  if (geo.box) {
    const [south, west, north, east] = geo.box
    filters.push(`_geoBoundingBox([${north}, ${east}], [${south}, ${west}])`)
  }
  const sort = geo.sort && geo.near ? `_geoPoint(${geo.near.lat}, ${geo.near.lng}):${geo.sort}` : undefined
  return { filters, sort }
}

/** A contract search as Meilisearch's query text and search options. */
function meiliSearchRequest(params: SearchEngineSearchParams): { query: string, options: SearchParams, geo?: ResolvedGeo } {
  const { query, limit, offset, filter, sort, geo } = resolveSearchParams(params, searchEngine.perPage ?? DEFAULT_SEARCH_LIMIT)
  const geoRules = geo ? meiliGeo(geo) : { filters: [] as string[] }

  const options: SearchParams = { limit, offset }
  const meiliFilter = convertToFilter(filter)
  if (geoRules.filters.length > 0)
    options.filter = [...(meiliFilter === undefined ? [] : Array.isArray(meiliFilter) ? meiliFilter : [meiliFilter]), ...geoRules.filters]
  else if (meiliFilter !== undefined)
    options.filter = meiliFilter
  const sortRules = sortToList('meilisearch', sort)
  if (geoRules.sort)
    sortRules.push(geoRules.sort)
  if (sortRules.length > 0)
    options.sort = sortRules

  for (const key of PASSTHROUGH_SEARCH_OPTIONS) {
    if (params[key] !== undefined)
      (options as Record<string, unknown>)[key] = params[key]
  }

  return { query, options, geo }
}

/**
 * A distance sort makes Meilisearch report each hit's `_geoDistance`, in
 * metres; it is surfaced where the other drivers put it.
 */
function withGeoDistance<R extends { hits: Array<Record<string, any>> }>(result: R, geo: ResolvedGeo | undefined): R {
  if (!geo?.sort)
    return result
  return {
    ...result,
    hits: result.hits.map((hit) => {
      const distance = (hit as { _geoDistance?: number })._geoDistance
      return typeof distance === 'number' ? { ...hit, _meta: { geoDistanceMeters: { [geo.field]: distance } } } : hit
    }),
  }
}

async function search<T extends Record<string, any> = Record<string, unknown>>(index: string, params: SearchEngineSearchParams = {}): Promise<SearchEngineSearchResponse<T>> {
  const { query, options, geo } = meiliSearchRequest(params)
  return withGeoDistance(await client().index(index).search(query, options), geo) as SearchEngineSearchResponse<T>
}

/**
 * Several searches through Meilisearch's `/multi-search`, or one federated
 * (merged) search with `union`.
 *
 * Meilisearch fails the whole request when any query is invalid, so a failure
 * is reported on every entry rather than on the one query that caused it
 * (`capabilities.multiSearch.isolatedErrors` is false).
 */
async function multiSearch(
  searches: SearchEngineMultiSearchQuery[],
  common: SearchEngineSearchParams = {},
  options: SearchEngineMultiSearchOptions = {},
): Promise<SearchEngineMultiSearchResponse> {
  if (!Array.isArray(searches) || searches.length === 0)
    throw new TypeError('[search/meilisearch] multiSearch needs at least one search')

  const built = searches.map(({ index, ...params }) => ({ index, ...meiliSearchRequest({ ...common, ...params }) }))
  const init = options.signal ? { signal: options.signal } : undefined

  if (options.union) {
    const { limit, offset } = resolveSearchParams(common, searchEngine.perPage ?? DEFAULT_SEARCH_LIMIT)
    // Federated queries may not page individually; the federation pages.
    const queries = built.map((b) => {
      const perQuery: SearchParams = { ...b.options }
      delete perQuery.limit
      delete perQuery.offset
      return { indexUid: b.index, q: b.query, ...perQuery }
    })
    const merged = await client().multiSearch({ federation: { limit, offset }, queries }, init)
    return { results: [], union: withGeoDistance(merged as SearchEngineSearchResponse, built.find(b => b.geo?.sort)?.geo) }
  }

  try {
    const { results } = await client().multiSearch({ queries: built.map(b => ({ indexUid: b.index, q: b.query, ...b.options })) }, init)
    return { results: built.map((b, i) => ({ ...withGeoDistance(results[i]! as SearchEngineSearchResponse, b.geo), index: b.index })) }
  }
  catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error
    const status = (error as { response?: { status?: number } })?.response?.status
    const message = (error as Error)?.message ?? String(error)
    return { results: built.map(b => ({ index: b.index, error: { message, ...(status ? { status } : {}) } })) }
  }
}

/** `GET /health`: `{ status: 'available' }` when Meilisearch can serve. */
async function health(options: { timeoutMs?: number } = {}): Promise<SearchEngineHealth> {
  // The client's health() takes no abort signal; the guard still stops waiting at the timeout.
  return guardedHealth(options.timeoutMs, async () => {
    const result = await client().health()
    return result.status === 'available' ? { ok: true } : { ok: false, detail: `status ${String(result.status)}` }
  })
}

/** Disk and document counts from `GET /stats`. Meilisearch reports no memory figure. */
async function metrics(): Promise<SearchEngineMetrics> {
  const stats = await client().getStats()
  const indexes = Object.entries(stats.indexes ?? {}).map(([name, index]) => ({ name, documents: Number(index.numberOfDocuments ?? 0) }))
  return {
    diskBytes: stats.databaseSize,
    documents: indexes.reduce((sum, index) => sum + index.documents, 0),
    indexes,
    raw: stats,
  }
}

function meiliKeyInfo(key: { uid: string, key?: string, description?: string | null, actions?: string[], indexes?: string[], expiresAt?: string | Date | null }): SearchKeyInfo {
  const info: SearchKeyInfo = { id: key.uid, actions: key.actions ?? [], indexes: key.indexes ?? [] }
  if (key.description) info.description = key.description
  if (key.expiresAt) info.expiresAt = new Date(key.expiresAt)
  if (key.key) info.prefix = key.key.slice(0, 8)
  return info
}

/** A search-only API key (`POST /keys`). Its `id` is the key's uid, which a tenant token names. */
async function createSearchKey(options: SearchKeyOptions): Promise<SearchKey> {
  if (!Array.isArray(options?.indexes) || options.indexes.length === 0)
    throw new TypeError('[search/meilisearch] createSearchKey needs the `indexes` the key may search')
  const key = await client().createKey({
    description: options.description ?? 'Search-only key',
    actions: (options.actions ?? ['search']) as never,
    indexes: options.indexes,
    expiresAt: options.expiresAt ?? null,
  } as never)
  return { ...meiliKeyInfo(key as never), value: (key as { key: string }).key }
}

/**
 * A tenant token: a JWT signed with the search-only parent key, naming the
 * parent's uid, whose search rules Meilisearch applies to every search.
 */
async function createScopedSearchKey(parentKey: string, options: ScopedSearchKeyOptions = {}): Promise<string> {
  if (!options.parentKeyId)
    throw new TypeError('[search/meilisearch] a tenant token names its parent key: pass `parentKeyId` (the uid `createSearchKey` returned as `id`)')
  if (options.limitMultiSearches !== undefined)
    unsupportedFeature('meilisearch', '`limitMultiSearches` on a tenant token', 'Meilisearch has no such restriction.')
  const filter = convertToFilter(options.filter)
  const rule = filter === undefined ? null : { filter }
  const searchRules = Object.fromEntries((options.indexes?.length ? options.indexes : ['*']).map(index => [index, rule]))
  const { generateTenantToken } = await import('meilisearch/token')
  return await generateTenantToken({
    apiKey: parentKey,
    apiKeyUid: options.parentKeyId,
    searchRules: searchRules as never,
    ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
    force: true,
  })
}

async function listSearchKeys(): Promise<SearchKeyInfo[]> {
  const { results } = await client().getKeys({ limit: 1000 })
  return results.map(key => meiliKeyInfo(key as never))
}

async function revokeSearchKey(id: string): Promise<void> {
  await client().deleteKey(id)
}

async function addDocument(indexName: string, params: Record<string, unknown>): Promise<EnqueuedTask> {
  return await client().index(indexName).addDocuments([params])
}

/**
 * Meilisearch caps a single addDocuments() call at 100MB by default and
 * gets unhappy with very large batches even when they fit. Splitting at
 * 1000 docs is the official recommendation — each chunk gets enqueued
 * as its own task and progresses independently. Returning the *first*
 * task preserves the existing single-task return shape; callers wanting
 * full progress should switch to `addDocumentsInBatches` when ready.
 */
async function addDocuments(indexName: string, params: Record<string, unknown>[]): Promise<EnqueuedTask> {
  const MAX_BATCH = 1000
  if (!Array.isArray(params)) {
    throw new TypeError('[search/meilisearch] addDocuments requires an array of documents')
  }
  if (params.length <= MAX_BATCH) {
    return await client().index(indexName).addDocuments(params)
  }

  let firstTask: EnqueuedTask | undefined
  for (let i = 0; i < params.length; i += MAX_BATCH) {
    const chunk = params.slice(i, i + MAX_BATCH)
    const task = await client().index(indexName).addDocuments(chunk)
    if (!firstTask) firstTask = task
  }
  // Non-null assertion safe: input length > 0 implies at least one chunk ran.
  return firstTask!
}

async function getIndex(name: string): Promise<Index<Record<string, unknown>>> {
  return await client().getIndex(name)
}

/**
 * Create the index, then apply what the options declare.
 *
 * Meilisearch is schemaless, so a declared schema becomes settings: indexed
 * text fields are searchable, facets filterable, `sort` fields sortable, and a
 * geopoint field maps to `_geo` (which is where Meilisearch reads a document's
 * coordinates from). Token separators and indexed symbols map to
 * `separatorTokens` / `nonSeparatorTokens`. Anything with no equivalent is
 * named in a debug line rather than silently dropped.
 */
async function createIndex(name: string, options?: CreateIndexOptions): Promise<EnqueuedTask> {
  const { settings, schema } = options ?? {}
  const indexOptions: IndexOptions = options?.primaryKey !== undefined ? { primaryKey: options.primaryKey } : {}
  const task = await client().createIndex(name, indexOptions)

  let declared: Settings = {}
  if (schema) {
    validateSearchSchema(name, schema)
    const mapped = settingsFromSchema(schema, '_geo')
    declared = mapped.settings
    if (schema.tokenSeparators?.length) declared.separatorTokens = schema.tokenSeparators
    if (schema.symbolsToIndex?.length) declared.nonSeparatorTokens = schema.symbolsToIndex
    if (schema.fields.some(field => field.type.startsWith('geopoint')))
      log.debug(`[search/meilisearch] ${name}: geopoint fields map to \`_geo\`; documents must carry their coordinates as _geo: { lat, lng }`)
    if (mapped.ignored.length > 0)
      log.debug(`[search/meilisearch] ${name}: no Meilisearch equivalent for ${mapped.ignored.join(', ')}; ignored`)
  }

  const merged: Settings = { ...declared, ...settings }
  if (Object.keys(merged).length > 0)
    await client().index(name).updateSettings(merged)

  return task
}

async function updateIndex(indexName: string, params: IndexOptions): Promise<EnqueuedTask> {
  return await client().updateIndex(indexName, params)
}

async function updateDocument(indexName: string, params: DocumentOptions): Promise<EnqueuedTask> {
  return await client().index(indexName).updateDocuments([params])
}

async function updateDocuments(indexName: string, params: DocumentOptions[]): Promise<EnqueuedTask> {
  const MAX_BATCH = 1000
  if (!Array.isArray(params)) {
    throw new TypeError('[search/meilisearch] updateDocuments requires an array of documents')
  }
  if (params.length <= MAX_BATCH) {
    return await client().index(indexName).updateDocuments(params)
  }

  let firstTask: EnqueuedTask | undefined
  for (let i = 0; i < params.length; i += MAX_BATCH) {
    const chunk = params.slice(i, i + MAX_BATCH)
    const task = await client().index(indexName).updateDocuments(chunk)
    if (!firstTask) firstTask = task
  }
  return firstTask!
}

async function deleteDocument(indexName: string, id: number): Promise<EnqueuedTask> {
  return await client().index(indexName).deleteDocument(id)
}

async function deleteDocuments(indexName: string, filters: string | string[]): Promise<EnqueuedTask> {
  return await client().index(indexName).deleteDocuments({ filter: filters })
}

/**
 * Empty the index and keep it, with its settings.
 *
 * `Model.removeAllFromSearch()` looked for this, found no driver with it, and
 * fell back to deleting the ids of rows still in the database - so every
 * document whose row was already gone stayed searchable.
 */
async function deleteAllDocuments(indexName: string): Promise<EnqueuedTask> {
  return await client().index(indexName).deleteAllDocuments()
}

async function getDocument<T extends Record<string, unknown> = Record<string, unknown>>(
  indexName: string,
  id: number | string,
  fields?: string[] | Record<string, unknown>,
): Promise<T> {
  const query = Array.isArray(fields) ? { fields } : fields
  return await client().index(indexName).getDocument(id, query as never) as T
}

async function deleteIndex(indexName: string): Promise<EnqueuedTask> {
  return await client().deleteIndex(indexName)
}

async function listAllIndexes(): Promise<IndexesResults<Index[]>> {
  return await client().getIndexes()
}

async function getFilterableAttributes(index: string): Promise<string[]> {
  // Meilisearch answers `FilterableAttributes`, which is a list of names OR of
  // per-attribute rule objects. Only the plain names are usable here.
  const attributes = await client().index(index).getFilterableAttributes()

  return (attributes ?? []).filter((a): a is string => typeof a === 'string')
}

async function updateFilterableAttributes(index: string, filterableAttributes: string[] | null): Promise<EnqueuedTask> {
  return client().index(index).updateFilterableAttributes(filterableAttributes)
}

async function resetFilterableAttributes(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetFilterableAttributes()
}

async function updateSearchableAttributes(index: string, searchableAttributes: string[] | null): Promise<EnqueuedTask> {
  return client().index(index).updateSearchableAttributes(searchableAttributes)
}

async function resetSearchableAttributes(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetSearchableAttributes()
}

async function getSearchableAttributes(index: string): Promise<string[]> {
  return client().index(index).getSearchableAttributes()
}

async function updateSortableAttributes(index: string, sortableAttributes: string[] | null): Promise<EnqueuedTask> {
  return client().index(index).updateSortableAttributes(sortableAttributes)
}

async function resetSortableAttributes(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetSortableAttributes()
}

async function getSortableAttributes(index: string): Promise<string[]> {
  return client().index(index).getSortableAttributes()
}

async function updateDisplayedAttributes(index: string, displayedAttributes: string[] | null): Promise<EnqueuedTask> {
  return client().index(index).updateDisplayedAttributes(displayedAttributes)
}

async function getDisplayedAttributes(index: string): Promise<string[]> {
  return client().index(index).getDisplayedAttributes()
}

async function resetDisplayedAttributes(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetDisplayedAttributes()
}

async function getSettings(index: string): Promise<Settings> {
  return client().index(index).getSettings()
}

async function updateSettings(index: string, settings: Settings): Promise<EnqueuedTask> {
  return client().index(index).updateSettings(settings)
}

async function resetSettings(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetSettings()
}

async function getPagination(index: string): Promise<PaginationSettings> {
  return client().index(index).getPagination()
}

async function updatePagination(index: string, pagination: PaginationSettings): Promise<EnqueuedTask> {
  return client().index(index).updatePagination(pagination)
}

async function resetPagination(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetPagination()
}

async function getSynonyms(index: string): Promise<Synonyms> {
  return client().index(index).getSynonyms()
}

async function updateSynonyms(index: string, synonyms: Synonyms): Promise<EnqueuedTask> {
  return client().index(index).updateSynonyms(synonyms)
}

async function resetSynonyms(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetSynonyms()
}

async function getRankingRules(index: string): Promise<string[]> {
  return client().index(index).getRankingRules()
}

async function updateRankingRules(index: string, rankingRules: string[] | null): Promise<EnqueuedTask> {
  return client().index(index).updateRankingRules(rankingRules)
}

async function resetRankingRules(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetRankingRules()
}

async function getDistinctAttribute(index: string): Promise<string | null> {
  return client().index(index).getDistinctAttribute()
}

async function updateDistinctAttribute(index: string, distinctAttribute: string | null): Promise<EnqueuedTask> {
  return client().index(index).updateDistinctAttribute(distinctAttribute)
}

async function resetDistinctAttribute(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetDistinctAttribute()
}

async function getFaceting(index: string): Promise<Faceting> {
  return client().index(index).getFaceting()
}

async function updateFaceting(index: string, faceting: Faceting): Promise<EnqueuedTask> {
  return client().index(index).updateFaceting(faceting)
}

async function resetFaceting(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetFaceting()
}

async function getTypoTolerance(index: string): Promise<TypoTolerance> {
  return client().index(index).getTypoTolerance()
}

async function updateTypoTolerance(index: string, typoTolerance: TypoTolerance | null): Promise<EnqueuedTask> {
  return client().index(index).updateTypoTolerance(typoTolerance)
}

async function resetTypoTolerance(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetTypoTolerance()
}

async function getDictionary(index: string): Promise<Dictionary> {
  return client().index(index).getDictionary()
}

async function updateDictionary(index: string, dictionary: Dictionary | null): Promise<EnqueuedTask> {
  return client().index(index).updateDictionary(dictionary)
}

async function resetDictionary(index: string): Promise<EnqueuedTask> {
  return client().index(index).resetDictionary()
}

function quote(value: unknown): string {
  // Backslashes first: escaping only the quote let a value ending in a
  // backslash turn the closing quote into a literal and run on into the next clause.
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

/**
 * The contract's filter as a Meilisearch `filter`.
 *
 * A string or an array is already Meilisearch syntax and goes through as it
 * is. It used to be fed to the object converter regardless, which walks a
 * string's indices - so `.where("status = 'published'")` threw "Refusing to
 * build filter with unsafe field name: 0".
 *
 * An object is `{ field: value }`: field names are checked against
 * {@link SAFE_FILTER_FIELD} and values are quoted, so it is safe to build from
 * input. An array value means any of them (`IN`), and null means `IS NULL`.
 */
function convertToFilter(filter: SearchFilter | undefined): string | Array<string | string[]> | undefined {
  if (filter == null || filter === '')
    return undefined
  if (typeof filter === 'string' || Array.isArray(filter))
    return filter
  if (!isObjectFilter(filter))
    throw new TypeError(`[search/meilisearch] Unsupported filter: ${JSON.stringify(filter)}`)

  const clauses: string[] = []
  for (const [field, value] of Object.entries(filter)) {
    assertSafeField('meilisearch', field)
    if (value === undefined)
      continue
    if (value === null)
      clauses.push(`${field} IS NULL`)
    else if (Array.isArray(value))
      clauses.push(`${field} IN [${value.map(quote).join(', ')}]`)
    else
      clauses.push(`${field} = ${quote(value)}`)
  }

  return clauses.length > 0 ? clauses : undefined
}

const noAliases = 'Meilisearch has no aliases: build a new index and swap it in with `swapIndexes` (POST /swap-indexes).'

const streamHint = 'Use addDocuments in batches; the streamed import is implemented for Typesense.'

const noCuration = 'Meilisearch has no pinned results: use ranking rules or a custom sort.'
const noPresets = 'Meilisearch has no stored search presets: pass the parameters per search.'

const meilisearch: SearchEngineDriver = {
  client,
  resetClient,
  capabilities: {
    aliases: false,
    curation: false,
    presets: false,
    streamingImport: false,
    keys: { manage: true, scoped: true },
    multiSearch: { union: true, isolatedErrors: false },
    geo: { radius: true, box: true, sort: true, precision: false },
  },
  search,
  multiSearch,

  health,
  metrics,

  upsertAlias: async () => unsupportedFeature('meilisearch', 'Index aliases', noAliases),
  getAlias: async () => unsupportedFeature('meilisearch', 'Index aliases', noAliases),
  listAliases: async () => unsupportedFeature('meilisearch', 'Index aliases', noAliases),
  deleteAlias: async () => unsupportedFeature('meilisearch', 'Index aliases', noAliases),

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
  importDocuments: async () => unsupportedFeature('meilisearch', 'A streamed import', streamHint),
  updateDocument,
  updateDocuments,
  deleteDocument,
  deleteDocuments,
  deleteAllDocuments,
  getDocument,

  getFilterableAttributes,
  updateFilterableAttributes,
  resetFilterableAttributes,

  updateDisplayedAttributes,
  resetDisplayedAttributes,
  getDisplayedAttributes,

  updateSearchableAttributes,
  resetSearchableAttributes,
  getSearchableAttributes,

  updateSortableAttributes,
  resetSortableAttributes,
  getSortableAttributes,

  getSettings,
  updateSettings,
  resetSettings,

  getPagination,
  updatePagination,
  resetPagination,

  getSynonyms,
  updateSynonyms,
  resetSynonyms,

  listCurations: async () => unsupportedFeature('meilisearch', 'Curation (pinned and hidden results)', noCuration),
  upsertCuration: async () => unsupportedFeature('meilisearch', 'Curation (pinned and hidden results)', noCuration),
  deleteCuration: async () => unsupportedFeature('meilisearch', 'Curation (pinned and hidden results)', noCuration),
  upsertPreset: async () => unsupportedFeature('meilisearch', 'Search presets', noPresets),
  getPreset: async () => unsupportedFeature('meilisearch', 'Search presets', noPresets),
  listPresets: async () => unsupportedFeature('meilisearch', 'Search presets', noPresets),
  deletePreset: async () => unsupportedFeature('meilisearch', 'Search presets', noPresets),

  getRankingRules,
  updateRankingRules,
  resetRankingRules,

  getDistinctAttribute,
  updateDistinctAttribute,
  resetDistinctAttribute,

  getFaceting,
  updateFaceting,
  resetFaceting,

  getTypoTolerance,
  updateTypoTolerance,
  resetTypoTolerance,

  getDictionary,
  updateDictionary,
  resetDictionary,
}

export default meilisearch
