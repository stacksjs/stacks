/**
 * Algolia Search Driver
 *
 * Two layers. The named exports (`search`, `saveObjects`, `setSettings`, ...)
 * are thin wrappers over Algolia's REST API in Algolia's own terms - 0-based
 * pages, `objectID`, `attributesForFaceting`. The default export is the
 * `SearchEngineDriver` built on them, which is what `useSearchEngine()` hands
 * out when `config/search-engine.ts` selects Algolia, and which speaks the same
 * contract as every other driver.
 */

import type {
  CreateIndexOptions,
  ScopedSearchKeyOptions,
  SearchKey,
  SearchKeyInfo,
  SearchKeyOptions,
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
import type { ResolvedGeo } from '../params'
import type {
  Dictionary,
  DocumentOptions,
  EnqueuedTask,
  Faceting,
  Index,
  IndexesResults,
  IndexOptions,
  PaginationSettings,
  Settings,
  Synonyms,
  TypoTolerance,
} from 'meilisearch'
import { createHmac } from 'node:crypto'
import { searchEngine } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { assertSafeField, DEFAULT_SEARCH_LIMIT, isObjectFilter, resolveSearchParams, sortToList } from '../params'
import { unsupportedFeature } from '../errors'
import { guardedHealth } from '../health'

export interface AlgoliaConfig {
  appId: string
  apiKey: string
  searchOnlyApiKey?: string
}

export interface AlgoliaSearchParams {
  query?: string
  page?: number
  hitsPerPage?: number
  filters?: string
  facets?: string[]
  attributesToRetrieve?: string[]
  attributesToHighlight?: string[]
  attributesToSnippet?: string[]
  sortBy?: string
}

export interface AlgoliaHit {
  objectID: string
  [key: string]: unknown
}

export interface AlgoliaSearchResponse {
  hits: AlgoliaHit[]
  nbHits: number
  page: number
  nbPages: number
  hitsPerPage: number
  processingTimeMS: number
  query: string
  params: string
  facets?: Record<string, Record<string, number>>
}

export interface AlgoliaIndexSettings {
  searchableAttributes?: string[]
  attributesForFaceting?: string[]
  unretrievableAttributes?: string[]
  attributesToRetrieve?: string[]
  ranking?: string[]
  customRanking?: string[]
  replicas?: string[]
  maxValuesPerFacet?: number
  sortFacetValuesBy?: 'count' | 'alpha'
  attributesToHighlight?: string[]
  attributesToSnippet?: string[]
  highlightPreTag?: string
  highlightPostTag?: string
  snippetEllipsisText?: string
  restrictHighlightAndSnippetArrays?: boolean
  minWordSizefor1Typo?: number
  minWordSizefor2Typos?: number
  typoTolerance?: boolean | 'min' | 'strict'
  allowTyposOnNumericTokens?: boolean
  disableTypoToleranceOnAttributes?: string[]
  disableTypoToleranceOnWords?: string[]
  ignorePlurals?: boolean | string[]
  removeStopWords?: boolean | string[]
  separatorsToIndex?: string
  queryType?: 'prefixLast' | 'prefixAll' | 'prefixNone'
  removeWordsIfNoResults?: 'none' | 'lastWords' | 'firstWords' | 'allOptional'
  advancedSyntax?: boolean
  optionalWords?: string[]
  disablePrefixOnAttributes?: string[]
  disableExactOnAttributes?: string[]
  exactOnSingleWordQuery?: 'attribute' | 'none' | 'word'
  alternativesAsExact?: Array<'ignorePlurals' | 'singleWordSynonym' | 'multiWordsSynonym'>
  numericAttributesForFiltering?: string[]
  allowCompressionOfIntegerArray?: boolean
  attributeForDistinct?: string
  distinct?: boolean | number
  replaceSynonymsInHighlight?: boolean
  minProximity?: number
  responseFields?: string[]
  maxFacetHits?: number
  paginationLimitedTo?: number
}

export interface AlgoliaTask {
  taskID: number
  objectID?: string
  objectIDs?: string[]
  createdAt?: string
  updatedAt?: string
}

let config: AlgoliaConfig | null = null

function getConfig(): AlgoliaConfig {
  if (!config) {
    const appId = searchEngine.algolia?.appId || process.env.ALGOLIA_APP_ID || ''
    const apiKey = searchEngine.algolia?.apiKey || process.env.ALGOLIA_API_KEY || ''

    if (!appId || !apiKey) {
      log.error('Algolia credentials not configured. Set ALGOLIA_APP_ID and ALGOLIA_API_KEY.')
      throw new Error('Algolia credentials not configured. Set ALGOLIA_APP_ID and ALGOLIA_API_KEY.')
    }

    config = { appId, apiKey }
  }

  return config
}

function getBaseUrl(): string {
  const { appId } = getConfig()
  return `https://${appId}.algolia.net`
}

function getHeaders(): Record<string, string> {
  const { appId, apiKey } = getConfig()
  return {
    'X-Algolia-Application-Id': appId,
    'X-Algolia-API-Key': apiKey,
    'Content-Type': 'application/json',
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
  body?: unknown,
  init: { signal?: AbortSignal } = {},
): Promise<T> {
  const response = await fetch(`${getBaseUrl()}${path}`, {
    method,
    headers: getHeaders(),
    body: body ? JSON.stringify(body) : undefined,
    signal: withDefaultTimeout(init.signal),
  })

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: response.statusText }))
    throw new AlgoliaRequestError(response.status, error.message || response.statusText)
  }

  return response.json() as Promise<T>
}

export class AlgoliaRequestError extends Error {
  constructor(public status: number, message: string) {
    super(`Algolia API error: ${message}`)
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof AlgoliaRequestError && error.status === 404
}

/**
 * Configure Algolia client
 */
export function configure(options: AlgoliaConfig): void {
  config = options
}

function indexPath(indexName: string): string {
  return `/1/indexes/${encodeURIComponent(indexName)}`
}

/**
 * Search an index
 */
export async function search(
  indexName: string,
  params: AlgoliaSearchParams = {},
): Promise<AlgoliaSearchResponse> {
  return request<AlgoliaSearchResponse>('POST', `${indexPath(indexName)}/query`, {
    query: params.query || '',
    page: params.page || 0,
    hitsPerPage: params.hitsPerPage || 20,
    filters: params.filters,
    facets: params.facets,
    attributesToRetrieve: params.attributesToRetrieve,
    attributesToHighlight: params.attributesToHighlight,
    attributesToSnippet: params.attributesToSnippet,
  })
}

/**
 * Multi-index search
 */
export async function multiSearch(
  queries: Array<{ indexName: string, params?: AlgoliaSearchParams }>,
): Promise<{ results: AlgoliaSearchResponse[] }> {
  return request('POST', '/1/indexes/*/queries', {
    requests: queries.map(q => ({
      indexName: q.indexName,
      params: encodeParams({ query: '', page: 0, hitsPerPage: 20, ...q.params }),
    })),
  })
}

/**
 * Add or update a single object
 */
export async function saveObject(
  indexName: string,
  object: Record<string, unknown>,
  objectID?: string,
): Promise<AlgoliaTask> {
  if (objectID) {
    return request('PUT', `${indexPath(indexName)}/${encodeURIComponent(objectID)}`, object)
  }

  return request('POST', indexPath(indexName), object)
}

/**
 * Add or update multiple objects
 */
export async function saveObjects(
  indexName: string,
  objects: Array<Record<string, unknown>>,
): Promise<AlgoliaTask> {
  return request('POST', `${indexPath(indexName)}/batch`, {
    requests: objects.map(obj => ({
      action: obj.objectID ? 'updateObject' : 'addObject',
      body: obj,
    })),
  })
}

/**
 * Partially update an object
 */
export async function partialUpdateObject(
  indexName: string,
  objectID: string,
  attributes: Record<string, unknown>,
  createIfNotExists = true,
): Promise<AlgoliaTask> {
  return request(
    'POST',
    `${indexPath(indexName)}/${encodeURIComponent(objectID)}/partial${createIfNotExists ? '' : '?createIfNotExists=false'}`,
    attributes,
  )
}

/**
 * Delete an object
 */
export async function deleteObject(
  indexName: string,
  objectID: string,
): Promise<AlgoliaTask> {
  return request('DELETE', `${indexPath(indexName)}/${encodeURIComponent(objectID)}`)
}

/**
 * Delete multiple objects
 */
export async function deleteObjects(
  indexName: string,
  objectIDs: string[],
): Promise<AlgoliaTask> {
  return request('POST', `${indexPath(indexName)}/batch`, {
    requests: objectIDs.map(objectID => ({
      action: 'deleteObject',
      body: { objectID },
    })),
  })
}

/**
 * Delete objects matching a filter
 */
export async function deleteBy(
  indexName: string,
  filters: string,
): Promise<AlgoliaTask> {
  return request('POST', `${indexPath(indexName)}/deleteByQuery`, { filters })
}

/**
 * Get an object by ID
 */
export async function getObject(
  indexName: string,
  objectID: string,
  attributesToRetrieve?: string[],
): Promise<AlgoliaHit> {
  const params = attributesToRetrieve
    ? `?attributesToRetrieve=${encodeURIComponent(attributesToRetrieve.join(','))}`
    : ''
  return request('GET', `${indexPath(indexName)}/${encodeURIComponent(objectID)}${params}`)
}

/**
 * Get multiple objects by IDs
 */
export async function getObjects(
  indexName: string,
  objectIDs: string[],
  attributesToRetrieve?: string[],
): Promise<{ results: AlgoliaHit[] }> {
  return request('POST', '/1/indexes/*/objects', {
    requests: objectIDs.map(objectID => ({
      indexName,
      objectID,
      attributesToRetrieve,
    })),
  })
}

/**
 * Clear all objects from an index
 */
export async function clearObjects(indexName: string): Promise<AlgoliaTask> {
  return request('POST', `${indexPath(indexName)}/clear`)
}

/**
 * Get index settings
 */
export async function getSettings(indexName: string): Promise<AlgoliaIndexSettings> {
  return request('GET', `${indexPath(indexName)}/settings`)
}

/**
 * Update index settings
 */
export async function setSettings(
  indexName: string,
  settings: AlgoliaIndexSettings,
  forwardToReplicas = false,
): Promise<AlgoliaTask> {
  return request(
    'PUT',
    `${indexPath(indexName)}/settings${forwardToReplicas ? '?forwardToReplicas=true' : ''}`,
    settings,
  )
}

/**
 * List all indices
 */
export async function listIndices(): Promise<{
  items: Array<{
    name: string
    createdAt: string
    updatedAt: string
    entries: number
    dataSize: number
    fileSize: number
    lastBuildTimeS: number
    numberOfPendingTasks: number
    pendingTask: boolean
    primary?: string
    replicas?: string[]
  }>
}> {
  return request('GET', '/1/indexes')
}

/**
 * Copy an index
 */
export async function copyIndex(
  srcIndexName: string,
  dstIndexName: string,
  scope?: Array<'settings' | 'synonyms' | 'rules'>,
): Promise<AlgoliaTask> {
  return request('POST', `${indexPath(srcIndexName)}/operation`, {
    operation: 'copy',
    destination: dstIndexName,
    scope,
  })
}

/**
 * Move an index
 */
export async function moveIndex(
  srcIndexName: string,
  dstIndexName: string,
): Promise<AlgoliaTask> {
  return request('POST', `${indexPath(srcIndexName)}/operation`, {
    operation: 'move',
    destination: dstIndexName,
  })
}

/**
 * Delete an index
 */
export async function deleteIndex(indexName: string): Promise<AlgoliaTask> {
  return request('DELETE', indexPath(indexName))
}

/**
 * Check if an index exists
 */
export async function indexExists(indexName: string): Promise<boolean> {
  try {
    await request('GET', `${indexPath(indexName)}/settings`)
    return true
  }
  catch (error) {
    if (isNotFound(error))
      return false

    throw error
  }
}

/**
 * Wait for a task to complete
 */
export async function waitTask(
  indexName: string,
  taskID: number,
  timeoutMs = 10000,
  intervalMs = 100,
): Promise<{ status: 'published' | 'notPublished' }> {
  const startTime = Date.now()

  while (Date.now() - startTime < timeoutMs) {
    const response = await request<{ status: 'published' | 'notPublished' }>(
      'GET',
      `${indexPath(indexName)}/task/${encodeURIComponent(String(taskID))}`,
    )

    if (response.status === 'published') {
      return response
    }

    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }

  throw new Error(`Task ${taskID} timed out after ${timeoutMs}ms`)
}

/**
 * Add a synonym
 */
export async function saveSynonym(
  indexName: string,
  synonym: {
    objectID: string
    type: 'synonym' | 'oneWaySynonym' | 'altCorrection1' | 'altCorrection2' | 'placeholder'
    synonyms?: string[]
    input?: string
    word?: string
    corrections?: string[]
    placeholder?: string
    replacements?: string[]
  },
  forwardToReplicas = false,
): Promise<AlgoliaTask> {
  return request(
    'PUT',
    `${indexPath(indexName)}/synonyms/${encodeURIComponent(synonym.objectID)}${forwardToReplicas ? '?forwardToReplicas=true' : ''}`,
    synonym,
  )
}

/**
 * Search synonyms
 */
export async function searchSynonyms(
  indexName: string,
  query = '',
  type?: string,
  page = 0,
  hitsPerPage = 20,
): Promise<{ hits: Record<string, unknown>[], nbHits: number }> {
  return request('POST', `${indexPath(indexName)}/synonyms/search`, {
    query,
    type,
    page,
    hitsPerPage,
  })
}

/**
 * Clear all synonyms
 */
export async function clearSynonyms(
  indexName: string,
  forwardToReplicas = false,
): Promise<AlgoliaTask> {
  return request(
    'POST',
    `${indexPath(indexName)}/synonyms/clear${forwardToReplicas ? '?forwardToReplicas=true' : ''}`,
  )
}

/**
 * Add a rule
 */
export async function saveRule(
  indexName: string,
  rule: {
    objectID: string
    conditions?: Array<{
      pattern?: string
      anchoring?: 'is' | 'startsWith' | 'endsWith' | 'contains'
      context?: string
    }>
    consequence: {
      params?: Record<string, unknown>
      promote?: Array<{ objectID: string, position: number }>
      hide?: Array<{ objectID: string }>
      userData?: Record<string, unknown>
    }
    description?: string
    enabled?: boolean
    validity?: Array<{ from: number, until: number }>
  },
  forwardToReplicas = false,
): Promise<AlgoliaTask> {
  return request(
    'PUT',
    `${indexPath(indexName)}/rules/${encodeURIComponent(rule.objectID)}${forwardToReplicas ? '?forwardToReplicas=true' : ''}`,
    rule,
  )
}

/**
 * Search rules
 */
export async function searchRules(
  indexName: string,
  query = '',
  anchoring?: string,
  context?: string,
  page = 0,
  hitsPerPage = 20,
): Promise<{ hits: Record<string, unknown>[], nbHits: number }> {
  return request('POST', `${indexPath(indexName)}/rules/search`, {
    query,
    anchoring,
    context,
    page,
    hitsPerPage,
  })
}

/**
 * Clear all rules
 */
export async function clearRules(
  indexName: string,
  forwardToReplicas = false,
): Promise<AlgoliaTask> {
  return request(
    'POST',
    `${indexPath(indexName)}/rules/clear${forwardToReplicas ? '?forwardToReplicas=true' : ''}`,
  )
}

/**
 * Browse all records in an index
 */
export async function* browse(
  indexName: string,
  params: AlgoliaSearchParams = {},
): AsyncGenerator<AlgoliaHit> {
  let cursor: string | undefined

  do {
    const response = await request<AlgoliaSearchResponse & { cursor?: string }>(
      'POST',
      `${indexPath(indexName)}/browse`,
      {
        ...params,
        cursor,
      },
    )

    for (const hit of response.hits) {
      yield hit
    }

    cursor = response.cursor
  } while (cursor)
}

export interface AlgoliaRestClient {
  configure: typeof configure
  search: typeof search
  multiSearch: typeof multiSearch
  saveObject: typeof saveObject
  saveObjects: typeof saveObjects
  partialUpdateObject: typeof partialUpdateObject
  deleteObject: typeof deleteObject
  deleteObjects: typeof deleteObjects
  deleteBy: typeof deleteBy
  getObject: typeof getObject
  getObjects: typeof getObjects
  clearObjects: typeof clearObjects
  getSettings: typeof getSettings
  setSettings: typeof setSettings
  listIndices: typeof listIndices
  copyIndex: typeof copyIndex
  moveIndex: typeof moveIndex
  deleteIndex: typeof deleteIndex
  indexExists: typeof indexExists
  waitTask: typeof waitTask
  saveSynonym: typeof saveSynonym
  searchSynonyms: typeof searchSynonyms
  clearSynonyms: typeof clearSynonyms
  saveRule: typeof saveRule
  searchRules: typeof searchRules
  clearRules: typeof clearRules
  browse: typeof browse
}

/**
 * The raw REST wrappers, in Algolia's own terms. The driver is the default
 * export.
 */
export const algolia: AlgoliaRestClient = {
  configure,
  search,
  multiSearch,
  saveObject,
  saveObjects,
  partialUpdateObject,
  deleteObject,
  deleteObjects,
  deleteBy,
  getObject,
  getObjects,
  clearObjects,
  getSettings,
  setSettings,
  listIndices,
  copyIndex,
  moveIndex,
  deleteIndex,
  indexExists,
  waitTask,
  saveSynonym,
  searchSynonyms,
  clearSynonyms,
  saveRule,
  searchRules,
  clearRules,
  browse,
}

/* -------------------------------------------------------------------------- */
/*  SearchEngineDriver                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The default export used to be the object above, cast to `SearchEngineDriver`
 * where the driver is bound. It had none of `addDocument`, `addDocuments`,
 * `updateSettings`, `deleteDocument`, `getIndex` and most of the rest, so with
 * Algolia selected every model save failed with "has no method" and nothing was
 * ever indexed - and the cast kept `tsc` from saying so. What follows is that
 * contract, typed against the interface so a missing member is a compile error.
 */

function unsupported(feature: string, hint: string): never {
  return unsupportedFeature('algolia', feature, hint)
}

function toTask(indexUid: string, type: string, task?: Partial<AlgoliaTask>): EnqueuedTask {
  return {
    taskUid: Number(task?.taskID ?? 0),
    indexUid,
    status: 'enqueued',
    type,
    enqueuedAt: task?.createdAt ?? task?.updatedAt ?? new Date().toISOString(),
  } as unknown as EnqueuedTask
}

const BATCH_SIZE = 1000

/** Documents carry `id`; Algolia keys them by `objectID`. */
function withObjectId(doc: Record<string, unknown>): Record<string, unknown> {
  const id = doc.objectID ?? doc.id
  return id == null ? { ...doc } : { ...doc, objectID: String(id) }
}

async function batch(
  indexName: string,
  requests: Array<{ action: string, body: Record<string, unknown> }>,
): Promise<AlgoliaTask | undefined> {
  let last: AlgoliaTask | undefined
  for (let i = 0; i < requests.length; i += BATCH_SIZE)
    last = await request<AlgoliaTask>('POST', `${indexPath(indexName)}/batch`, { requests: requests.slice(i, i + BATCH_SIZE) })
  return last
}

function quoteValue(value: unknown): string {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function filterClause(field: string, value: unknown): string {
  if (typeof value === 'number')
    return `${field} = ${value}`
  if (typeof value === 'boolean')
    return `${field}:${value}`

  return `${field}:${quoteValue(value)}`
}

/**
 * The contract's filter as an Algolia `filters` string.
 *
 * A string is Algolia syntax and goes through. An array is clauses that must
 * all hold, a nested array an OR group. An object is `{ field: value }`, with
 * field names checked and string values quoted; an array value means any of
 * them. Algolia has no way to filter on a missing value, so null is refused.
 */
function toAlgoliaFilters(filter: SearchFilter | undefined): string | undefined {
  if (filter == null || filter === '')
    return undefined
  if (typeof filter === 'string')
    return filter

  if (Array.isArray(filter)) {
    const clauses = filter.filter(Boolean).map(clause => Array.isArray(clause) ? `(${clause.join(' OR ')})` : `(${clause})`)
    return clauses.length > 0 ? clauses.join(' AND ') : undefined
  }

  if (!isObjectFilter(filter))
    throw new TypeError(`[search/algolia] Unsupported filter: ${JSON.stringify(filter)}`)

  const clauses: string[] = []

  for (const [field, value] of Object.entries(filter)) {
    assertSafeField('algolia', field)
    if (value === undefined)
      continue
    if (value === null)
      throw new TypeError(`[search/algolia] Algolia cannot filter on a missing value (${field}: null)`)

    clauses.push(Array.isArray(value) ? `(${value.map(v => filterClause(field, v)).join(' OR ')})` : filterClause(field, value))
  }

  return clauses.length > 0 ? clauses.join(' AND ') : undefined
}

const SEARCH_PASSTHROUGH = ['facets', 'attributesToRetrieve', 'attributesToHighlight', 'attributesToSnippet', 'restrictSearchableAttributes'] as const

/**
 * Search, in the contract's terms.
 *
 * The raw `search` above takes Algolia's 0-based `page` and `hitsPerPage`; the
 * other drivers take `limit` / `offset` or a 1-based `page`. A page-aligned
 * offset becomes Algolia's page, anything else its `offset` / `length` pair.
 */
/**
 * The geo parameters as Algolia's geo search options.
 *
 * Algolia reads coordinates from `_geoloc`, whatever field is named, ranks by
 * distance through its `geo` ranking criterion (nearest first, never
 * farthest), and searches either around a point or inside a box, not both.
 */
function algoliaGeo(geo: ResolvedGeo): Record<string, unknown> {
  if (geo.sort === 'desc')
    unsupported('A farthest-first distance sort', 'Algolia only ranks nearest first.')
  if (geo.box && geo.radiusKm)
    unsupported('A radius and a bounding box in one search', 'Algolia searches around a point or inside a box; use one.')
  const options: Record<string, unknown> = {}

  if (geo.box) {
    const [south, west, north, east] = geo.box
    options.insideBoundingBox = [[north, east, south, west]]
  }
  else if (geo.near) {
    options.aroundLatLng = `${geo.near.lat}, ${geo.near.lng}`
    options.aroundRadius = geo.radiusKm ? Math.round(geo.radiusKm * 1000) : 'all'
  }

  if (geo.precisionKm)
    options.aroundPrecision = Math.round(geo.precisionKm * 1000)
  if (geo.sort)
    options.getRankingInfo = true
  return options
}

/** A contract search as an Algolia query body. */
function algoliaSearchRequest(params: SearchEngineSearchParams): { body: Record<string, unknown>, query: string, limit: number, offset: number, geo?: ResolvedGeo } {
  const { query, limit, offset, filter, sort, geo } = resolveSearchParams(params, searchEngine.perPage ?? DEFAULT_SEARCH_LIMIT)

  if (sortToList('algolia', sort).length > 0)
    unsupported('Sorting at query time', 'Algolia sorts through replica indices: create a replica ranked by the attribute (e.g. `products_price_asc`) and search that index instead.')

  const body: Record<string, unknown> = { query }

  if (limit > 0 && offset % limit === 0) {
    body.page = offset / limit
    body.hitsPerPage = limit
  }
  else {
    body.offset = offset
    body.length = limit
  }

  const rawFilters = typeof params.filters === 'string' && params.filters.trim() !== '' ? params.filters.trim() : undefined
  const structuredFilters = toAlgoliaFilters(filter)
  const filters = rawFilters && structuredFilters
    ? `(${rawFilters}) AND (${structuredFilters})`
    : (rawFilters || structuredFilters)
  if (filters)
    body.filters = filters

  for (const key of SEARCH_PASSTHROUGH) {
    if (params[key] !== undefined)
      body[key] = params[key]
  }

  if (geo)
    Object.assign(body, algoliaGeo(geo))

  return { body, query, limit, offset, geo }
}

function toSearchResponse(result: AlgoliaSearchResponse, query: string, limit: number, offset: number, geo: ResolvedGeo | undefined): SearchEngineSearchResponse {
  const hits = (result.hits ?? []).map((hit) => {
    const distance = (hit as { _rankingInfo?: { geoDistance?: number } })._rankingInfo?.geoDistance
    return geo?.sort && typeof distance === 'number' ? { ...hit, _meta: { geoDistanceMeters: { [geo.field]: distance } } } : hit
  })

  return {
    hits,
    query: result.query ?? query,
    processingTimeMs: result.processingTimeMS ?? 0,
    limit,
    offset,
    estimatedTotalHits: result.nbHits ?? result.hits?.length ?? 0,
    ...(result.facets ? { facetDistribution: result.facets } : {}),
  } as SearchEngineSearchResponse
}

async function driverSearch<T extends object = Record<string, unknown>>(index: string, params: SearchEngineSearchParams = {}): Promise<SearchEngineSearchResponse<T>> {
  const { body, query, limit, offset, geo } = algoliaSearchRequest(params)
  const result = await request<AlgoliaSearchResponse>('POST', `${indexPath(index)}/query`, body)
  return toSearchResponse(result, query, limit, offset, geo) as SearchEngineSearchResponse<T>
}

/** Algolia's multi-query `params` string: scalars as text, the rest as JSON. */
function encodeParams(body: Record<string, unknown>): string {
  const params = new URLSearchParams()

  for (const [key, value] of Object.entries(body)) {
    if (value === undefined) continue

    params.set(key, typeof value === 'string' ? value : JSON.stringify(value))
  }

  return params.toString()
}

/**
 * The contract's multi-search, through Algolia's multi-index `queries` endpoint.
 *
 * Algolia fails the whole request when one query is invalid, so a failure is
 * reported on every entry (`capabilities.multiSearch.isolatedErrors` is
 * false), and it has no merged ranking across indices, so `union` throws.
 */
async function driverMultiSearch(
  searches: SearchEngineMultiSearchQuery[],
  common: SearchEngineSearchParams = {},
  options: SearchEngineMultiSearchOptions = {},
): Promise<SearchEngineMultiSearchResponse> {
  if (options.union)
    unsupported('A merged (union) multi-search', 'Algolia ranks each index separately; merge the result lists yourself.')
  if (!Array.isArray(searches) || searches.length === 0)
    throw new TypeError('[search/algolia] multiSearch needs at least one search')

  const built = searches.map(({ index, ...params }) => ({ index, ...algoliaSearchRequest({ ...common, ...params }) }))

  try {
    const { results } = await request<{ results: AlgoliaSearchResponse[] }>('POST', '/1/indexes/*/queries', {
      requests: built.map(b => ({ indexName: b.index, params: encodeParams(b.body) })),
    }, { signal: options.signal })
    return { results: built.map((b, i) => ({ ...toSearchResponse(results[i]!, b.query, b.limit, b.offset, b.geo), index: b.index })) }
  }
  catch (error) {
    if (!(error instanceof AlgoliaRequestError)) throw error

    return { results: built.map(b => ({ index: b.index, error: { message: error.message, status: error.status } })) }
  }
}

/* Operations. Algolia is hosted: it reports no memory or disk. */

/** A cheap authenticated call (one page of the index list): it answers when the app and key work. */
async function driverHealth(options: { timeoutMs?: number } = {}): Promise<SearchEngineHealth> {
  return guardedHealth(options.timeoutMs, async (signal) => {
    await request('GET', '/1/indexes?page=0&hitsPerPage=1', undefined, { signal })
    return { ok: true }
  })
}

async function driverMetrics(): Promise<SearchEngineMetrics> {
  const result = await request<{ items?: Array<{ name: string, entries?: number, dataSize?: number }> }>('GET', '/1/indexes')
  const indexes = (result.items ?? []).map(item => ({ name: item.name, documents: Number(item.entries ?? 0) }))
  return {
    documents: indexes.reduce((sum, index) => sum + index.documents, 0),
    indexes,
    raw: result,
  }
}

/* Keys. In Algolia a key is its own id. */

interface AlgoliaKey {
  value?: string
  acl?: string[]
  indexes?: string[]
  description?: string
  validity?: number
  createdAt?: number
}

function algoliaKeyInfo(key: AlgoliaKey, id: string): SearchKeyInfo {
  const info: SearchKeyInfo = { id, actions: key.acl ?? [], indexes: key.indexes ?? [], prefix: id.slice(0, 4) }
  if (key.description) info.description = key.description
  if (key.validity && key.createdAt) info.expiresAt = new Date((key.createdAt + key.validity) * 1000)
  return info
}

function validitySeconds(expiresAt: Date): number {
  const seconds = Math.floor((expiresAt.getTime() - Date.now()) / 1000)
  if (!Number.isFinite(seconds) || seconds < 1)
    throw new TypeError('[search/algolia] `expiresAt` must be a Date in the future')

  return seconds
}

async function driverCreateSearchKey(options: SearchKeyOptions): Promise<SearchKey> {
  if (!Array.isArray(options?.indexes) || options.indexes.length === 0)
    throw new TypeError('[search/algolia] createSearchKey needs the `indexes` the key may search')

  const body: Record<string, unknown> = {
    acl: options.actions ?? ['search'],
    indexes: options.indexes,
    description: options.description ?? 'Search-only key',
  }
  if (options.expiresAt) body.validity = validitySeconds(options.expiresAt)
  const { key } = await request<{ key: string }>('POST', '/1/keys', body)
  return {
    id: key,
    value: key,
    actions: body.acl as string[],
    indexes: options.indexes,
    description: body.description as string,
    prefix: key.slice(0, 4),
    ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
  }
}

/**
 * A secured API key: the restrictions as query parameters, signed with
 * HMAC-SHA256 under the search-only parent, all base64-encoded. Algolia
 * applies `filters` to every search and refuses the key after `validUntil`.
 */
export function deriveSecuredApiKey(parentKey: string, restrictions: Record<string, string>): string {
  const query = new URLSearchParams(restrictions).toString()
  const signature = createHmac('sha256', parentKey).update(query).digest('hex')
  return Buffer.from(`${signature}${query}`).toString('base64')
}

async function driverCreateScopedSearchKey(parentKey: string, options: ScopedSearchKeyOptions = {}): Promise<string> {
  if (typeof parentKey !== 'string' || parentKey === '')
    throw new TypeError('[search/algolia] createScopedSearchKey needs the search-only parent key')

  if (options.limitMultiSearches !== undefined)
    unsupported('`limitMultiSearches` on a secured key', 'Algolia has no such restriction.')
  const restrictions: Record<string, string> = {}
  const filters = typeof options.filter === 'string' ? options.filter : toAlgoliaFilters(options.filter)
  if (filters) restrictions.filters = filters
  if (options.expiresAt) restrictions.validUntil = String(Math.floor(options.expiresAt.getTime() / 1000))
  if (options.indexes?.length) restrictions.restrictIndices = options.indexes.join(',')
  return deriveSecuredApiKey(parentKey, restrictions)
}

async function driverListSearchKeys(): Promise<SearchKeyInfo[]> {
  const { keys } = await request<{ keys?: AlgoliaKey[] }>('GET', '/1/keys')
  return (keys ?? []).map(key => algoliaKeyInfo(key, key.value ?? ''))
}

async function driverRevokeSearchKey(id: string): Promise<void> {
  await request('DELETE', `/1/keys/${encodeURIComponent(id)}`)
}

/* Settings: Meilisearch-shaped in, Algolia-shaped out, and back. */

/** `filterOnly(brand)`, `searchable(brand)`, `unordered(name)` -> the attribute name. */
function stripModifier(attribute: string): string {
  const match = /^\w+\((.+)\)$/.exec(attribute)
  return match ? match[1]! : attribute
}

function attributeList(list: Settings['filterableAttributes'] | Settings['searchableAttributes']): string[] | null {
  if (list == null)
    return null

  return list.flatMap(entry => typeof entry === 'string' ? [entry] : entry.attributePatterns)
}

/** Meilisearch's `['*']` is "every attribute", which Algolia spells as unset. */
function allOrList(list: string[] | null | undefined): string[] | null {
  if (list == null || list.length === 0 || (list.length === 1 && list[0] === '*'))
    return null

  return list
}

function toAlgoliaRanking(rules: string[]): string[] {
  return rules.flatMap((rule) => {
    const custom = /^([\w.]+):(asc|desc)$/.exec(rule)
    if (custom)
      return [`${custom[2]}(${custom[1]})`]
    if (rule === 'exactness')
      return ['exact']
    // Meilisearch's `sort` rule is where query-time sorting ranks; Algolia has
    // no query-time sort to place.
    if (rule === 'sort')
      return []

    return [rule]
  })
}

function fromAlgoliaRanking(ranking: string[]): string[] {
  return ranking.map((rule) => {
    const custom = /^(asc|desc)\(([\w.]+)\)$/.exec(rule)
    if (custom)
      return `${custom[2]}:${custom[1]}`

    return rule === 'exact' ? 'exactness' : rule
  })
}

function toAlgoliaTypoTolerance(typo: TypoTolerance): AlgoliaIndexSettings {
  if (typo == null)
    return { typoTolerance: null, minWordSizefor1Typo: null, minWordSizefor2Typos: null, disableTypoToleranceOnAttributes: null, disableTypoToleranceOnWords: null } as unknown as AlgoliaIndexSettings

  const out: Record<string, unknown> = {}
  if (typo.enabled != null) out.typoTolerance = typo.enabled
  if (typo.minWordSizeForTypos?.oneTypo != null) out.minWordSizefor1Typo = typo.minWordSizeForTypos.oneTypo
  if (typo.minWordSizeForTypos?.twoTypos != null) out.minWordSizefor2Typos = typo.minWordSizeForTypos.twoTypos
  if (typo.disableOnAttributes !== undefined) out.disableTypoToleranceOnAttributes = typo.disableOnAttributes
  if (typo.disableOnWords !== undefined) out.disableTypoToleranceOnWords = typo.disableOnWords
  if (typo.disableOnNumbers != null) out.allowTyposOnNumericTokens = !typo.disableOnNumbers
  return out as AlgoliaIndexSettings
}

/**
 * Map contract settings onto Algolia's. `null` resets an Algolia setting to its
 * default, which is what a Meilisearch `null` means too.
 *
 * `sortableAttributes` has no Algolia equivalent - sorting is a replica index -
 * and `dictionary` none either. They are skipped with a warning rather than
 * failing the whole call, because the model settings sync sends
 * `sortableAttributes` for every model that declares `sortable`, and refusing
 * those would stop the searchable and filterable lists from applying.
 */
function toAlgoliaSettings(settings: Settings): AlgoliaIndexSettings {
  const out: Record<string, unknown> = {}
  const skipped: string[] = []

  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined)
      continue

    switch (key) {
      case 'searchableAttributes':
        out.searchableAttributes = allOrList(value as string[] | null)
        break
      case 'filterableAttributes':
        out.attributesForFaceting = attributeList(value as Settings['filterableAttributes'])
        break
      case 'displayedAttributes':
        out.attributesToRetrieve = allOrList(value as string[] | null)
        break
      case 'rankingRules':
        out.ranking = value == null ? null : toAlgoliaRanking(value as string[])
        break
      case 'distinctAttribute':
        out.attributeForDistinct = value
        out.distinct = value == null ? null : true
        break
      case 'pagination':
        out.paginationLimitedTo = (value as PaginationSettings | null)?.maxTotalHits ?? null
        break
      case 'faceting': {
        const faceting = value as Faceting | null
        out.maxValuesPerFacet = faceting?.maxValuesPerFacet ?? null
        const order = faceting?.sortFacetValuesBy?.['*']
        if (order !== undefined || faceting == null)
          out.sortFacetValuesBy = order ?? null
        break
      }
      case 'typoTolerance':
        Object.assign(out, toAlgoliaTypoTolerance(value as TypoTolerance))
        break
      case 'synonyms':
        // Synonyms are their own objects in Algolia, written by updateSynonyms.
        break
      default:
        skipped.push(key)
    }
  }

  if (skipped.length > 0)
    log.warn(`[search/algolia] Skipped settings with no Algolia equivalent: ${skipped.join(', ')}. Algolia sorts through replica indices.`)

  return out as AlgoliaIndexSettings
}

function fromAlgoliaSettings(settings: AlgoliaIndexSettings): Settings {
  return {
    searchableAttributes: (settings.searchableAttributes ?? ['*']).map(stripModifier),
    filterableAttributes: (settings.attributesForFaceting ?? []).map(stripModifier),
    sortableAttributes: [],
    displayedAttributes: settings.attributesToRetrieve ?? ['*'],
    rankingRules: fromAlgoliaRanking(settings.ranking ?? []),
    distinctAttribute: settings.distinct ? (settings.attributeForDistinct ?? null) : null,
    pagination: { maxTotalHits: settings.paginationLimitedTo ?? null },
    faceting: {
      maxValuesPerFacet: settings.maxValuesPerFacet ?? null,
      ...(settings.sortFacetValuesBy ? { sortFacetValuesBy: { '*': settings.sortFacetValuesBy } } : {}),
    },
    typoTolerance: {
      enabled: settings.typoTolerance === undefined ? true : settings.typoTolerance !== false,
      minWordSizeForTypos: { oneTypo: settings.minWordSizefor1Typo ?? null, twoTypos: settings.minWordSizefor2Typos ?? null },
      disableOnAttributes: settings.disableTypoToleranceOnAttributes ?? [],
      disableOnWords: settings.disableTypoToleranceOnWords ?? [],
    },
  }
}

async function readSettings(index: string): Promise<Settings> {
  return fromAlgoliaSettings(await getSettings(index))
}

async function writeSettings(index: string, settings: Settings, type = 'settingsUpdate'): Promise<EnqueuedTask> {
  const algoliaSettings = toAlgoliaSettings(settings)
  const task = await setSettings(index, algoliaSettings)
  return toTask(index, type, task)
}

function settingAccessors<K extends keyof Settings>(key: K, reset: Settings[K]) {
  return {
    get: async (index: string): Promise<NonNullable<Settings[K]>> => (await readSettings(index))[key] as NonNullable<Settings[K]>,
    update: (index: string, value: Settings[K]): Promise<EnqueuedTask> => writeSettings(index, { [key]: value } as Settings),
    reset: (index: string): Promise<EnqueuedTask> => writeSettings(index, { [key]: reset } as Settings),
  }
}

const filterableSetting = settingAccessors('filterableAttributes', null)
const searchableSetting = settingAccessors('searchableAttributes', null)
const displayedSetting = settingAccessors('displayedAttributes', null)
const rankingSetting = settingAccessors('rankingRules', null)
const paginationSetting = settingAccessors('pagination', null as unknown as PaginationSettings)
const facetingSetting = settingAccessors('faceting', null as unknown as Faceting)
const typoSetting = settingAccessors('typoTolerance', null)

const SORTABLE_HINT = 'Algolia sorts through replica indices: create a replica ranked by the attribute and search that index instead.'
const DICTIONARY_HINT = 'Use Algolia\'s dictionaries API (stop words, plurals, compounds) from the Algolia dashboard instead.'

/**
 * Synonyms, as Meilisearch spells them: `{ word: [synonyms] }`, each a one-way
 * mapping. Algolia stores them as objects of their own; these are written as
 * one-way synonyms keyed `stacks-<word>`, replacing what was there.
 */
async function updateSynonyms(index: string, synonyms: Synonyms): Promise<EnqueuedTask> {
  if (synonyms == null)
    return resetSynonyms(index)

  const objects = Object.entries(synonyms).map(([input, list]) => ({
    objectID: `stacks-${input}`,
    type: 'oneWaySynonym',
    input,
    synonyms: list,
  }))
  const task = await request<AlgoliaTask>('POST', `${indexPath(index)}/synonyms/batch?replaceExistingSynonyms=true`, objects)
  return toTask(index, 'settingsUpdate', task)
}

async function resetSynonyms(index: string): Promise<EnqueuedTask> {
  return toTask(index, 'settingsUpdate', await clearSynonyms(index))
}

async function getSynonyms(index: string): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  let page = 0

  while (true) {
    const { hits, nbHits } = await searchSynonyms(index, '', undefined, page, 100)

    for (const hit of hits as Array<{ type: string, input?: string, synonyms?: string[] }>) {
      if (hit.type === 'oneWaySynonym' && hit.input) {
        out[hit.input] = [...(out[hit.input] ?? []), ...(hit.synonyms ?? [])]
      }
      else if (hit.type === 'synonym') {
        for (const word of hit.synonyms ?? [])
          out[word] = [...(out[word] ?? []), ...(hit.synonyms ?? []).filter(other => other !== word)]
      }
    }

    page++
    if (hits.length === 0 || page * 100 >= nbHits)
      break
  }

  return out
}

async function driverCreateIndex(name: string, options?: CreateIndexOptions): Promise<EnqueuedTask> {
  if (options?.primaryKey && options.primaryKey !== 'id' && options.primaryKey !== 'objectID')
    unsupported(`A primary key other than \`id\` (${options.primaryKey})`, 'Algolia keys every record by `objectID`, which the driver takes from `id`.')
  // Algolia creates an index on its first write; writing its settings is that write.
  return await writeSettings(name, options?.settings ?? {}, 'indexCreation')
}

async function driverGetIndex(name: string): Promise<Index<Record<string, unknown>>> {
  const { items } = await listIndices()
  const item = items.find(candidate => candidate.name === name)
  if (!item)
    throw new AlgoliaRequestError(404, `Index ${name} does not exist`)

  return { uid: item.name, primaryKey: 'objectID', createdAt: item.createdAt, updatedAt: item.updatedAt } as unknown as Index<Record<string, unknown>>
}

async function driverListIndexes(): Promise<IndexesResults<Index[]>> {
  const { items } = await listIndices()
  const results = items.map(item => ({ uid: item.name, primaryKey: 'objectID', createdAt: item.createdAt, updatedAt: item.updatedAt }))
  return { results, offset: 0, limit: results.length, total: results.length } as unknown as IndexesResults<Index[]>
}

async function driverDeleteIndex(name: string): Promise<EnqueuedTask> {
  try {
    return toTask(name, 'indexDeletion', await deleteIndex(name))
  }
  catch (error) {
    if (!isNotFound(error)) throw error

    return toTask(name, 'indexDeletion')
  }
}

async function addDocument(indexName: string, document: Record<string, unknown>): Promise<EnqueuedTask> {
  const object = withObjectId(document)
  const task = object.objectID == null
    ? await saveObject(indexName, object)
    : await saveObject(indexName, object, String(object.objectID))
  return toTask(indexName, 'documentAdditionOrUpdate', task)
}

async function addDocuments(indexName: string, documents: Record<string, unknown>[]): Promise<EnqueuedTask> {
  if (!Array.isArray(documents))
    throw new TypeError('[search/algolia] addDocuments requires an array of documents')

  const requests = documents.map((document) => {
    const body = withObjectId(document)
    return { action: body.objectID == null ? 'addObject' : 'updateObject', body }
  })

  return toTask(indexName, 'documentAdditionOrUpdate', await batch(indexName, requests))
}

/** A partial update, as Meilisearch's `updateDocuments` is: unnamed fields are kept. */
async function updateDocuments(indexName: string, documents: DocumentOptions[]): Promise<EnqueuedTask> {
  const requests = (documents as unknown as Record<string, unknown>[]).map((document) => {
    const body = withObjectId(document)
    if (body.objectID == null)
      throw new Error('[search/algolia] updateDocuments needs an `id` (or `objectID`) on every document')

    return { action: 'partialUpdateObject', body }
  })
  return toTask(indexName, 'documentAdditionOrUpdate', await batch(indexName, requests))
}

async function getDocument<T extends object = Record<string, unknown>>(
  indexName: string,
  id: number | string,
  fields?: string[] | Record<string, unknown>,
): Promise<T> {
  const list: string[] | undefined = Array.isArray(fields)
    ? fields
    : Array.isArray(fields?.fields)
      ? fields.fields as string[]
      : undefined
  return await getObject(indexName, String(id), list) as unknown as T
}

async function driverDeleteDocument(indexName: string, id: number): Promise<EnqueuedTask> {
  return toTask(indexName, 'documentDeletion', await deleteObject(indexName, String(id)))
}

async function deleteDocuments(indexName: string, filters: string | string[]): Promise<EnqueuedTask> {
  const algoliaFilters = toAlgoliaFilters(filters)
  if (!algoliaFilters)
    throw new Error(`[search/algolia] deleteDocuments on "${indexName}" needs a filter. Use deleteAllDocuments to empty the index.`)

  return toTask(indexName, 'documentDeletion', await deleteBy(indexName, algoliaFilters))
}

/** Empty the index, keeping its settings, synonyms and rules. */
async function deleteAllDocuments(indexName: string): Promise<EnqueuedTask> {
  try {
    return toTask(indexName, 'documentDeletion', await clearObjects(indexName))
  }
  catch (error) {
    if (!isNotFound(error)) throw error

    return toTask(indexName, 'documentDeletion')
  }
}

/** Every setting this driver maps, set back to Algolia's default. */
async function resetSettings(index: string): Promise<EnqueuedTask> {
  return await writeSettings(index, {
    searchableAttributes: null,
    filterableAttributes: null,
    displayedAttributes: null,
    rankingRules: null,
    distinctAttribute: null,
    pagination: null as unknown as PaginationSettings,
    faceting: null as unknown as Faceting,
    typoTolerance: null,
  })
}

const noAliases = 'Algolia has no aliases: build a temporary index and `moveIndex` it over the live one, which is atomic.'

const streamHint = 'Use addDocuments in batches; the streamed import is implemented for Typesense.'

const noCuration = 'Algolia expresses this as query rules (promote/hide); manage them in the Algolia dashboard or the rules API.'
const noPresets = 'Algolia has no stored search presets: pass the parameters per search.'

const algoliaDriver: SearchEngineDriver = {
  capabilities: {
    aliases: false,
    curation: false,
    presets: false,
    streamingImport: false,
    keys: { manage: true, scoped: true },
    multiSearch: { union: false, isolatedErrors: false },
    geo: { radius: true, box: true, sort: true, precision: true },
  },
  client: () => ({ request, configure }) as unknown as ReturnType<SearchEngineDriver['client']>,
  resetClient: () => { config = null },
  search: driverSearch,
  multiSearch: driverMultiSearch,

  health: driverHealth,
  metrics: driverMetrics,

  upsertAlias: async () => unsupported('Index aliases', noAliases),
  getAlias: async () => unsupported('Index aliases', noAliases),
  listAliases: async () => unsupported('Index aliases', noAliases),
  deleteAlias: async () => unsupported('Index aliases', noAliases),

  createSearchKey: driverCreateSearchKey,
  createScopedSearchKey: driverCreateScopedSearchKey,
  listSearchKeys: driverListSearchKeys,
  revokeSearchKey: driverRevokeSearchKey,

  createIndex: driverCreateIndex,
  getIndex: driverGetIndex,
  updateIndex: (_name: string, _options: IndexOptions) =>
    unsupported('Changing an index\'s primary key', 'Algolia keys every record by `objectID`, which the driver takes from `id`.'),
  deleteIndex: driverDeleteIndex,
  listAllIndexes: driverListIndexes,
  listAllIndices: driverListIndexes,

  addDocument,
  addDocuments,
  importDocuments: async () => unsupported('A streamed import', streamHint),
  updateDocument: (indexName, document) => updateDocuments(indexName, [document]),
  updateDocuments,
  getDocument,
  deleteDocument: driverDeleteDocument,
  deleteDocuments,
  deleteAllDocuments,

  getFilterableAttributes: async index => (await filterableSetting.get(index)).filter((a): a is string => typeof a === 'string'),
  updateFilterableAttributes: filterableSetting.update,
  resetFilterableAttributes: filterableSetting.reset,

  getSearchableAttributes: searchableSetting.get,
  updateSearchableAttributes: searchableSetting.update,
  resetSearchableAttributes: searchableSetting.reset,

  getSortableAttributes: async () => unsupported('Sortable attributes', SORTABLE_HINT),
  updateSortableAttributes: async () => unsupported('Sortable attributes', SORTABLE_HINT),
  resetSortableAttributes: async () => unsupported('Sortable attributes', SORTABLE_HINT),

  getDisplayedAttributes: displayedSetting.get,
  updateDisplayedAttributes: displayedSetting.update,
  resetDisplayedAttributes: displayedSetting.reset,

  getSettings: readSettings,
  updateSettings: (index, settings) => writeSettings(index, settings),
  resetSettings,

  getPagination: paginationSetting.get,
  updatePagination: paginationSetting.update,
  resetPagination: paginationSetting.reset,

  getSynonyms,
  updateSynonyms,
  resetSynonyms,

  listCurations: async () => unsupported('Curation (pinned and hidden results)', noCuration),
  upsertCuration: async () => unsupported('Curation (pinned and hidden results)', noCuration),
  deleteCuration: async () => unsupported('Curation (pinned and hidden results)', noCuration),
  upsertPreset: async () => unsupported('Search presets', noPresets),
  getPreset: async () => unsupported('Search presets', noPresets),
  listPresets: async () => unsupported('Search presets', noPresets),
  deletePreset: async () => unsupported('Search presets', noPresets),

  getRankingRules: rankingSetting.get,
  updateRankingRules: rankingSetting.update,
  resetRankingRules: rankingSetting.reset,

  getDistinctAttribute: async index => (await readSettings(index)).distinctAttribute ?? null,
  updateDistinctAttribute: (index, distinctAttribute) => writeSettings(index, { distinctAttribute }),
  resetDistinctAttribute: index => writeSettings(index, { distinctAttribute: null }),

  getFaceting: facetingSetting.get,
  updateFaceting: facetingSetting.update,
  resetFaceting: facetingSetting.reset,

  getTypoTolerance: typoSetting.get,
  updateTypoTolerance: typoSetting.update,
  resetTypoTolerance: typoSetting.reset,

  getDictionary: async (): Promise<Dictionary> => unsupported('A custom dictionary', DICTIONARY_HINT),
  updateDictionary: async () => unsupported('A custom dictionary', DICTIONARY_HINT),
  resetDictionary: async () => unsupported('A custom dictionary', DICTIONARY_HINT),
}

export default algoliaDriver
