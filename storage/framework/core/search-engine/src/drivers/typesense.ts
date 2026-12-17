import type {
  CreateIndexOptions,
  ScopedSearchKeyOptions,
  SearchKey,
  SearchKeyInfo,
  SearchKeyOptions,
  SearchPreset,
  SearchAlias,
  SearchCollectionSchema,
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
  SearchHit,
  SearchHitGroup,
  SearchHitMeta,
  SearchImportFailure,
  SearchImportOptions,
  SearchImportResult,
  SearchImportSource,
} from '@stacksjs/types'
import type {
  EnqueuedTask,
  Index,
  IndexesResults,
  Settings,
  Synonyms,
} from 'meilisearch'
import { createHmac } from 'node:crypto'
import { app, searchEngine } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import type { ResolvedGeo } from '../params'
import { assertSafeField, DEFAULT_SEARCH_LIMIT, isObjectFilter, resolveSearchParams, sortToList } from '../params'
import { unsupportedFeature } from '../errors'
import { guardedHealth, toNumber } from '../health'
import { validateSearchSchema } from '../schema'

type TypesenseConfig = {
  host: string
  port: number
  protocol: string
  apiKey: string
}

let _config: TypesenseConfig | null = null

/**
 * The connection, from `config.searchEngine.typesense`.
 *
 * The config is where `.env` arrives (`TYPESENSE_HOST`, `TYPESENSE_PORT`,
 * `TYPESENSE_PROTOCOL`, `TYPESENSE_API_KEY`), typed and validated; the driver
 * used to read `process.env` itself, so the typed config and the variables it
 * declares could disagree about which server this talks to.
 */
function config(): TypesenseConfig {
  if (!_config) {
    const options = searchEngine.typesense
    const host = options?.host || '127.0.0.1'
    const port = Number(options?.port || 8108)
    const protocol = String(options?.protocol || 'http').replace(/:$/, '')
    const environment = String(app.env || 'local').toLowerCase()
    const isLocal = environment === 'local' || environment === 'development' || environment === 'dev' || environment === 'test'
    const apiKey = options?.apiKey || (isLocal ? 'xyz' : '')
    if (!apiKey)
      throw new Error('[search/typesense] TYPESENSE_API_KEY is required outside local/development/test environments')

    _config = { host, port, protocol, apiKey }
  }

  return _config
}

function baseUrl(): string {
  const { protocol, host, port } = config()
  return `${protocol}://${host}:${port}`
}

function headers(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-TYPESENSE-API-KEY': config().apiKey,
  }
}

function fakeTask(indexUid: string): EnqueuedTask {
  return {
    taskUid: 0,
    indexUid,
    status: 'succeeded',
    type: 'documentAddition',
    enqueuedAt: new Date(),
  } as unknown as EnqueuedTask
}

class TypesenseRequestError extends Error {
  constructor(
    public status: number,
    method: string,
    path: string,
    detail: string,
  ) {
    super(`[search/typesense] ${method} ${path} failed (${status}): ${detail}`)
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof TypesenseRequestError && error.status === 404
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const MAX_IMPORT_LINE_BYTES = 16 * 1024 * 1024

function withDefaultTimeout(signal?: AbortSignal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
}

async function request<T>(method: string, path: string, body?: unknown, init: { signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(`${baseUrl()}${path}`, {
    method,
    headers: headers(),
    body: body == null ? undefined : JSON.stringify(body),
    signal: withDefaultTimeout(init.signal),
  })

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new TypesenseRequestError(res.status, method, path, text)
  }

  if (res.status === 204) return undefined as T
  return await res.json() as T
}

function collectionPath(name: string): string {
  return `/collections/${encodeURIComponent(name)}`
}

/**
 * The contract's filter as a Typesense `filter_by`.
 *
 * A string is already Typesense syntax and an array is several clauses that
 * must all hold; both pass through. An object is `{ field: value }`, with the
 * field names checked and the values backtick-quoted; an array value means any
 * of them. Empty values are skipped, as they always were here.
 */
function convertToFilterBy(filter: SearchFilter | undefined): string | undefined {
  if (filter == null || filter === '')
    return undefined
  if (typeof filter === 'string')
    return filter
  if (Array.isArray(filter))
    return filter.map(clause => Array.isArray(clause) ? `(${clause.join(' || ')})` : clause).filter(Boolean).join(' && ') || undefined
  if (!isObjectFilter(filter))
    throw new TypeError(`[search/typesense] Unsupported filter: ${JSON.stringify(filter)}`)

  const quote = (value: unknown) => {
    // A number or a boolean is written bare: Typesense refuses one in backticks
    // ("Numerical field has an invalid comparator", "must be `true` or `false`").
    if (typeof value === 'boolean' || typeof value === 'bigint' || (typeof value === 'number' && Number.isFinite(value)))
      return String(value)
    const str = String(value)
    // Typesense backtick-quoted literals do not support backslash escaping of
    // backticks; reject backticks and control characters to prevent filter breakout.
    if (/[`\r\n\0]/.test(str))
      throw new TypeError(`[search/typesense] Filter value contains disallowed backtick or control character`)
    return `\`${str}\``
  }
  const parts: string[] = []

  for (const [key, value] of Object.entries(filter)) {
    assertSafeField('typesense', key)
    if (value == null || value === '') continue
    parts.push(Array.isArray(value) ? `${key}:=[${value.map(quote).join(',')}]` : `${key}:=${quote(value)}`)
  }

  return parts.length ? parts.join(' && ') : undefined
}

/**
 * Map a sample value onto a Typesense field type.
 *
 * This used to answer 'string' for everything, which types a price column as
 * text: `sort_by=price:asc` then orders it lexicographically, so 1000 sorts
 * before 900, and a numeric `filter_by` range matches nothing.
 */
function inferFieldType(value: unknown): string {
  if (typeof value === 'boolean')
    return 'bool'

  if (typeof value === 'number')
    return Number.isInteger(value) ? 'int64' : 'float'

  if (Array.isArray(value)) {
    const first = value[0]
    if (typeof first === 'boolean')
      return 'bool[]'
    if (typeof first === 'number')
      return Number.isInteger(first) ? 'int64[]' : 'float[]'
    return 'string[]'
  }

  return 'string'
}

interface TypesenseField {
  name: string
  type: string
  facet?: boolean
  sort?: boolean
  optional?: boolean
  [key: string]: unknown
}

interface TypesenseCollection {
  name: string
  fields?: TypesenseField[]
}

/**
 * The settings each index has been given, merged across calls.
 *
 * A Typesense collection can only be created from a document, because only a
 * document knows each field's type. Settings synced before the first write -
 * which is what `search-engine:update` and the import command both do - used
 * to be applied to a collection that did not exist yet and then forgotten, so
 * the collection the first write created had no facets and filtering on any
 * declared `filterable` field failed. They are kept here until the collection
 * exists, and reconciled against its schema once it does.
 */
const indexSettings = new Map<string, Settings>()

function rememberSettings(index: string, settings?: Settings): Settings {
  const merged: Settings = { ...indexSettings.get(index) }
  for (const [key, value] of Object.entries(settings ?? {})) {
    if (value !== undefined)
      (merged as Record<string, unknown>)[key] = value
  }
  indexSettings.set(index, merged)
  return merged
}

function attributeNames(list: Settings['searchableAttributes'] | Settings['filterableAttributes'] | undefined | null): string[] {
  const names: string[] = []
  for (const entry of list ?? []) {
    if (typeof entry === 'string') names.push(entry)
    else names.push(...entry.attributePatterns)
  }
  return names
}

/**
 * One value per field, taken from the first document that has one.
 *
 * The schema used to be inferred from the first row alone. A column that was
 * null there - an optional rating, an image not uploaded yet - was dropped by
 * `normalizeDocument`, defaulted to '' and typed `string`, and every later row
 * carrying a number for it was refused. An empty array is used only when no
 * document has a non-empty one, since it says nothing about the element type.
 */
function mergeSample(docs: Record<string, unknown>[]): Record<string, unknown> {
  const sample: Record<string, unknown> = {}
  for (const doc of docs) {
    for (const [key, value] of Object.entries(doc)) {
      if (value == null) continue
      const current = sample[key]
      if (current === undefined || (Array.isArray(current) && current.length === 0 && Array.isArray(value) && value.length > 0))
        sample[key] = value
    }
  }
  return sample
}

/**
 * A field declaration.
 *
 * `sort` is set only when the field was declared sortable. It used to be
 * written out as `sort: false` for every other field, and Typesense's default
 * is `true` for numbers - so declaring one sortable field switched sorting off
 * on every other numeric column, including the default sorting field.
 */
function fieldFor(name: string, value: unknown, settings: Settings): TypesenseField {
  const field: TypesenseField = {
    name,
    type: name === 'id' ? 'string' : inferFieldType(value ?? ''),
    facet: attributeNames(settings.filterableAttributes).includes(name),
    optional: name !== 'id',
  }
  if (attributeNames(settings.sortableAttributes).includes(name))
    field.sort = true
  return field
}

async function fetchCollection(indexName: string): Promise<TypesenseCollection | undefined> {
  try {
    return await request<TypesenseCollection>('GET', collectionPath(indexName))
  }
  catch (error) {
    // Only "not there" means create it. Any other failure - a bad key, the
    // node down - used to be read the same way, and the create that followed
    // failed with a message about the collection already existing.
    if (isNotFound(error)) return undefined
    throw error
  }
}

/**
 * The PATCH that brings an existing collection in line with the settings and
 * with the documents about to be written.
 *
 * A field whose facet or sort flag has to change is dropped and re-added in the
 * same request, which is how Typesense alters a field. A document field the
 * schema lacks is added, typed from the documents. A declared attribute no
 * document has carried yet is left out, because nothing yet says its type.
 */
type FieldChange = TypesenseField | { name: string, drop: true }

/**
 * A field re-declared with new flags. Only the properties that shape indexing
 * are carried over; the rest of what `GET /collections` reports is read-only
 * or engine bookkeeping.
 */
function redeclare(field: TypesenseField, facet: boolean, sort: boolean | undefined): TypesenseField {
  const next: TypesenseField = { name: field.name, type: field.type, facet, optional: field.optional ?? true }
  if (sort !== undefined) next.sort = sort
  if (field.index === false) next.index = false
  if (field.infix === true) next.infix = true
  if (typeof field.locale === 'string' && field.locale !== '') next.locale = field.locale
  return next
}

function schemaPatch(existing: TypesenseField[], sample: Record<string, unknown>, settings: Settings): FieldChange[] {
  const patch: FieldChange[] = []
  const known = new Set(existing.map(f => f.name))
  const filterableDeclared = settings.filterableAttributes != null
  const filterable = attributeNames(settings.filterableAttributes)
  const sortable = attributeNames(settings.sortableAttributes)

  for (const field of existing) {
    if (field.name === 'id' || field.name.includes('*')) continue
    const facet = filterableDeclared ? filterable.includes(field.name) : Boolean(field.facet)
    const sort = sortable.includes(field.name) ? true : field.sort
    if (facet !== Boolean(field.facet) || sort !== field.sort)
      patch.push({ name: field.name, drop: true }, redeclare(field, facet, sort))
  }

  for (const [name, value] of Object.entries(sample)) {
    if (name === 'id' || known.has(name)) continue
    patch.push(fieldFor(name, value, settings))
  }

  return patch
}

/**
 * Schemas declared through `createIndex({ schema })`, by collection.
 *
 * Only what this process was told, so a collection's own schema stays the
 * truth about what it holds: the collection is still read back before it is
 * created, and it is never patched. What this records is that the fields
 * were declared, so the inference and the automatic PATCH below must keep
 * their hands off them.
 */
const declaredSchemas = new Map<string, SearchCollectionSchema>()

/**
 * Declared collections this process has seen exist, so a write does not
 * re-read the collection first. A write that finds it gone after all (dropped
 * out of band) clears the entry and recreates it from the schema, once.
 */
const declaredReady = new Set<string>()

async function ensureDeclaredCollection(indexName: string, schema: SearchCollectionSchema): Promise<void> {
  if (declaredReady.has(indexName)) return
  if (!await fetchCollection(indexName))
    await request('POST', '/collections', collectionFromSchema(indexName, schema))
  declaredReady.add(indexName)
}

/** Run a write; if a declared collection turns out to be missing, recreate it and run it again. */
async function writeToCollection<T>(indexName: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write()
  }
  catch (error) {
    const schema = declaredSchemas.get(indexName)
    if (!schema || !isNotFound(error)) throw error
    declaredReady.delete(indexName)
    await ensureDeclaredCollection(indexName, schema)
    return await write()
  }
}

/** The Typesense collection a declared schema describes, field options verbatim. */
export function collectionFromSchema(name: string, schema: SearchCollectionSchema): Record<string, unknown> {
  const fields = schema.fields.map((field) => {
    const out: Record<string, unknown> = { name: field.name, type: field.type }
    for (const key of ['facet', 'index', 'sort', 'optional', 'infix', 'locale', 'store'] as const) {
      if (field[key] !== undefined) out[key] = field[key]
    }
    return out
  })
  const collection: Record<string, unknown> = { name, fields }
  if (schema.defaultSortingField) collection.default_sorting_field = schema.defaultSortingField
  if (schema.tokenSeparators?.length) collection.token_separators = schema.tokenSeparators
  if (schema.symbolsToIndex?.length) collection.symbols_to_index = schema.symbolsToIndex
  return collection
}

/**
 * Make sure the collection exists and its schema matches what is declared.
 *
 * With no document there is nothing to type the fields from, so a missing
 * collection is left missing and created by the first write, using the
 * settings remembered for it. An existing one is patched in place.
 */
async function ensureCollection(indexName: string, docs?: Record<string, unknown>[], settings?: Settings): Promise<void> {
  const effective = rememberSettings(indexName, settings)
  const declared = declaredSchemas.get(indexName)
  if (declared) {
    await ensureDeclaredCollection(indexName, declared)
    return
  }

  const sample = mergeSample(docs ?? [])
  const existing = await fetchCollection(indexName)

  if (existing) {
    const patch = schemaPatch(existing.fields ?? [], sample, effective)
    if (patch.length > 0)
      await request('PATCH', collectionPath(indexName), { fields: patch })
    return
  }

  if (!docs || docs.length === 0)
    return

  const fieldNames = new Set<string>(['id'])
  for (const name of [
    ...attributeNames(effective.searchableAttributes),
    ...attributeNames(effective.filterableAttributes),
    ...attributeNames(effective.sortableAttributes),
    ...attributeNames(effective.displayedAttributes),
    ...Object.keys(sample),
  ]) fieldNames.add(name)

  await request('POST', '/collections', {
    name: indexName,
    fields: [...fieldNames].map(name => fieldFor(name, sample[name], effective)),
  })
}

/**
 * Only `id` is coerced to a string, because Typesense requires that one to be
 * a string. Numbers stay numbers.
 *
 * Stringifying every number meant a document's price arrived as "1200" against
 * a field typed from the same stringified sample, so the collection had no
 * numeric fields at all and neither sorting nor range filters worked on them.
 * bigint still has to be stringified: JSON.stringify throws on it.
 */
function normalizeDocument(doc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(doc)) {
    if (value == null) continue
    if (key === 'id' || typeof value === 'bigint') {
      out[key] = String(value)
    }
    else {
      out[key] = value
    }
  }
  if (doc.id != null && out.id == null) out.id = String(doc.id)
  return out
}

function queryByFrom(params: SearchEngineSearchParams): string | undefined {
  const raw = params.queryBy ?? params.query_by
  if (raw == null) return undefined
  return (Array.isArray(raw) ? raw.join(',') : String(raw)) || undefined
}

/**
 * The contract's own keys, resolved by `resolveSearchParams` and translated
 * below. Everything else a caller passes is a Typesense parameter and goes to
 * Typesense as written.
 */
const PORTABLE_KEYS: ReadonlySet<string> = new Set([
  'q',
  'query',
  'limit',
  'offset',
  'page',
  'perPage',
  'per_page',
  'filter',
  'sort',
  'query_by',
  'queryBy',
  'filter_by',
  'sort_by',
  'geo',
  'collection',
])

function combineFilterBy(rawFilterBy: string | undefined, structuredFilter: SearchFilter | undefined): string | undefined {
  const raw = typeof rawFilterBy === 'string' && rawFilterBy.trim() !== '' ? rawFilterBy.trim() : undefined
  const structured = convertToFilterBy(structuredFilter)
  if (raw && structured)
    return `(${raw}) && (${structured})`
  return raw || structured
}

/** The geo filter clauses: a radius around `near`, and a box as a four-corner polygon. */
function typesenseGeoFilter(geo: ResolvedGeo): string | undefined {
  const clauses: string[] = []
  if (geo.near && geo.radiusKm)
    clauses.push(`${geo.field}:(${geo.near.lat}, ${geo.near.lng}, ${geo.radiusKm} km)`)
  if (geo.box) {
    const [south, west, north, east] = geo.box
    clauses.push(`${geo.field}:(${north}, ${west}, ${north}, ${east}, ${south}, ${east}, ${south}, ${west})`)
  }
  return clauses.length ? clauses.join(' && ') : undefined
}

/** The distance sort rule, with the precision bucket when one is asked for. */
function typesenseGeoSort(geo: ResolvedGeo): string | undefined {
  if (!geo.sort || !geo.near) return undefined
  const precision = geo.precisionKm ? `, precision: ${geo.precisionKm}km` : ''
  return `${geo.field}(${geo.near.lat}, ${geo.near.lng}${precision}):${geo.sort}`
}

/** A pass-through value as Typesense reads it: lists comma-separated, the rest as text. */
function passThroughValue(key: string, value: unknown): string {
  if (Array.isArray(value))
    return value.map(v => passThroughValue(key, v)).join(',')
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint')
    return String(value)
  throw new TypeError(`[search/typesense] search parameter \`${key}\` must be a string, number, boolean or a list of them, got ${JSON.stringify(value)}`)
}

/**
 * The Typesense search parameters for a contract search, as strings.
 *
 * Only `q`, `query_by`, paging, `filter_by` and `sort_by` used to be sent, so
 * every other key - `prefix`, `num_typos`, `query_by_weights`, `group_by`,
 * `facet_by` - was dropped without a word, though the params type promised
 * unlisted keys reach the engine.
 */
function buildSearchParameters(index: string, params: SearchEngineSearchParams, options: { requireQueryBy?: boolean } = {}): { parameters: Record<string, string>, query: string, limit: number, offset: number } {
  const { query, limit, offset, filter, sort, geo } = resolveSearchParams(params, searchEngine.perPage ?? DEFAULT_SEARCH_LIMIT)
  const callerFilter = combineFilterBy(params.filter_by as string | undefined, filter)
  const geoFilter = geo ? typesenseGeoFilter(geo) : undefined
  // Both must hold. The caller's clause is parenthesised so an `||` in it
  // cannot swallow the geo clause.
  const filterBy = callerFilter && geoFilter ? `(${callerFilter}) && ${geoFilter}` : (callerFilter || geoFilter)
  // The distance order follows the caller's own rules, so a
  // `_text_match(buckets: N)` rule ranks first and distance breaks ties.
  const sortBy = [(params.sort_by as string | undefined) || sortToList('typesense', sort).join(','), geo ? typesenseGeoSort(geo) : undefined]
    .filter(Boolean)
    .join(',')

  /*
   * No `id` fallback. Typesense refuses `id` as a query field outright, so
   * defaulting to it turned "the caller did not say which fields to search"
   * into a 400 from the search node with a message about `id` - which sends
   * whoever reads it looking at the document rather than at the missing
   * parameter. Saying so here costs one line and names the actual problem.
   */
  const queryBy = queryByFrom(params)

  if (!queryBy && options.requireQueryBy !== false) {
    throw new Error(
      `[search/typesense] search on "${index}" needs fields to search by. `
      + 'Pass `query_by`, or declare `searchable` on the model\'s `useSearch` trait so it can be supplied for you.',
    )
  }

  // An empty query matches everything, which Typesense spells `*`.
  const q = query === '' ? '*' : query

  const parameters: Record<string, string> = { q }
  if (queryBy) parameters.query_by = queryBy

  /*
   * `page` / `per_page` when the offset falls on a page boundary - which is
   * every `paginate()` call, and works on any Typesense version - and the
   * `offset` / `limit` pair otherwise. Only `page` and `per_page` used to be
   * read, so the builder's `limit` / `offset` were ignored and `.paginate(10,
   * 3)` returned the first twenty hits.
   */
  if (limit > 0 && offset % limit === 0) {
    parameters.per_page = String(limit)
    parameters.page = String(offset / limit + 1)
  }
  else {
    parameters.offset = String(offset)
    parameters.limit = String(limit)
  }

  if (filterBy) parameters.filter_by = filterBy
  if (sortBy) parameters.sort_by = sortBy

  for (const [key, value] of Object.entries(params)) {
    if (PORTABLE_KEYS.has(key) || value === undefined || value === null)
      continue
    parameters[key] = passThroughValue(key, value)
  }

  return { parameters, query: q, limit, offset }
}

interface TypesenseHit {
  document: Record<string, unknown>
  text_match?: number
  text_match_info?: Record<string, unknown>
  geo_distance_meters?: Record<string, number>
  highlight?: unknown
  highlights?: unknown
  [key: string]: unknown
}

interface TypesenseSearchResult {
  found?: number
  out_of?: number
  page?: number
  search_time_ms?: number
  hits?: TypesenseHit[]
  grouped_hits?: Array<{ group_key: unknown[], found?: number, hits: TypesenseHit[] }>
  facet_counts?: Array<{ field_name: string, counts?: Array<{ value: string, count: number, highlighted?: string }>, stats?: Record<string, number> }>
  error?: string
  code?: number
}

/**
 * A hit: the document, with what Typesense said about it under `_meta`.
 *
 * Hits used to be reduced to `hit.document`, so the text-match score, the
 * distance from a geo sort and the highlights never reached the caller.
 */
function toHit(hit: TypesenseHit): SearchHit {
  const { document, text_match, text_match_info, geo_distance_meters, highlight, highlights, ...rest } = hit
  const meta: SearchHitMeta = {}
  if (text_match !== undefined) meta.textMatch = Number(text_match)
  if (text_match_info !== undefined) meta.textMatchInfo = text_match_info
  if (geo_distance_meters !== undefined) meta.geoDistanceMeters = geo_distance_meters
  const highlightData = highlights ?? highlight
  if (highlightData !== undefined) meta.highlights = highlightData
  const raw: Record<string, unknown> = {}
  for (const [key, value] of Object.entries({ text_match, text_match_info, geo_distance_meters, highlight, highlights, ...rest })) {
    if (value !== undefined) raw[key] = value
  }
  if (Object.keys(raw).length === 0)
    return { ...document }
  meta.raw = raw
  return { ...document, _meta: meta }
}

/** A Typesense search result in the contract's response shape. */
function toSearchResponse(result: TypesenseSearchResult, query: string, limit: number, offset: number): SearchEngineSearchResponse {
  const groups: SearchHitGroup[] | undefined = result.grouped_hits?.map(group => ({
    groupKey: group.group_key,
    found: group.found,
    hits: (group.hits ?? []).map(toHit),
  }))
  const hits = groups ? groups.flatMap(group => group.hits) : (result.hits ?? []).map(toHit)

  const response: SearchEngineSearchResponse = {
    hits,
    query,
    processingTimeMs: result.search_time_ms ?? 0,
    limit,
    offset,
    estimatedTotalHits: result.found ?? hits.length,
  }
  if (result.facet_counts) {
    response.facetCounts = result.facet_counts.map(facet => ({
      field: facet.field_name,
      counts: facet.counts ?? [],
      ...(facet.stats && Object.keys(facet.stats).length > 0 ? { stats: facet.stats } : {}),
    }))
  }
  if (groups) response.groups = groups
  return response
}

/**
 * Past this, a search goes in a POST body rather than a query string.
 *
 * A single search is GET-only in Typesense, and a long `filter_by` (thousands
 * of ids, a polygon) overruns what proxies and the server accept in a URL.
 * Typesense's own advice is to send such a search through `/multi_search`,
 * which takes the same parameters in a JSON body.
 */
export const TYPESENSE_MAX_QUERY_STRING = 4000

/**
 * Parameters Typesense reads only from the `/multi_search` URL. Its server-side
 * cache ignores `use_cache` and `cache_ttl` inside a search in the body
 * (Typesense 30.2: a repeated search in the body costs every time, the same
 * search with them in the URL answers from the cache in under a millisecond).
 */
const MULTI_SEARCH_URL_PARAMETERS = ['use_cache', 'cache_ttl'] as const

/**
 * Takes the URL-only parameters out of each search and states them once for
 * the request. The cache applies to every search in the request, so it is on
 * only when every search asks for it, for the shortest TTL any one asks for.
 */
function liftMultiSearchUrlParameters(searches: Array<Record<string, string>>): URLSearchParams {
  const url = new URLSearchParams()
  const wantsCache = searches.every(s => s.use_cache === 'true')
  const ttls = searches.map(s => s.cache_ttl).filter((t): t is string => t !== undefined).map(Number).filter(Number.isFinite)
  for (const s of searches) {
    for (const key of MULTI_SEARCH_URL_PARAMETERS)
      delete s[key]
  }
  if (wantsCache) {
    url.set('use_cache', 'true')
    if (ttls.length) url.set('cache_ttl', String(Math.min(...ttls)))
  }
  return url
}

function withQuery(path: string, query: URLSearchParams): string {
  const qs = query.toString()
  return qs ? `${path}${path.includes('?') ? '&' : '?'}${qs}` : path
}

async function search<T extends Record<string, any> = Record<string, unknown>>(index: string, params: SearchEngineSearchParams = {}): Promise<SearchEngineSearchResponse<T>> {
  const { parameters, query, limit, offset } = buildSearchParameters(index, params)
  const queryString = new URLSearchParams(parameters).toString()

  if (queryString.length <= TYPESENSE_MAX_QUERY_STRING) {
    const result = await request<TypesenseSearchResult>('GET', `${collectionPath(index)}/documents/search?${queryString}`)
    return toSearchResponse(result, query, limit, offset) as SearchEngineSearchResponse<T>
  }

  const searches = [{ ...parameters, collection: index }]
  const path = withQuery('/multi_search', liftMultiSearchUrlParameters(searches))
  const { results } = await request<{ results: TypesenseSearchResult[] }>('POST', path, { searches })
  const result = results?.[0]
  if (!result)
    throw new TypesenseRequestError(500, 'POST', path, 'no result for the search')
  if (result.error)
    throw new TypesenseRequestError(result.code ?? 400, 'POST', path, result.error)
  return toSearchResponse(result, query, limit, offset) as SearchEngineSearchResponse<T>
}

/**
 * Several searches in one `POST /multi_search`.
 *
 * The common parameters are merged into each search on this side (a search's
 * own win), so every search goes through the same translation as `search()`:
 * pass-through keys, geo, paging. Typesense answers each search separately, so
 * one that fails - a missing collection, a bad `filter_by` - is reported in its
 * own entry and the others keep their results. A server caps the number of
 * searches per request (`limit_multi_searches`, 50 by default).
 *
 * With `union`, Typesense merges the hits into one ranked list; the union is
 * paged by the common `limit` / `offset`, sent as top-level parameters.
 * `use_cache` and `cache_ttl` go in the URL, the only place Typesense reads them.
 */
async function multiSearch(
  searches: SearchEngineMultiSearchQuery[],
  common: SearchEngineSearchParams = {},
  options: SearchEngineMultiSearchOptions = {},
): Promise<SearchEngineMultiSearchResponse> {
  if (!Array.isArray(searches) || searches.length === 0)
    throw new TypeError('[search/typesense] multiSearch needs at least one search')

  const built = searches.map(({ index, ...params }, position) => {
    if (typeof index !== 'string' || index === '')
      throw new TypeError(`[search/typesense] multiSearch search #${position} needs an \`index\``)
    return { index, ...buildSearchParameters(index, { ...common, ...params }) }
  })

  const bodySearches = built.map(b => ({ ...b.parameters, collection: b.index }))
  const body: Record<string, unknown> = { searches: bodySearches }
  let path = withQuery('/multi_search', liftMultiSearchUrlParameters(bodySearches))
  if (options.union) {
    body.union = true
    const { limit, offset } = resolveSearchParams(common, searchEngine.perPage ?? DEFAULT_SEARCH_LIMIT)
    const paging: Record<string, string> = limit > 0 && offset % limit === 0
      ? { per_page: String(limit), page: String(offset / limit + 1) }
      : { offset: String(offset), limit: String(limit) }
    path = withQuery(path, new URLSearchParams(paging))
    const merged = await request<TypesenseSearchResult>('POST', path, body, { signal: options.signal })
    return { results: [], union: toSearchResponse(merged, built[0]!.query, limit, offset) }
  }

  const { results } = await request<{ results: TypesenseSearchResult[] }>('POST', path, body, { signal: options.signal })
  return {
    results: built.map((search, i) => {
      const result = results?.[i]
      if (!result)
        return { index: search.index, error: { message: 'Typesense returned no result for this search' } }
      if (result.error)
        return { index: search.index, error: { message: result.error, ...(result.code ? { status: result.code } : {}) } }
      return { ...toSearchResponse(result, search.query, search.limit, search.offset), index: search.index }
    }),
  }
}

/**
 * `GET /health`. A node still loading its index from disk answers 503 with
 * `{"ok": false}`, and one out of memory or disk adds `resource_error`; both
 * are `ok: false` here, as are a refused connection and a timeout.
 */
async function health(options: { timeoutMs?: number } = {}): Promise<SearchEngineHealth> {
  return guardedHealth(options.timeoutMs, async (signal) => {
    const res = await fetch(`${baseUrl()}/health`, { headers: headers(), signal })
    const body = await res.json().catch(() => ({})) as { ok?: boolean, resource_error?: string }
    if (res.ok && body.ok === true)
      return { ok: true }
    const detail = body.resource_error ?? (res.ok ? 'not ready' : `HTTP ${res.status}${res.status === 503 ? ' (still loading or not ready)' : ''}`)
    // Typesense answers 503 with `ok: false` until its in-memory index is
    // rebuilt; a resource error (memory, disk) is a different, lasting problem.
    return { ok: false, detail, ...(res.status === 503 && !body.resource_error ? { loading: true } : {}) }
  })
}

/**
 * Memory and disk from `/metrics.json` (strings there, numbers here), request
 * stats from `/stats.json`, document counts from `/collections`.
 */
async function metrics(): Promise<SearchEngineMetrics> {
  const [systemMetrics, stats, collections] = await Promise.all([
    request<Record<string, unknown>>('GET', '/metrics.json'),
    request<Record<string, unknown>>('GET', '/stats.json').catch(() => undefined),
    request<Array<{ name: string, num_documents?: number }>>('GET', '/collections'),
  ])
  const indexes = (collections ?? []).map(c => ({ name: c.name, documents: Number(c.num_documents ?? 0) }))
  return {
    memoryBytes: toNumber(systemMetrics.typesense_memory_resident_bytes),
    diskBytes: toNumber(systemMetrics.system_disk_used_bytes),
    documents: indexes.reduce((sum, index) => sum + index.documents, 0),
    indexes,
    raw: { metrics: systemMetrics, stats, collections },
  }
}

/*
 * Aliases. Typesense resolves an alias wherever a collection name is accepted
 * - searches, document writes, imports - so a model whose index name is an
 * alias reads and writes the collection behind it, and repointing the alias
 * is an atomic switch to another collection.
 */

function aliasPath(alias: string): string {
  return `/aliases/${encodeURIComponent(alias)}`
}

async function upsertAlias(alias: string, index: string): Promise<SearchAlias> {
  if (!alias || !index)
    throw new TypeError('[search/typesense] upsertAlias needs an alias and the collection it points at')
  if (alias === index)
    throw new TypeError(`[search/typesense] alias "${alias}" cannot point at a collection of the same name`)
  await carrySetLinks(alias, index)
  const result = await request<{ name: string, collection_name: string }>('PUT', aliasPath(alias), { collection_name: index })
  return { alias: result.name ?? alias, index: result.collection_name ?? index }
}

/**
 * Synonym and curation sets are linked to a collection, not to an alias. A
 * collection built to replace the one an alias points at would come up
 * without them, so the links move with the alias: the new collection is given
 * the sets the old one had before the alias is repointed.
 */
async function carrySetLinks(alias: string, index: string): Promise<void> {
  const current = await getAlias(alias)
  if (!current || current.index === index) return
  const [previous, next] = await Promise.all([
    request<Record<string, unknown>>('GET', collectionPath(current.index)),
    request<Record<string, unknown>>('GET', collectionPath(index)),
  ])
  const patch: Record<string, string[]> = {}
  for (const property of ['synonym_sets', 'curation_sets'] as const) {
    const had = Array.isArray(previous[property]) ? previous[property] as string[] : []
    const has = Array.isArray(next[property]) ? next[property] as string[] : []
    const missing = had.filter(name => !has.includes(name))
    if (missing.length > 0) patch[property] = [...has, ...missing]
  }
  if (Object.keys(patch).length > 0)
    await request('PATCH', collectionPath(index), patch)
}

async function getAlias(alias: string): Promise<SearchAlias | null> {
  try {
    const result = await request<{ name: string, collection_name: string }>('GET', aliasPath(alias))
    return { alias: result.name, index: result.collection_name }
  }
  catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

async function listAliases(): Promise<SearchAlias[]> {
  const { aliases } = await request<{ aliases?: Array<{ name: string, collection_name: string }> }>('GET', '/aliases')
  return (aliases ?? []).map(a => ({ alias: a.name, index: a.collection_name }))
}

async function deleteAlias(alias: string): Promise<void> {
  try {
    await request('DELETE', aliasPath(alias))
  }
  catch (error) {
    if (!isNotFound(error)) throw error
  }
}

interface TypesenseKey {
  id: number | string
  value?: string
  value_prefix?: string
  description?: string
  actions?: string[]
  collections?: string[]
  expires_at?: number
}

/** Typesense's "never expires" sentinel (the year 2286). */
const TYPESENSE_NO_EXPIRY = 64723363199

function toKeyInfo(key: TypesenseKey): SearchKeyInfo {
  const info: SearchKeyInfo = {
    id: String(key.id),
    actions: key.actions ?? [],
    indexes: key.collections ?? [],
  }
  if (key.description) info.description = key.description
  if (key.expires_at && key.expires_at < TYPESENSE_NO_EXPIRY) info.expiresAt = new Date(key.expires_at * 1000)
  if (key.value_prefix) info.prefix = key.value_prefix
  return info
}

function unixSeconds(name: string, date: Date): number {
  const ms = date instanceof Date ? date.getTime() : Number.NaN
  if (!Number.isFinite(ms))
    throw new TypeError(`[search/typesense] \`${name}\` must be a valid Date`)
  return Math.floor(ms / 1000)
}

/**
 * A search-only key on the server (`POST /keys`). Typesense returns the
 * secret once, in this response; it is handed back and never logged.
 */
async function createSearchKey(options: SearchKeyOptions): Promise<SearchKey> {
  if (!Array.isArray(options?.indexes) || options.indexes.length === 0)
    throw new TypeError('[search/typesense] createSearchKey needs the `indexes` the key may search')
  const body: Record<string, unknown> = {
    description: options.description ?? 'Search-only key',
    actions: options.actions ?? ['documents:search'],
    collections: options.indexes,
  }
  if (options.expiresAt) body.expires_at = unixSeconds('expiresAt', options.expiresAt)
  const key = await request<TypesenseKey>('POST', '/keys', body)
  if (!key.value)
    throw new TypesenseRequestError(500, 'POST', '/keys', 'the response carried no key value')
  return { ...toKeyInfo(key), value: key.value }
}

/**
 * A scoped key, derived locally from a search-only parent: the embedded
 * parameters are signed with HMAC-SHA256 under the parent key, and the
 * server re-checks the signature and applies them to every search. The
 * holder cannot override the embedded `filter_by`, and the key stops working
 * at `expires_at`. Revoking it means revoking the parent.
 */
export function deriveScopedKey(parentKey: string, embedded: Record<string, unknown>): string {
  const params = JSON.stringify(embedded)
  const digest = createHmac('sha256', parentKey).update(params).digest('base64')
  return Buffer.from(`${digest}${parentKey.slice(0, 4)}${params}`).toString('base64')
}

async function createScopedSearchKey(parentKey: string, options: ScopedSearchKeyOptions = {}): Promise<string> {
  if (typeof parentKey !== 'string' || parentKey.length < 4)
    throw new TypeError('[search/typesense] createScopedSearchKey needs the search-only parent key')
  if (options.indexes && options.indexes.length > 0 && !(options.indexes.length === 1 && options.indexes[0] === '*')) {
    unsupportedFeature(
      'typesense',
      'Restricting scoped search keys via `options.indexes`',
      'Typesense scoped keys inherit collection access from the parent key; create a parent search key restricted to those collections via `createSearchKey({ indexes })` instead.',
    )
  }
  const embedded: Record<string, unknown> = {}
  const filterBy = convertToFilterBy(options.filter)
  if (filterBy) embedded.filter_by = filterBy
  if (options.expiresAt) embedded.expires_at = unixSeconds('expiresAt', options.expiresAt)
  if (options.limitMultiSearches !== undefined) {
    if (!Number.isInteger(options.limitMultiSearches) || options.limitMultiSearches < 1)
      throw new TypeError('[search/typesense] `limitMultiSearches` must be a positive integer')
    embedded.limit_multi_searches = options.limitMultiSearches
  }
  return deriveScopedKey(parentKey, embedded)
}

async function listSearchKeys(): Promise<SearchKeyInfo[]> {
  const { keys } = await request<{ keys?: TypesenseKey[] }>('GET', '/keys')
  return (keys ?? []).map(toKeyInfo)
}

async function revokeSearchKey(id: string): Promise<void> {
  await request('DELETE', `/keys/${encodeURIComponent(String(id))}`)
}

async function addDocument(indexName: string, params: Record<string, unknown>): Promise<EnqueuedTask> {
  const doc = normalizeDocument(params)
  await ensureCollection(indexName, [doc])
  await writeToCollection(indexName, () => request('POST', `${collectionPath(indexName)}/documents?action=upsert`, doc))
  return fakeTask(indexName)
}

/** A bulk import Typesense accepted with HTTP 200 and then refused, line by line. */
export class TypesenseImportError extends Error {
  constructor(
    public indexName: string,
    /** The first refusals, capped; `failed` is the exact count. */
    public failures: SearchImportFailure[],
    public total: number,
    public failed: number = failures.length,
  ) {
    const shown = failures.slice(0, 5).map(f => `#${String(f.id ?? f.line ?? '?')}: ${f.error}`).join('; ')
    const more = failed > 5 ? `; and ${failed - 5} more` : ''
    super(`[search/typesense] import into "${indexName}" rejected ${failed} of ${total} document(s): ${shown}${more}`)
  }
}

/** Default documents per `/documents/import` request. */
export const TYPESENSE_IMPORT_BATCH_SIZE = 1000
const MAX_IMPORT_ATTEMPTS = 4

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * One import request, retried while Typesense is busy.
 *
 * A node under write pressure answers 503 ("Not Ready or Lagging") or 429
 * rather than queueing, and a multi-hour import of tens of millions of
 * documents will meet that. Those, and a dropped connection, are retried with
 * backoff; anything else fails the import.
 */
async function postImportBatch(indexName: string, body: string, query: string): Promise<string> {
  const path = `${collectionPath(indexName)}/documents/import?${query}`
  for (let attempt = 1; ; attempt++) {
    let res: Response
    try {
      res = await fetch(`${baseUrl()}${path}`, {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'text/plain' },
        body,
        signal: AbortSignal.timeout(60_000),
      })
    }
    catch (error) {
      if (attempt >= MAX_IMPORT_ATTEMPTS) throw error
      await sleep(250 * 2 ** (attempt - 1))
      continue
    }
    const text = await res.text().catch(() => '')
    if (res.ok) return text
    if ((res.status === 503 || res.status === 429) && attempt < MAX_IMPORT_ATTEMPTS) {
      await sleep(250 * 2 ** (attempt - 1))
      continue
    }
    throw new TypesenseRequestError(res.status, 'POST', path, text)
  }
}

/** Documents from either source: objects as they are, or NDJSON lines parsed one at a time. */
async function* documentsFrom(source: SearchImportSource): AsyncGenerator<{ doc?: Record<string, unknown>, line: number, error?: string }> {
  let line = 0
  if (source instanceof ReadableStream) {
    const decoder = new TextDecoder()
    let buffered = ''
    const parse = (text: string) => {
      line++
      if (text.trim() === '') return undefined
      try {
        const doc = JSON.parse(text)
        if (!doc || typeof doc !== 'object' || Array.isArray(doc))
          return { line, error: 'not a JSON object' }
        return { doc: doc as Record<string, unknown>, line }
      }
      catch (error) {
        return { line, error: `invalid JSON: ${(error as Error).message}` }
      }
    }
    for await (const chunk of source as ReadableStream<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true })
      if (buffered.length > MAX_IMPORT_LINE_BYTES)
        throw new Error(`[search/typesense] NDJSON import line exceeds maximum length of ${MAX_IMPORT_LINE_BYTES} bytes`)
      let newline = buffered.indexOf('\n')
      while (newline !== -1) {
        const entry = parse(buffered.slice(0, newline).replace(/\r$/, ''))
        buffered = buffered.slice(newline + 1)
        if (entry) yield entry
        newline = buffered.indexOf('\n')
      }
      if (buffered.length > MAX_IMPORT_LINE_BYTES)
        throw new Error(`[search/typesense] NDJSON import line exceeds maximum length of ${MAX_IMPORT_LINE_BYTES} bytes`)
    }
    buffered += decoder.decode()
    if (buffered.length > 0) {
      const entry = parse(buffered)
      if (entry) yield entry
    }
    return
  }
  for await (const doc of source as AsyncIterable<Record<string, unknown>> | Iterable<Record<string, unknown>>) {
    line++
    if (!doc || typeof doc !== 'object' || Array.isArray(doc))
      yield { line, error: 'not a document object' }
    else
      yield { doc, line }
  }
}

interface ImportBatch { docs: Record<string, unknown>[], lines: number[] }

/**
 * Stream documents into a collection through `/documents/import`.
 *
 * Nothing is held beyond the batches in flight: at most `concurrency`
 * batches of `batchSize` documents, and the next document is not pulled from
 * the source until a slot frees, which is the back-pressure. The collection
 * is checked (and created, or its schema reconciled, from the first batch)
 * once per import, not once per batch. Typesense answers each line
 * separately behind its HTTP 200; every line is read, refusals are counted
 * exactly, the first `failureSampleSize` are kept, and with
 * `failureLogPath` every refusal is appended to that file as NDJSON.
 */
async function importDocuments(indexName: string, source: SearchImportSource, options: SearchImportOptions = {}): Promise<SearchImportResult> {
  return await streamImport(indexName, source, options, false)
}

async function streamImport(indexName: string, source: SearchImportSource, options: SearchImportOptions, collectionReady: boolean): Promise<SearchImportResult> {
  const batchSize = options.batchSize ?? TYPESENSE_IMPORT_BATCH_SIZE
  const concurrency = options.concurrency ?? 1
  const sampleSize = options.failureSampleSize ?? 20
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new TypeError('[search/typesense] `batchSize` must be a positive integer')
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new TypeError('[search/typesense] `concurrency` must be a positive integer')

  const query = new URLSearchParams({ action: options.action ?? 'upsert', ...options.params }).toString()
  const failureLog = options.failureLogPath ? Bun.file(options.failureLogPath).writer() : undefined
  const result: SearchImportResult = { imported: 0, failed: 0, failureSample: [] }
  if (options.failureLogPath) result.failureLogPath = options.failureLogPath

  const recordFailure = (failure: SearchImportFailure) => {
    result.failed++
    if (result.failureSample.length < sampleSize) result.failureSample.push(failure)
    failureLog?.write(`${JSON.stringify(failure)}\n`)
  }

  let ready = collectionReady
  const inFlight = new Set<Promise<void>>()
  let firstError: unknown

  const send = async (batch: ImportBatch) => {
    if (!ready) {
      await ensureCollection(indexName, batch.docs)
      ready = true
    }
    const text = await writeToCollection(indexName, () => postImportBatch(indexName, batch.docs.map(d => JSON.stringify(d)).join('\n'), query))
    const lines = text.split('\n').filter(entry => entry.trim() !== '')
    batch.docs.forEach((doc, i) => {
      let outcome: { success?: boolean, error?: string }
      try {
        outcome = lines[i] === undefined ? { success: false, error: 'no result line for this document' } : JSON.parse(lines[i]!)
      }
      catch {
        outcome = { success: false, error: lines[i] }
      }
      if (outcome.success === true) result.imported++
      else recordFailure({ line: batch.lines[i], id: doc.id, error: outcome.error ?? 'not written' })
    })
    options.onProgress?.({ imported: result.imported, failed: result.failed })
  }

  const dispatch = async (batch: ImportBatch) => {
    // The first batch creates or reconciles the collection; the rest wait for it.
    if (!ready) {
      await send(batch)
      return
    }
    const pending: Promise<void> = send(batch)
      .catch((error) => { firstError ??= error })
      .finally(() => { inFlight.delete(pending) })
    inFlight.add(pending)
    while (inFlight.size >= concurrency) await Promise.race(inFlight)
  }

  try {
    let batch: ImportBatch = { docs: [], lines: [] }
    for await (const entry of documentsFrom(source)) {
      if (firstError) break
      if (entry.error || !entry.doc) {
        recordFailure({ line: entry.line, error: entry.error ?? 'not a document' })
        continue
      }
      batch.docs.push(normalizeDocument(entry.doc))
      batch.lines.push(entry.line)
      if (batch.docs.length >= batchSize) {
        await dispatch(batch)
        batch = { docs: [], lines: [] }
      }
    }
    if (batch.docs.length > 0 && !firstError) await dispatch(batch)
    await Promise.all(inFlight)
  }
  finally {
    await failureLog?.end()
  }

  if (firstError) throw firstError
  return result
}

/**
 * Upsert an array, on top of the streamed import.
 *
 * The schema is still reconciled from every document in the array (they are
 * all in memory anyway), and a refusal still throws, with the exact count and
 * the first reasons. For more than fits comfortably in memory, use
 * `importDocuments` with an iterable or a stream.
 */
async function addDocuments(indexName: string, params: Record<string, unknown>[]): Promise<EnqueuedTask> {
  if (!Array.isArray(params)) throw new TypeError('[search/typesense] addDocuments requires an array of documents')
  if (params.length === 0) return fakeTask(indexName)

  await ensureCollection(indexName, params.map(normalizeDocument))
  const result = await streamImport(indexName, params, {}, true)
  if (result.failed > 0)
    throw new TypesenseImportError(indexName, result.failureSample, params.length, result.failed)

  return fakeTask(indexName)
}

async function deleteDocument(indexName: string, id: number): Promise<EnqueuedTask> {
  await request('DELETE', `${collectionPath(indexName)}/documents/${encodeURIComponent(String(id))}`)
  return fakeTask(indexName)
}

/**
 * Delete the documents matching a filter.
 *
 * This used to call `deleteIndex`, so asking to delete the drafts dropped the
 * whole collection - every document and the schema with it.
 */
async function deleteDocuments(indexName: string, filters: string | string[]): Promise<EnqueuedTask> {
  const filterBy = convertToFilterBy(filters)
  if (!filterBy)
    throw new Error(`[search/typesense] deleteDocuments on "${indexName}" needs a filter. Use deleteAllDocuments to empty the collection.`)

  await request('DELETE', `${collectionPath(indexName)}/documents?${new URLSearchParams({ filter_by: filterBy })}`)
  return fakeTask(indexName)
}

/** Empty the collection and keep its schema. `truncate` needs Typesense 28 or later. */
async function deleteAllDocuments(indexName: string): Promise<EnqueuedTask> {
  try {
    await request('DELETE', `${collectionPath(indexName)}/documents?truncate=true`)
  }
  catch (error) {
    if (!isNotFound(error)) throw error
  }
  return fakeTask(indexName)
}

/**
 * Drop the collection. One that is already gone is fine; anything else - an
 * auth failure, the node down - used to be logged at debug level and reported
 * as success.
 */
async function deleteIndex(indexName: string): Promise<EnqueuedTask> {
  try {
    await request('DELETE', collectionPath(indexName))
  }
  catch (error) {
    if (!isNotFound(error)) throw error
    log.debug(`[search/typesense] deleteIndex ${indexName}: already absent`)
  }
  indexSettings.delete(indexName)
  declaredReady.delete(indexName)
  return fakeTask(indexName)
}

/**
 * Create the collection, using the caller's settings and sample document to
 * type and mark the fields.
 *
 * These two arguments used to be dropped on the floor, and that made calling
 * createIndex actively harmful: it created a collection carrying nothing but
 * `id`, and because ensureCollection returns early when the collection already
 * exists, the addDocuments call that followed could no longer add the fields.
 * Documents imported fine and every query came back
 * "Could not find a field named `name` in the schema".
 */
async function createIndex(name: string, options?: CreateIndexOptions): Promise<EnqueuedTask> {
  /*
   * A declared schema is the collection, verbatim: no type is inferred, no
   * field becomes a facet because it is filterable, and later writes never
   * PATCH it. An existing collection is left exactly as it is; changing a
   * declared schema means building a new collection (search:reindex --swap).
   */
  if (options?.schema) {
    if (declaredSchemas.get(name) !== options.schema) {
      validateSearchSchema(name, options.schema)
      declaredSchemas.set(name, options.schema)
      declaredReady.delete(name)
    }
    rememberSettings(name, options.settings)
    await ensureDeclaredCollection(name, options.schema)
    return fakeTask(name)
  }

  const sample = options?.sampleDocument
  await ensureCollection(name, sample ? [normalizeDocument(sample)] : undefined, options?.settings)
  return fakeTask(name)
}

async function getIndex(name: string): Promise<Index<Record<string, any>>> {
  const collection = await request<Record<string, unknown>>('GET', collectionPath(name))
  return collection as unknown as Index<Record<string, any>>
}

/**
 * Remember the settings, and apply them to the collection if it exists. If it
 * does not, the first write creates it with them.
 */
async function updateSettings(index: string, settings: Settings): Promise<EnqueuedTask> {
  await ensureCollection(index, undefined, settings)
  return fakeTask(index)
}

function settingUpdater(key: 'filterableAttributes' | 'searchableAttributes' | 'sortableAttributes' | 'displayedAttributes') {
  return (index: string, attributes: string[] | null): Promise<EnqueuedTask> =>
    updateSettings(index, { [key]: attributes ?? [] })
}

async function getSearchableAttributes(index: string): Promise<string[]> {
  const col = await request<TypesenseCollection>('GET', collectionPath(index))
  return (col.fields ?? []).map(f => f.name).filter(n => n !== 'id')
}

async function getFilterableAttributes(index: string): Promise<string[]> {
  const col = await request<TypesenseCollection>('GET', collectionPath(index))
  return (col.fields ?? []).filter(f => f.facet).map(f => f.name)
}

async function getSortableAttributes(index: string): Promise<string[]> {
  const col = await request<TypesenseCollection>('GET', collectionPath(index))
  return (col.fields ?? []).filter(f => f.sort).map(f => f.name)
}

async function getDisplayedAttributes(index: string): Promise<string[]> {
  return getSearchableAttributes(index)
}

async function getSettings(index: string): Promise<Settings> {
  const col = await request<TypesenseCollection>('GET', collectionPath(index))
  const fields = col.fields ?? []
  const searchable = fields.map(f => f.name).filter(n => n !== 'id')
  return {
    searchableAttributes: searchable,
    filterableAttributes: fields.filter(f => f.facet).map(f => f.name),
    sortableAttributes: fields.filter(f => f.sort).map(f => f.name),
    displayedAttributes: searchable,
  }
}

/**
 * A setting Typesense has no index-level equivalent for. These answered a
 * successful task and did nothing, so `updateRankingRules()` or
 * `resetSettings()` reported success with nothing changed; a getter returned
 * an empty object, as if the index had no such setting.
 */
function unsupported(feature: string, hint: string): never {
  return unsupportedFeature('typesense', feature, hint)
}

const perQuery = 'Typesense has no index-level setting for it: it is a search parameter (`num_typos`, `sort_by`, `group_by`, `facet_by`, ...). Pass it per search, or store it once with upsertPreset() and search with `{ preset: name }`.'
const viaSchema = 'Typesense derives it from the collection schema: declare it in the model\'s useSearch trait.'

/** Every collection, in the shape `listAllIndexes()` returns for the other drivers. */
async function listAllIndexes(): Promise<IndexesResults<Index[]>> {
  const collections = await request<Array<Record<string, unknown>>>('GET', '/collections')
  const results = collections.map(collection => ({ ...collection, uid: collection.name, primaryKey: 'id' }))
  return { results, offset: 0, limit: results.length, total: results.length } as unknown as IndexesResults<Index[]>
}

/** One document by id. It returned a fake "succeeded" task, never the document. */
async function getDocument<T extends Record<string, any> = Record<string, unknown>>(indexName: string, id: number | string): Promise<T> {
  return await request<T>('GET', `${collectionPath(indexName)}/documents/${encodeURIComponent(String(id))}`)
}

/*
 * Synonyms, curation and presets.
 *
 * Typesense 30 moved synonyms out of collections into top-level synonym
 * sets, and overrides into curation sets, both linked to a collection through
 * its `synonym_sets` / `curation_sets` schema properties (see #3552 for the
 * release notes). On upgrade it migrates each collection's definitions into
 * sets named `<collection>_synonyms_index` and `<collection>_curations_index`,
 * so those are the names used here, and migrated definitions are found. The
 * server's version is read once from `/debug`; servers before 30 keep the
 * per-collection routes.
 */

let serverMajorVersion: Promise<number> | null = null

/** The server's major version. One that cannot be read is taken to be current (30). */
function majorVersion(): Promise<number> {
  serverMajorVersion ??= request<{ version?: string }>('GET', '/debug')
    .then(({ version }) => {
      const major = Number.parseInt(String(version ?? ''), 10)
      return Number.isFinite(major) ? major : 30
    })
    .catch((error) => {
      serverMajorVersion = null
      log.debug(`[search/typesense] could not read the server version (${(error as Error).message}); assuming 30 or later`)
      return 30
    })
  return serverMajorVersion
}

const usesSets = async (): Promise<boolean> => (await majorVersion()) >= 30

function synonymSetName(index: string): string {
  return `${index}_synonyms_index`
}

function curationSetName(index: string): string {
  return `${index}_curations_index`
}

/** Link a set to the collection, keeping whatever sets it already has. */
async function linkSet(index: string, property: 'synonym_sets' | 'curation_sets', name: string): Promise<void> {
  const collection = await request<Record<string, unknown>>('GET', collectionPath(index))
  const linked = Array.isArray(collection[property]) ? collection[property] as string[] : []
  if (linked.includes(name)) return
  await request('PATCH', collectionPath(index), { [property]: [...linked, name] })
}

/** Create the set if it is not there yet; the docs do not say an item write creates it. */
async function ensureSet(kind: 'synonym_sets' | 'curation_sets', name: string): Promise<void> {
  try {
    await request('GET', `/${kind}/${encodeURIComponent(name)}`)
  }
  catch (error) {
    if (!isNotFound(error)) throw error
    await request('PUT', `/${kind}/${encodeURIComponent(name)}`, { items: [] })
  }
}

interface TypesenseSynonym { id: string, synonyms: string[], root?: string }

/**
 * Synonyms in the contract's shape - `{ word: [words it also finds] }`: a
 * one-way entry (`root`) is its root's; a multi-way entry gives each word the
 * others.
 */
function toContractSynonyms(entries: TypesenseSynonym[]): Synonyms {
  const synonyms: Record<string, string[]> = {}
  for (const entry of entries) {
    if (entry.root) {
      synonyms[entry.root] = [...(synonyms[entry.root] ?? []), ...entry.synonyms]
      continue
    }
    for (const word of entry.synonyms)
      synonyms[word] = [...(synonyms[word] ?? []), ...entry.synonyms.filter(other => other !== word)]
  }
  return synonyms as Synonyms
}

/** The contract's synonyms as one one-way entry per word. */
function toSynonymItems(synonyms: Synonyms): TypesenseSynonym[] {
  return Object.entries((synonyms ?? {}) as Record<string, string[]>)
    .filter(([, others]) => others?.length)
    .map(([word, others]) => ({ id: `stacks-${word}`, root: word, synonyms: others }))
}

async function getSynonyms(indexName: string): Promise<Synonyms> {
  if (await usesSets()) {
    try {
      const set = await request<{ items?: TypesenseSynonym[] }>('GET', `/synonym_sets/${encodeURIComponent(synonymSetName(indexName))}`)
      return toContractSynonyms(set.items ?? [])
    }
    catch (error) {
      if (isNotFound(error)) return {} as Synonyms
      throw error
    }
  }
  const result = await request<{ synonyms?: TypesenseSynonym[] }>('GET', `${collectionPath(indexName)}/synonyms`)
  return toContractSynonyms(result.synonyms ?? [])
}

/** Replace the index's synonyms. On Typesense 30 that is one set write, then the link. */
async function updateSynonyms(indexName: string, synonyms: Synonyms): Promise<EnqueuedTask> {
  const items = toSynonymItems(synonyms)
  if (await usesSets()) {
    const name = synonymSetName(indexName)
    await request('PUT', `/synonym_sets/${encodeURIComponent(name)}`, { items })
    await linkSet(indexName, 'synonym_sets', name)
    return fakeTask(indexName)
  }
  await resetSynonyms(indexName)
  for (const { id, ...entry } of items)
    await request('PUT', `${collectionPath(indexName)}/synonyms/${encodeURIComponent(id)}`, entry)
  return fakeTask(indexName)
}

async function resetSynonyms(indexName: string): Promise<EnqueuedTask> {
  if (await usesSets()) {
    try {
      await request('GET', `/synonym_sets/${encodeURIComponent(synonymSetName(indexName))}`)
    }
    catch (error) {
      if (isNotFound(error)) return fakeTask(indexName)
      throw error
    }
    // Emptied rather than deleted, so the collection's link stays valid.
    await request('PUT', `/synonym_sets/${encodeURIComponent(synonymSetName(indexName))}`, { items: [] })
    return fakeTask(indexName)
  }
  const result = await request<{ synonyms?: TypesenseSynonym[] }>('GET', `${collectionPath(indexName)}/synonyms`)
  for (const set of result.synonyms ?? [])
    await request('DELETE', `${collectionPath(indexName)}/synonyms/${encodeURIComponent(set.id)}`)
  return fakeTask(indexName)
}

interface TypesenseCuration {
  id: string
  rule?: { query?: string, match?: 'exact' | 'contains', filter_by?: string }
  includes?: Array<{ id: string, position: number }>
  excludes?: Array<{ id: string }>
  filter_curated_hits?: boolean
  stop_processing?: boolean
  remove_matched_tokens?: boolean
}

function toCurationItem(curation: SearchCuration): Omit<TypesenseCuration, 'id'> {
  if (!curation?.id)
    throw new TypeError('[search/typesense] a curation needs an `id`')
  if (!curation.query && !curation.filterBy)
    throw new TypeError(`[search/typesense] curation "${curation.id}" needs a \`query\` or a \`filterBy\` to apply to`)
  for (const pin of curation.pin ?? []) {
    if (!pin?.id || !Number.isInteger(pin.position) || pin.position < 1)
      throw new TypeError(`[search/typesense] curation "${curation.id}": every pin needs a document id and a 1-based position`)
  }
  const rule: TypesenseCuration['rule'] = {}
  if (curation.query) {
    rule.query = curation.query
    rule.match = curation.match ?? 'exact'
  }
  if (curation.filterBy) rule.filter_by = curation.filterBy
  const item: Omit<TypesenseCuration, 'id'> = { rule }
  if (curation.pin?.length) item.includes = curation.pin.map(pin => ({ id: String(pin.id), position: pin.position }))
  if (curation.hide?.length) item.excludes = curation.hide.map(id => ({ id: String(id) }))
  if (curation.filterCuratedHits !== undefined) item.filter_curated_hits = curation.filterCuratedHits
  if (curation.stopProcessing !== undefined) item.stop_processing = curation.stopProcessing
  if (curation.removeMatchedTokens !== undefined) item.remove_matched_tokens = curation.removeMatchedTokens
  return item
}

function fromCurationItem(item: TypesenseCuration): SearchCuration {
  const curation: SearchCuration = { id: item.id }
  if (item.rule?.query) curation.query = item.rule.query
  if (item.rule?.match) curation.match = item.rule.match
  if (item.rule?.filter_by) curation.filterBy = item.rule.filter_by
  if (item.includes?.length) curation.pin = item.includes.map(pin => ({ id: pin.id, position: pin.position }))
  if (item.excludes?.length) curation.hide = item.excludes.map(entry => entry.id)
  if (item.filter_curated_hits !== undefined) curation.filterCuratedHits = item.filter_curated_hits
  if (item.stop_processing !== undefined) curation.stopProcessing = item.stop_processing
  if (item.remove_matched_tokens !== undefined) curation.removeMatchedTokens = item.remove_matched_tokens
  return curation
}

async function listCurations(index: string): Promise<SearchCuration[]> {
  if (await usesSets()) {
    try {
      const set = await request<{ items?: TypesenseCuration[] }>('GET', `/curation_sets/${encodeURIComponent(curationSetName(index))}`)
      return (set.items ?? []).map(fromCurationItem)
    }
    catch (error) {
      if (isNotFound(error)) return []
      throw error
    }
  }
  const result = await request<{ overrides?: TypesenseCuration[] }>('GET', `${collectionPath(index)}/overrides`)
  return (result.overrides ?? []).map(fromCurationItem)
}

/** Pin and hide documents for a query: a curation set item on Typesense 30, an override before it. */
async function upsertCuration(index: string, curation: SearchCuration): Promise<SearchCuration> {
  const item = toCurationItem(curation)
  if (await usesSets()) {
    const name = curationSetName(index)
    await ensureSet('curation_sets', name)
    await request('PUT', `/curation_sets/${encodeURIComponent(name)}/items/${encodeURIComponent(curation.id)}`, item)
    await linkSet(index, 'curation_sets', name)
  }
  else {
    await request('PUT', `${collectionPath(index)}/overrides/${encodeURIComponent(curation.id)}`, item)
  }
  return fromCurationItem({ id: curation.id, ...item })
}

async function deleteCuration(index: string, id: string): Promise<void> {
  const path = await usesSets()
    ? `/curation_sets/${encodeURIComponent(curationSetName(index))}/items/${encodeURIComponent(id)}`
    : `${collectionPath(index)}/overrides/${encodeURIComponent(id)}`
  try {
    await request('DELETE', path)
  }
  catch (error) {
    if (!isNotFound(error)) throw error
  }
}

/**
 * Search parameters as a preset stores them: Typesense's own names, with the
 * contract's portable `filter`, `sort`, `queryBy` and `limit` translated.
 * Paging is not filled in, so a preset only ever carries what it was given.
 */
function presetValue(params: SearchEngineSearchParams): Record<string, string> {
  const value: Record<string, string> = {}
  const q = params.q ?? params.query
  if (q !== undefined) value.q = String(q)
  const queryBy = queryByFrom(params)
  if (queryBy) value.query_by = queryBy
  const filterBy = combineFilterBy(params.filter_by as string | undefined, params.filter)
  if (filterBy) value.filter_by = filterBy
  const sortBy = (params.sort_by as string | undefined) || sortToList('typesense', params.sort).join(',')
  if (sortBy) value.sort_by = sortBy
  const limit = params.limit ?? params.perPage
  if (limit !== undefined) value.per_page = String(limit)
  for (const [key, raw] of Object.entries(params)) {
    if (PORTABLE_KEYS.has(key) || raw === undefined || raw === null) continue
    value[key] = passThroughValue(key, raw)
  }
  if (params.geo)
    throw new TypeError('[search/typesense] a preset cannot store `geo`: the point changes per search, so pass it with the search')
  return value
}

async function upsertPreset(name: string, params: SearchEngineSearchParams): Promise<SearchPreset> {
  if (!name) throw new TypeError('[search/typesense] a preset needs a name')
  const value = presetValue(params ?? {})
  await request('PUT', `/presets/${encodeURIComponent(name)}`, { value })
  return { name, params: value }
}

async function getPreset(name: string): Promise<SearchPreset | null> {
  try {
    const preset = await request<{ name?: string, value?: Record<string, unknown> }>('GET', `/presets/${encodeURIComponent(name)}`)
    return { name: preset.name ?? name, params: preset.value ?? {} }
  }
  catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

async function listPresets(): Promise<SearchPreset[]> {
  const { presets } = await request<{ presets?: Array<{ name: string, value?: Record<string, unknown> }> }>('GET', '/presets')
  return (presets ?? []).map(preset => ({ name: preset.name, params: preset.value ?? {} }))
}

async function deletePreset(name: string): Promise<void> {
  try {
    await request('DELETE', `/presets/${encodeURIComponent(name)}`)
  }
  catch (error) {
    if (!isNotFound(error)) throw error
  }
}

const typesense: SearchEngineDriver = {
  client: () => ({}) as ReturnType<SearchEngineDriver['client']>,
  capabilities: {
    aliases: true,
    curation: true,
    presets: true,
    streamingImport: true,
    keys: { manage: true, scoped: true },
    multiSearch: { union: true, isolatedErrors: true },
    geo: { radius: true, box: true, sort: true, precision: true },
  },
  resetClient: () => {
    _config = null
    indexSettings.clear()
    declaredSchemas.clear()
    declaredReady.clear()
    serverMajorVersion = null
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
  updateIndex: async () => unsupported('updateIndex (changing the primary key)', 'A Typesense collection\'s key is always `id`.'),
  listAllIndexes,
  listAllIndices: listAllIndexes,

  addDocument,
  addDocuments,
  importDocuments,
  updateDocument: (indexName, doc) => addDocument(indexName, doc as Record<string, unknown>),
  updateDocuments: (indexName, docs) => addDocuments(indexName, docs as Record<string, unknown>[]),
  deleteDocument,
  deleteDocuments,
  deleteAllDocuments,
  getDocument,

  getFilterableAttributes,
  updateFilterableAttributes: settingUpdater('filterableAttributes'),
  resetFilterableAttributes: index => updateSettings(index, { filterableAttributes: [] }),

  updateDisplayedAttributes: settingUpdater('displayedAttributes'),
  resetDisplayedAttributes: async () => unsupported('resetDisplayedAttributes', viaSchema),
  getDisplayedAttributes,

  updateSearchableAttributes: settingUpdater('searchableAttributes'),
  resetSearchableAttributes: async () => unsupported('resetSearchableAttributes', viaSchema),
  getSearchableAttributes,

  updateSortableAttributes: settingUpdater('sortableAttributes'),
  resetSortableAttributes: async () => unsupported('resetSortableAttributes', viaSchema),
  getSortableAttributes,

  getSettings,
  updateSettings,
  resetSettings: async () => unsupported('resetSettings', viaSchema),

  getPagination: async () => unsupported('Index pagination settings', perQuery),
  updatePagination: async () => unsupported('Index pagination settings', perQuery),
  resetPagination: async () => unsupported('Index pagination settings', perQuery),

  getSynonyms,
  updateSynonyms,
  resetSynonyms,

  listCurations,
  upsertCuration,
  deleteCuration,
  upsertPreset,
  getPreset,
  listPresets,
  deletePreset,

  getRankingRules: async () => unsupported('Ranking rules', perQuery),
  updateRankingRules: async () => unsupported('Ranking rules', perQuery),
  resetRankingRules: async () => unsupported('Ranking rules', perQuery),

  getDistinctAttribute: async () => unsupported('A distinct attribute', perQuery),
  updateDistinctAttribute: async () => unsupported('A distinct attribute', perQuery),
  resetDistinctAttribute: async () => unsupported('A distinct attribute', perQuery),

  getFaceting: async () => unsupported('Faceting settings', perQuery),
  updateFaceting: async () => unsupported('Faceting settings', perQuery),
  resetFaceting: async () => unsupported('Faceting settings', perQuery),

  getTypoTolerance: async () => unsupported('Typo tolerance settings', perQuery),
  updateTypoTolerance: async () => unsupported('Typo tolerance settings', perQuery),
  resetTypoTolerance: async () => unsupported('Typo tolerance settings', perQuery),

  getDictionary: async () => unsupported('Custom dictionaries', 'Typesense has no equivalent.'),
  updateDictionary: async () => unsupported('Custom dictionaries', 'Typesense has no equivalent.'),
  resetDictionary: async () => unsupported('Custom dictionaries', 'Typesense has no equivalent.'),
}

export default typesense
