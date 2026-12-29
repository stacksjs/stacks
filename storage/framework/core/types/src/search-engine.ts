import type {
  Dictionary,
  DocumentOptions,
  EnqueuedTask,
  Faceting,
  Hits,
  Index,
  IndexesResults,
  IndexOptions,
  Meilisearch,
  Settings as MeilisearchOptions,
  PaginationSettings,
  DocumentOptions as RecordOptions,
  SearchParams,
  SearchResponse,
  Settings,
  Synonyms,
  TypoTolerance,
} from 'meilisearch'
import type { SearchIndexRegistry } from './index'
import type { MaybePromise } from './promise'

/**
 * Known search index name with autocomplete from searchable models (`useSearch`),
 * while staying open to dynamic or ad-hoc index names.
 */
// eslint-disable-next-line ts/no-empty-object-type -- `(string & {})` preserves index autocomplete
export type SearchIndexName = keyof SearchIndexRegistry extends never
  ? string
  : (keyof SearchIndexRegistry & string) | (string & {})

/** Document row shape for a registered searchable index, or `Record<string, unknown>` when ad-hoc. */
export type SearchDocumentFor<TIndex extends string> =
  TIndex extends keyof SearchIndexRegistry
    ? SearchIndexRegistry[TIndex] extends object
      ? SearchIndexRegistry[TIndex]
      : Record<string, unknown>
    : Record<string, unknown>

// type Search = any
// type Page = any
// type Pages = Page[]
// type Filter = any
// type Filters = Filter[]
// type Result = any
// type Results = Result[]
// type SearchFilter = any
// type SearchFilters = SearchFilter[]
// type Sorts = any
// type Sort = any

export interface SearchEngineOptions {
  /**
   * **Search Engine Driver**
   *
   * The search engine to utilize. Set it with `SEARCH_ENGINE_DRIVER`.
   *
   * @default 'meilisearch'
   * @see https://stacksjs.com/docs/search-engine
   */
  driver: 'meilisearch' | 'algolia' | 'opensearch' | 'typesense' | 'zig-search' | 'database' | 'collection' | 'null'

  opensearch?: {
    host: string
    protocol: 'http' | 'https'
    port: number
    auth: string
  }

  meilisearch?: {
    host: string
    protocol?: number
    port?: number
    auth?: string
    apiKey: string
  }

  algolia?: {
    appId: string
    apiKey: string
    searchOnlyApiKey?: string
  }

  typesense?: {
    host?: string
    port?: number
    protocol?: string
    apiKey?: string
  }

  zigSearch?: {
    mode?: 'server' | 'embedded'
    /** Full base URL (e.g. `https://pool.searchhq.org`). Overrides `protocol`, `host` and `port` when set. */
    url?: string
    host?: string
    port?: number
    protocol?: 'http' | 'https'
    apiKey?: string
    namespace?: string
    dataDir?: string
    bindingPath?: string
  }

  filters?: {
    [key: string]: string
  }

  /**
   * The number of hits to be returned per page.
   *
   * @default number 20
   */
  perPage?: number
}

export type SearchEngineConfig = Partial<SearchEngineOptions>

/**
 * Options for creating an index.
 *
 * Meilisearch is schemaless and only ever needed `primaryKey`. Typesense and
 * OpenSearch are not: a collection has to declare its fields, their types, and
 * which ones can be faceted or sorted, and it cannot be extended afterwards.
 *
 * Without somewhere to put that, those drivers created a collection holding
 * `id` and nothing else. Documents imported cleanly and then every query
 * failed with "Could not find a field named ... in the schema".
 *
 * Both extra fields are optional and ignored by schemaless engines.
 */
export interface CreateIndexOptions extends IndexOptions {
  /** Which attributes are searchable, filterable, sortable and displayed. */
  settings?: Settings
  /** A representative document, used to infer each field's type. */
  sampleDocument?: Record<string, unknown>
  /**
   * The collection's fields and options, declared rather than inferred.
   *
   * When given, a schema-ful engine creates the collection from it verbatim and
   * never infers or patches its fields; `settings` and `sampleDocument` no
   * longer shape it. Schemaless engines map the parts they have an equivalent
   * for. See {@link SearchCollectionSchema}.
   */
  schema?: SearchCollectionSchema
}

/** The field types a declared search schema may use (Typesense's names). */
export type SearchFieldType =
  | 'string'
  | 'string[]'
  | 'int32'
  | 'int32[]'
  | 'int64'
  | 'int64[]'
  | 'float'
  | 'float[]'
  | 'bool'
  | 'bool[]'
  | 'geopoint'
  | 'geopoint[]'
  | 'object'
  | 'object[]'
  | 'string*'
  | 'auto'

/** One field of a declared search schema. */
export interface SearchSchemaField {
  name: string
  type: SearchFieldType
  /** Count values for faceting. Off unless declared: a filterable field is not a facet. */
  facet?: boolean
  /** `false` stores the field for display without indexing it (no memory for its index). */
  index?: boolean
  /** Allow sorting by the field. */
  sort?: boolean
  /** The field may be missing from a document. */
  optional?: boolean
  /** Infix (substring) search on the field. */
  infix?: boolean
  /** Tokenizer locale, e.g. `de` or `ja`. */
  locale?: string
  /** `false` indexes the field without storing it on disk. */
  store?: boolean
}

/**
 * A search collection declared up front.
 *
 * Inferring a schema from a sample document cannot produce a `geopoint` (a
 * `[lat, lng]` pair reads as `float[]`), made every filterable field a facet,
 * and had nowhere to say a display-only field should not be indexed. Declare
 * the schema when any of that matters.
 */
export interface SearchCollectionSchema {
  fields: SearchSchemaField[]
  /** Stemming language (e.g. `'en'`, `'de'`, `'fr'`), honoured by drivers that support per-collection stemming. */
  stem?: string
  /** A numeric, non-optional field ordering hits when relevance ties. */
  defaultSortingField?: string
  /** Characters that split tokens, beyond whitespace. */
  tokenSeparators?: string[]
  /** Symbols indexed as part of tokens rather than dropped. */
  symbolsToIndex?: string[]
}

/**
 * A search filter, in one of three shapes.
 *
 * - A **string** is already written in the engine's own filter syntax
 *   (Meilisearch `status = 'published'`, Typesense `status:=published`,
 *   Algolia `status:published`, OpenSearch query-string) and is passed through
 *   untouched.
 * - An **array of strings** is several such clauses, all of which must match.
 *   Meilisearch additionally reads a nested array as an OR group, as its own
 *   API does.
 * - An **object** maps field names to the value each must equal (an array
 *   value means "any of these"). This is the only portable form: every driver
 *   translates it into its own syntax, validating the field names and escaping
 *   the values, so it is the one to build from user input.
 */
export type SearchFilter = string | Array<string | string[]> | Record<string, unknown>

/**
 * A sort order: engine syntax (`'price:asc'`), a list of those, or a
 * `{ field: 'asc' | 'desc' }` map.
 */
export type SearchSort = string | string[] | Record<string, string>

/** A point on the globe, in degrees. */
export interface GeoPoint {
  lat: number
  lng: number
}

/**
 * A portable geo search: within a radius or a bounding box, nearest first.
 *
 * Combines with the text query, the caller's `filter` (both must hold) and the
 * caller's `sort` (the distance order comes after the caller's own rules, so
 * `sort: '_text_match(buckets: 10):desc'` ranks by relevance bucket first and
 * distance within a bucket).
 */
export interface SearchGeoParams {
  /** The geopoint field. Meilisearch always reads `_geo`, whatever is named here. */
  field: string
  /** The point to measure from. Needed for `radiusKm` and for sorting. */
  near?: GeoPoint
  /** Only documents within this many kilometres of `near`. */
  radiusKm?: number
  /** Only documents inside `[south, west, north, east]` (min lat, min lng, max lat, max lng). */
  box?: [number, number, number, number]
  /**
   * Order by distance from `near`. Defaults to `'asc'` (nearest first) when
   * `near` is given; `false` filters by radius without ordering by distance.
   */
  sort?: 'asc' | 'desc' | false
  /** Treat distances within the same `precisionKm` bucket as equal, so a later sort rule breaks the tie. */
  precisionKm?: number
}

/**
 * What a driver can do beyond the core contract. A member called for a
 * feature reported `false` here throws `SearchFeatureUnsupportedError`.
 */
export interface SearchEngineCapabilities {
  /** `listCurations`, `upsertCuration`, `deleteCuration`: pinned and hidden results per query. */
  curation: boolean
  /** `upsertPreset`, `getPreset`, `listPresets`, `deletePreset`, applied with the `preset` search parameter. */
  presets: boolean
  /** `importDocuments`: a streamed bulk import with bounded memory. */
  streamingImport: boolean
  /** `upsertAlias`, `getAlias`, `listAliases`, `deleteAlias`, and so `search:reindex --swap`. */
  aliases: boolean
  keys: {
    /** `createSearchKey`, `listSearchKeys`, `revokeSearchKey`. */
    manage: boolean
    /** `createScopedSearchKey`. */
    scoped: boolean
  }
  multiSearch: {
    /** Merge every search's hits into one ranked list (`options.union`). */
    union: boolean
    /** One failing search leaves the others' results intact. When false, a failure marks every result. */
    isolatedErrors: boolean
  }
  geo: {
    radius: boolean
    box: boolean
    sort: boolean
    /** Distance buckets (`precisionKm`). */
    precision: boolean
  }
}

/**
 * The parameters every driver's `search()` reads.
 *
 * The ORM's `Model.search()` builder sends `{ q, limit, offset, filter }`, and
 * the drivers used to each read their own subset of names - Meilisearch only
 * `query` / `page` / `perPage` and an object filter - so a model search
 * returned the first page of the whole index whatever was asked. These are the
 * names all of them honour.
 *
 * Paging is `limit` + `offset`, or `perPage` + `page` (1-based). When both are
 * given, `limit` / `offset` win.
 *
 * Unlisted keys are driver-specific extras, handed to the engine unchanged:
 * Typesense's `prefix`, `num_typos`, `query_by_weights`, `group_by`,
 * `facet_by`, ...; Meilisearch's `attributesToRetrieve`, ... An array value is
 * sent as a comma-separated list, as Typesense expects.
 */
export interface SearchEngineSearchParams {
  /** The search text. An empty or missing query matches everything. */
  q?: string
  /** Alias of `q`. */
  query?: string
  /** How many hits to return. Defaults to the config's `perPage`, else 20. */
  limit?: number
  /** How many hits to skip. */
  offset?: number
  /** 1-based page number, used when `offset` is not given. */
  page?: number
  /** Alias of `limit`, used when `limit` is not given. */
  perPage?: number
  filter?: SearchFilter
  sort?: SearchSort
  /**
   * Narrow by and order by distance from a point, on a field declared as a
   * geopoint. Portable: every driver with geo search translates it, and one
   * without throws `SearchFeatureUnsupportedError` rather than ignoring it.
   */
  geo?: SearchGeoParams
  /** Typesense: the fields to search (required by Typesense). */
  query_by?: string | string[]
  /** Alias of `query_by`. */
  queryBy?: string | string[]
  [key: string]: unknown
}

/**
 * What the engine said about one hit, besides the document itself.
 *
 * Read from `hit._meta`. A driver whose engine has no equivalent for a field
 * leaves it undefined; `raw` is the engine's own per-hit envelope minus the
 * document, for anything not mapped here.
 */
export interface SearchHitMeta {
  /** The engine's text-match score (Typesense `text_match`). Higher is better. */
  textMatch?: number
  /** The breakdown behind `textMatch` (Typesense `text_match_info`). */
  textMatchInfo?: Record<string, unknown>
  /** Distance in metres from each geo-sorted point, keyed by field (Typesense `geo_distance_meters`). */
  geoDistanceMeters?: Record<string, number>
  /** Highlighted snippets, in the engine's own shape. */
  highlights?: unknown
  /** The engine's per-hit envelope without the document. */
  raw?: Record<string, unknown>
}

/** A hit: the stored document, plus `_meta` when the engine reported ranking data. */
export type SearchHit<T extends object = Record<string, unknown>> = T & { _meta?: SearchHitMeta }

/** One faceted field's value counts. */
export interface SearchFacetCount {
  field: string
  counts: Array<{ value: string, count: number, highlighted?: string }>
  /** Numeric stats (min, max, avg, sum), when the engine computes them. */
  stats?: Record<string, number>
}

/** A group of hits sharing the values of the `group_by` fields. */
export interface SearchHitGroup<T extends object = Record<string, unknown>> {
  groupKey: unknown[]
  found?: number
  hits: Array<SearchHit<T>>
}

/**
 * What every driver's `search()` resolves to.
 *
 * The Meilisearch response shape every caller already reads (`hits`,
 * `estimatedTotalHits`, `limit`, `offset`, ...), with hit metadata on each
 * hit and the facet counts and groups an engine may add. Hits are still the
 * documents themselves, so code that reads them as plain documents is
 * unaffected.
 */
export type SearchEngineSearchResponse<T extends object = Record<string, unknown>> = Omit<SearchResponse<T>, 'hits'> & {
  hits: Array<SearchHit<T>>
  facetCounts?: SearchFacetCount[]
  groups?: Array<SearchHitGroup<T>>
}

/** One search in a multi-search: an index plus the usual parameters. */
export type SearchEngineMultiSearchQuery = SearchEngineSearchParams & { index: string }

export interface SearchEngineMultiSearchOptions {
  /**
   * Merge every search's hits into one list ranked across all of them,
   * returned as `union`. Per-search paging is then ignored: page with the
   * common parameters' `limit` / `offset`.
   */
  union?: boolean
  /** Cancels the request, e.g. when a newer keystroke supersedes it. */
  signal?: AbortSignal
}

/** One search's result in a multi-search: its response, or the error it alone hit. */
export type SearchEngineMultiSearchResult =
  | (SearchEngineSearchResponse & { index: string, error?: undefined })
  | { index: string, error: { message: string, status?: number }, hits?: undefined }

export interface SearchEngineMultiSearchResponse {
  /** One entry per search, in request order. Empty for a union. */
  results: SearchEngineMultiSearchResult[]
  /** The merged, ranked hits, when `options.union` was set. */
  union?: SearchEngineSearchResponse
}

/** What `createSearchKey` mints: a search-only key on the engine. */
export interface SearchKeyOptions {
  /** The indexes the key may search. */
  indexes: string[]
  /** Engine action names. Defaults to search only (`documents:search`, `search`). */
  actions?: string[]
  description?: string
  expiresAt?: Date
}

/** A key as the engine lists it. The secret itself is only ever returned by `createSearchKey`. */
export interface SearchKeyInfo {
  id: string
  description?: string
  actions: string[]
  indexes: string[]
  expiresAt?: Date
  /** The first characters of the key, when the engine reports them, to tell keys apart. */
  prefix?: string
}

/** A newly created key. `value` is the secret: shown once, never logged. */
export interface SearchKey extends SearchKeyInfo {
  value: string
}

/**
 * Restrictions embedded in a scoped key derived from a search-only parent.
 *
 * The engine enforces them on every search made with the scoped key, and the
 * holder cannot lift them. A scoped key is derived locally, so it cannot be
 * revoked on its own: revoke the parent, or let `expiresAt` end it.
 */
export interface ScopedSearchKeyOptions {
  /** Applied to every search, ANDed with the caller's own filter. An object is the portable form. */
  filter?: SearchFilter
  expiresAt?: Date
  /** Typesense: the most searches one multi-search request may carry. */
  limitMultiSearches?: number
  /** Meilisearch: the indexes the token may search (default: all the parent can). */
  indexes?: string[]
  /** Meilisearch: the parent key's uid, which a tenant token names as its issuer. */
  parentKeyId?: string
}

/** A name that searches and writes resolve to another index, so the index behind it can be swapped atomically. */
export interface SearchAlias {
  alias: string
  index: string
}

/** Documents to import: objects, or a byte stream of newline-delimited JSON (one document per line). */
export type SearchImportSource =
  | AsyncIterable<Record<string, unknown>>
  | Iterable<Record<string, unknown>>
  | ReadableStream<Uint8Array>

export interface SearchImportOptions {
  /** How each document is written. Default `upsert`. */
  action?: 'create' | 'upsert' | 'update' | 'emplace'
  /** Documents per request. Default 1000. */
  batchSize?: number
  /** Requests in flight at once. Memory holds at most `concurrency` batches. Default 1. */
  concurrency?: number
  /** Called after each batch with the running totals. */
  onProgress?: (progress: { imported: number, failed: number }) => void
  /** How many refusals to keep in `failureSample`. Default 20. */
  failureSampleSize?: number
  /** Append every refusal to this file, one JSON object per line. */
  failureLogPath?: string
  /** Extra engine query parameters for the import request (Typesense: `dirty_values`, `return_id`, ...). */
  params?: Record<string, string>
}

/** One document the engine (or the parser) refused. */
export interface SearchImportFailure {
  /** 1-based position in the source. */
  line?: number
  id?: unknown
  error: string
}

export interface SearchImportResult {
  imported: number
  failed: number
  /** The first refusals, capped at `failureSampleSize`. */
  failureSample: SearchImportFailure[]
  failureLogPath?: string
}

/**
 * A curation rule: for searches matching `query` (or `filterBy`), pin some
 * documents to fixed positions and hide others.
 */
export interface SearchCuration {
  id: string
  /** The query the rule applies to. */
  query?: string
  /** `exact`: the whole query; `contains`: the query contains it. Default `exact`. */
  match?: 'exact' | 'contains'
  /** Apply the rule to searches carrying this filter instead of (or as well as) a query. */
  filterBy?: string
  /** Documents to place at fixed 1-based positions. */
  pin?: Array<{ id: string, position: number }>
  /** Documents to leave out. */
  hide?: string[]
  /** Apply the search's filter to pinned documents too. Default false. */
  filterCuratedHits?: boolean
  /** Stop at this rule rather than evaluating later ones. Default true. */
  stopProcessing?: boolean
  /** Remove the matched query tokens before searching. Default true. */
  removeMatchedTokens?: boolean
}

/** A named, stored set of search parameters, applied with `{ preset: name }`. */
export interface SearchPreset {
  name: string
  /** The stored parameters, in the engine's own names. */
  params: Record<string, unknown>
}

/** Whether the engine can serve searches right now. */
export interface SearchEngineHealth {
  ok: boolean
  /** Why not, or what the engine said: a status, a resource error, a timeout. */
  detail?: string
  /**
   * The engine answered that it is still loading its data and will be ready
   * without anyone doing anything: Typesense rebuilding its in-memory index
   * after a restart, which can take most of an hour. Absent when the engine
   * is ready, down, or cannot tell.
   */
  loading?: boolean
}

/** Resource use as the engine reports it. Fields the engine does not report are absent. */
export interface SearchEngineMetrics {
  /** Resident memory of the engine process (Typesense) or its heap (OpenSearch), in bytes. */
  memoryBytes?: number
  /** Disk used by the engine's data, in bytes. */
  diskBytes?: number
  /** Documents across every index. */
  documents?: number
  /** Documents per index. */
  indexes?: Array<{ name: string, documents: number }>
  /** The engine's own responses, for anything not mapped here. */
  raw: unknown
}

export interface SearchEngineDriver {
  client: () => Meilisearch
  resetClient?: () => void
  /** The optional features this driver implements; the rest throw `SearchFeatureUnsupportedError`. */
  capabilities: SearchEngineCapabilities

  search: <T extends object = never, TIndex extends SearchIndexName = SearchIndexName>(
    index: TIndex,
    params?: SearchEngineSearchParams,
  ) => Promise<SearchEngineSearchResponse<[T] extends [never] ? SearchDocumentFor<TIndex> : T>>
  /**
   * Several searches in one round trip. `common` parameters apply to every
   * search; a search's own parameters win. Results come back in request
   * order, and a failing search is reported in its own entry.
   */
  multiSearch: (
    searches: SearchEngineMultiSearchQuery[],
    common?: SearchEngineSearchParams,
    options?: SearchEngineMultiSearchOptions,
  ) => Promise<SearchEngineMultiSearchResponse>

  // Operations
  /**
   * Whether the engine is ready to serve. Never throws and never waits past
   * `timeoutMs` (default 2000): a failure is `{ ok: false, detail }`.
   */
  health: (options?: { timeoutMs?: number }) => Promise<SearchEngineHealth>
  /** Memory, disk and document counts, as far as the engine reports them. */
  metrics: () => Promise<SearchEngineMetrics>

  // Aliases
  /** Point `alias` at `index`, creating it or atomically repointing it. */
  upsertAlias: (alias: string, index: SearchIndexName) => Promise<SearchAlias>
  /** The index an alias points at, or `null` when there is no such alias. */
  getAlias: (alias: string) => Promise<SearchAlias | null>
  listAliases: () => Promise<SearchAlias[]>
  /** Remove the alias; the index behind it is untouched. A missing alias is not an error. */
  deleteAlias: (alias: string) => Promise<void>

  // Keys
  /** Mint a search-only key restricted to some indexes. The returned `value` is the only copy. */
  createSearchKey: (options: SearchKeyOptions) => Promise<SearchKey>
  /** Derive a key from a search-only parent, with a filter and an expiry the holder cannot change. */
  createScopedSearchKey: (parentKey: string, options?: ScopedSearchKeyOptions) => Promise<string>
  listSearchKeys: () => Promise<SearchKeyInfo[]>
  revokeSearchKey: (id: string) => Promise<void>

  // Indexes
  createIndex: (name: SearchIndexName, options?: CreateIndexOptions) => MaybePromise<EnqueuedTask>
  getIndex: (name: SearchIndexName) => Promise<Index<Record<string, unknown>>>
  addDocument: <T extends Record<string, unknown> = Record<string, unknown>>(indexName: SearchIndexName, params: T) => Promise<EnqueuedTask>
  updateDocuments: (indexName: SearchIndexName, params: DocumentOptions[]) => Promise<EnqueuedTask>
  updateDocument: (indexName: SearchIndexName, params: DocumentOptions) => Promise<EnqueuedTask>
  addDocuments: <T extends Record<string, unknown> = Record<string, unknown>>(indexName: SearchIndexName, params: T[]) => Promise<EnqueuedTask>
  /**
   * Stream documents in with bounded memory: batched, `concurrency` requests
   * in flight, failures counted exactly with a capped sample. Resolves once
   * every document is accounted for; a refused document is a counted failure,
   * not an exception.
   */
  importDocuments: (indexName: SearchIndexName, source: SearchImportSource, options?: SearchImportOptions) => Promise<SearchImportResult>
  /** The stored document, by id. (Typed as a task until now, which no driver returns.) */
  getDocument: <T extends object = never, TIndex extends SearchIndexName = SearchIndexName>(
    indexName: TIndex,
    id: number | string,
    fields?: string[] | Record<string, unknown>,
  ) => Promise<[T] extends [never] ? SearchDocumentFor<TIndex> : T>
  deleteDocument: (indexName: SearchIndexName, id: number) => Promise<EnqueuedTask>
  /** Delete the documents matching a filter, written in the engine's own syntax. */
  deleteDocuments: (indexName: SearchIndexName, filters: string | string[]) => Promise<EnqueuedTask>
  /**
   * Delete every document in the index and keep the index itself, with its
   * settings. A missing index is already empty, so that is not an error.
   */
  deleteAllDocuments: (indexName: SearchIndexName) => Promise<EnqueuedTask>
  updateIndex: (name: SearchIndexName, options: IndexOptions) => MaybePromise<EnqueuedTask>
  deleteIndex: (name: SearchIndexName) => MaybePromise<EnqueuedTask>
  listAllIndexes: () => MaybePromise<IndexesResults<Index[]>>
  listAllIndices: () => MaybePromise<IndexesResults<Index[]>> // alternatives plural spelling

  getFilterableAttributes: (index: SearchIndexName) => Promise<string[]>
  updateFilterableAttributes: (index: SearchIndexName, filterableAttributes: string[] | null) => Promise<EnqueuedTask>
  resetFilterableAttributes: (index: SearchIndexName) => Promise<EnqueuedTask>

  updateSearchableAttributes: (index: SearchIndexName, searchableAttributes: string[] | null) => Promise<EnqueuedTask>
  resetSearchableAttributes: (index: SearchIndexName) => Promise<EnqueuedTask>
  getSearchableAttributes: (index: SearchIndexName) => Promise<string[]>

  updateSortableAttributes: (index: SearchIndexName, sortableAttributes: string[] | null) => Promise<EnqueuedTask>
  resetSortableAttributes: (index: SearchIndexName) => Promise<EnqueuedTask>
  getSortableAttributes: (index: SearchIndexName) => Promise<string[]>

  updateDisplayedAttributes: (index: SearchIndexName, displayedAttributes: string[] | null) => Promise<EnqueuedTask>
  getDisplayedAttributes: (index: SearchIndexName) => Promise<string[]>
  resetDisplayedAttributes: (index: SearchIndexName) => Promise<EnqueuedTask>

  getSettings: (index: SearchIndexName) => Promise<Settings>
  updateSettings: (index: SearchIndexName, settings: Settings) => Promise<EnqueuedTask>
  resetSettings: (index: SearchIndexName) => Promise<EnqueuedTask>
  getPagination: (index: SearchIndexName) => Promise<PaginationSettings>
  updatePagination: (index: SearchIndexName, pagination: PaginationSettings) => Promise<EnqueuedTask>
  resetPagination: (index: SearchIndexName) => Promise<EnqueuedTask>

  getSynonyms: (index: SearchIndexName) => Promise<Synonyms>
  updateSynonyms: (index: SearchIndexName, synonyms: Synonyms) => Promise<EnqueuedTask>
  resetSynonyms: (index: SearchIndexName) => Promise<EnqueuedTask>

  // Curation and presets
  listCurations: (index: SearchIndexName) => Promise<SearchCuration[]>
  /** Create or replace a curation rule on the index. */
  upsertCuration: (index: SearchIndexName, curation: SearchCuration) => Promise<SearchCuration>
  /** Remove a rule. A missing rule is not an error. */
  deleteCuration: (index: SearchIndexName, id: string) => Promise<void>
  /** Store search parameters under a name; searches apply them with `{ preset: name }` and may override any of them. */
  upsertPreset: (name: string, params: SearchEngineSearchParams) => Promise<SearchPreset>
  getPreset: (name: string) => Promise<SearchPreset | null>
  listPresets: () => Promise<SearchPreset[]>
  /** A missing preset is not an error. */
  deletePreset: (name: string) => Promise<void>

  getRankingRules: (index: string) => Promise<string[]>
  updateRankingRules: (index: string, rankingRules: string[] | null) => Promise<EnqueuedTask>
  resetRankingRules: (index: string) => Promise<EnqueuedTask>

  getDistinctAttribute: (index: string) => Promise<string | null>
  updateDistinctAttribute: (index: string, distinctAttribute: string | null) => Promise<EnqueuedTask>
  resetDistinctAttribute: (index: string) => Promise<EnqueuedTask>

  getFaceting: (index: string) => Promise<Faceting>
  updateFaceting: (index: string, faceting: Faceting) => Promise<EnqueuedTask>
  resetFaceting: (index: string) => Promise<EnqueuedTask>

  getTypoTolerance: (index: string) => Promise<TypoTolerance>
  updateTypoTolerance: (index: string, typoTolerance: TypoTolerance | null) => Promise<EnqueuedTask>
  resetTypoTolerance: (index: string) => Promise<EnqueuedTask>

  getDictionary: (index: string) => Promise<Dictionary>
  updateDictionary: (index: string, dictionary: Dictionary | null) => Promise<EnqueuedTask>
  resetDictionary: (index: string) => Promise<EnqueuedTask>

  // Search
  // calculatePagination: Pages
  // currentPage: Page
  // filterName: string
  // filters: Filters
  // goToNextPage: () => Page
  // goToPage: (pageNumber: number) => Page
  // goToPrevPage: () => Page
  // hits: Hits
  // index: Index
  // lastPage: Page
  // perPage: number
  // query: string
  // results: Results // SearchResponse
  // searchFilters: SearchFilters
  // searchParams: SearchParams
  // setTotalHits: number
  // sort: Sort
  // sorts: Sorts
  // totalPages: number
}

/**
 * This interface is used to unify the persisting of data to localStorage
 */
export interface SearchEngineStorage {
  /**
   * The search engine index name.
   * i.e. the type of table, like `users`, `posts`, `products`, etc.
   */
  index?: SearchIndexName
  /**
   * The search engine results object.
   */
  results?: SearchResponse
  /**
   * The search engine hits object.
   */
  hits?: Hits
  /**
   * The number of hits to be returned per page.
   *
   * @default number 20
   */
  perPage: number
  /**
   * The current page number.
   *
   * @default number 1
   */
  currentPage: number
}

export interface SearchOptions {
  /** Collection name, shared by model search, lifecycle writes and CLI sync. */
  index?: string
  /*
   * The indexed document is `id` plus the union of these four lists and
   * nothing else, so a column reaches the search engine only once a model
   * names it here (stacksjs/stacks#2955). With no list given (`useSearch:
   * true`), the document is the row minus its `hidden` attributes.
   */
  /** Fields returned on a hit. */
  displayable: string[]
  /** Fields matched against the query. */
  searchable: string[]
  /** Fields a result set may be ordered by. */
  sortable: string[]
  /** Fields a result set may be narrowed by. */
  filterable: string[]
  options?: SearchEngineOptions
  /**
   * Cross-table denormalisation for searchable fields that live on a
   * related model (stacksjs/stacks#1918). Maps an indexed-document
   * field name to a dot-path resolved against the model instance's
   * `_relations`. Without this, `toSearchableObject` only reads from
   * `_attributes` and silently emits `undefined` for any field that
   * exists on a `belongsTo` / `hasOne` / `hasMany` relation.
   *
   * Example: a `Judge` belongsTo a `CourtHouse`. To make the court
   * house's `name` searchable on the judge index:
   *
   *   useSearch: {
   *     searchable:  ['name', 'court_name'],
   *     displayable: ['id', 'name', 'court_name'],
   *     denormalize: { court_name: 'court_house.name' },
   *   }
   *
   * The caller is responsible for eager-loading the named relations
   * (e.g. via `Judge.query().with('court_house').get()`) — the live
   * observer hook and the CLI bulk-index path do this automatically
   * for every distinct head segment in the `denormalize` map.
   * `toSearchableObject` stays synchronous; no per-row database lookup.
   */
  denormalize?: Record<string, string>
  /**
   * Projection: what actually gets indexed, rather than the whole row.
   *
   * Both of these are implemented and honoured by the ORM's indexing paths -
   * `shapeMany` takes precedence over `shape` when both are given - and both
   * were missing from this interface, which is the one a model's `useSearch`
   * trait is typed against. So a model that used either was rejected by
   * `tsc` for naming a property that does exist and does run, and the only
   * way past it was a cast that hid the mistake rather than fixing it.
   *
   * `shape` is called once per row, which is right for a projection that only
   * rearranges columns. `shapeMany` receives the whole chunk and returns a
   * document for each, in order, which is what a projection needing the
   * database wants: denormalising a relation per row is a query per row, and a
   * rebuild of ten thousand rows becomes twenty thousand round trips.
   */
  /**
   * The index's schema, declared. The search engine creates the index from it
   * instead of inferring field types from the first documents written.
   */
  schema?: SearchCollectionSchema
  shape?(model: Record<string, unknown>): Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>
  shapeMany?(models: Record<string, unknown>[]): Record<string, unknown>[] | Promise<Record<string, unknown>[]>
}

export type {
  EnqueuedTask,
  Hits,
  Index,
  IndexesResults,
  IndexOptions,
  Meilisearch,
  MeilisearchOptions,
  RecordOptions,
  SearchParams,
  SearchResponse,
}
