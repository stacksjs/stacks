/**
 * Null Search Engine Driver
 *
 * No-op search driver for local development, CI, and tests where search
 * indexing and querying should succeed silently without external services.
 */

import type {
  CreateIndexOptions,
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
import { resolveSearchParams } from '../params'
import { unsupportedFeature } from '../errors'

let taskCounter = 0

function noopTask(indexUid: string, type = 'documentAdditionOrUpdate'): EnqueuedTask {
  return {
    taskUid: ++taskCounter,
    indexUid,
    status: 'succeeded',
    type: type as EnqueuedTask['type'],
    enqueuedAt: new Date().toISOString(),
  }
}

function unsupported(feature: string, hint = ''): never {
  return unsupportedFeature('null', feature, hint)
}

const nullDriver: SearchEngineDriver = {
  capabilities: {
    aliases: false,
    curation: false,
    presets: false,
    streamingImport: true,
    keys: { manage: false, scoped: false },
    multiSearch: { union: false, isolatedErrors: true },
    geo: { radius: false, box: false, sort: false, precision: false },
  },

  client: () => ({ driver: 'null' }) as unknown as ReturnType<SearchEngineDriver['client']>,
  resetClient: () => { taskCounter = 0 },

  async search<T extends Record<string, any> = Record<string, unknown>>(_index: string, params?: SearchEngineSearchParams): Promise<SearchEngineSearchResponse<T>> {
    const resolved = resolveSearchParams(params)
    return {
      hits: [],
      query: resolved.query,
      processingTimeMs: 0,
      limit: resolved.limit,
      offset: resolved.offset,
      estimatedTotalHits: 0,
    }
  },

  async multiSearch(
    searches: SearchEngineMultiSearchQuery[],
    common?: SearchEngineSearchParams,
    _options?: SearchEngineMultiSearchOptions,
  ): Promise<SearchEngineMultiSearchResponse> {
    const results = await Promise.all(
      searches.map(async (entry) => {
        const { index, ...own } = entry
        const res = await nullDriver.search(index, { ...(common ?? {}), ...own })
        return { ...res, index }
      }),
    )
    return { results }
  },

  async health(): Promise<SearchEngineHealth> {
    return { ok: true, detail: 'null driver' }
  },

  async metrics(): Promise<SearchEngineMetrics> {
    return { documents: 0, indexes: [], raw: { driver: 'null' } }
  },

  upsertAlias: async (): Promise<SearchAlias> => unsupported('Index aliases'),
  getAlias: async () => null,
  listAliases: async () => [],
  deleteAlias: async () => {},

  createSearchKey: async (_options: SearchKeyOptions): Promise<SearchKey> => unsupported('Search keys'),
  createScopedSearchKey: async () => unsupported('Scoped search keys'),
  listSearchKeys: async (): Promise<SearchKeyInfo[]> => [],
  revokeSearchKey: async () => {},

  createIndex: (name: string, _options?: CreateIndexOptions) => noopTask(name, 'indexCreation'),
  getIndex: async (name: string) => ({ uid: name, primaryKey: 'id' }) as unknown as Index<Record<string, any>>,
  updateIndex: (name: string, _options: IndexOptions) => noopTask(name, 'indexUpdate'),
  deleteIndex: (name: string) => noopTask(name, 'indexDeletion'),
  listAllIndexes: () => ({ results: [], offset: 0, limit: 20, total: 0 }) as unknown as IndexesResults<Index[]>,
  listAllIndices: () => ({ results: [], offset: 0, limit: 20, total: 0 }) as unknown as IndexesResults<Index[]>,

  addDocument: async (indexName: string) => noopTask(indexName),
  addDocuments: async (indexName: string) => noopTask(indexName),
  updateDocument: async (indexName: string) => noopTask(indexName),
  updateDocuments: async (indexName: string) => noopTask(indexName),
  importDocuments: async (_indexName: string, _source: SearchImportSource, _options?: SearchImportOptions): Promise<SearchImportResult> => ({
    imported: 0,
    failed: 0,
    failureSample: [],
  }),
  getDocument: async (_indexName: string, id: number | string) => {
    throw new Error(`[search/null] Document "${String(id)}" not found (null driver does not store documents)`)
  },
  deleteDocument: async (indexName: string) => noopTask(indexName, 'documentDeletion'),
  deleteDocuments: async (indexName: string) => noopTask(indexName, 'documentDeletion'),
  deleteAllDocuments: async (indexName: string) => noopTask(indexName, 'documentDeletion'),

  getFilterableAttributes: async () => [],
  updateFilterableAttributes: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetFilterableAttributes: async (index: string) => noopTask(index, 'settingsUpdate'),

  getSearchableAttributes: async () => ['*'],
  updateSearchableAttributes: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetSearchableAttributes: async (index: string) => noopTask(index, 'settingsUpdate'),

  getSortableAttributes: async () => [],
  updateSortableAttributes: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetSortableAttributes: async (index: string) => noopTask(index, 'settingsUpdate'),

  getDisplayedAttributes: async () => ['*'],
  updateDisplayedAttributes: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetDisplayedAttributes: async (index: string) => noopTask(index, 'settingsUpdate'),

  getSettings: async (): Promise<Settings> => ({}),
  updateSettings: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetSettings: async (index: string) => noopTask(index, 'settingsUpdate'),

  getPagination: async (): Promise<PaginationSettings> => ({ maxTotalHits: 1000 }),
  updatePagination: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetPagination: async (index: string) => noopTask(index, 'settingsUpdate'),

  getSynonyms: async () => ({}),
  updateSynonyms: async (index: string, _synonyms: Synonyms) => noopTask(index, 'settingsUpdate'),
  resetSynonyms: async (index: string) => noopTask(index, 'settingsUpdate'),

  listCurations: async (): Promise<SearchCuration[]> => [],
  upsertCuration: async (_index: string, curation: SearchCuration) => curation,
  deleteCuration: async () => {},
  upsertPreset: async (name: string, params: SearchEngineSearchParams): Promise<SearchPreset> => ({ name, params }),
  getPreset: async () => null,
  listPresets: async () => [],
  deletePreset: async () => {},

  getRankingRules: async () => [],
  updateRankingRules: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetRankingRules: async (index: string) => noopTask(index, 'settingsUpdate'),

  getDistinctAttribute: async () => null,
  updateDistinctAttribute: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetDistinctAttribute: async (index: string) => noopTask(index, 'settingsUpdate'),

  getFaceting: async (): Promise<Faceting> => ({ maxValuesPerFacet: 100 }),
  updateFaceting: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetFaceting: async (index: string) => noopTask(index, 'settingsUpdate'),

  getTypoTolerance: async (): Promise<TypoTolerance> => ({ enabled: false }),
  updateTypoTolerance: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetTypoTolerance: async (index: string) => noopTask(index, 'settingsUpdate'),

  getDictionary: async (): Promise<Dictionary> => [],
  updateDictionary: async (index: string) => noopTask(index, 'settingsUpdate'),
  resetDictionary: async (index: string) => noopTask(index, 'settingsUpdate'),
}

export default nullDriver
