import type {
  GeoBoundingBox,
  HybridFusionAlgorithm,
  HybridSearchOptions,
  JsonlFilePath,
  NumericSearchFieldType,
  ReciprocalRankFusionOptions,
  ResolvedGeo,
  SchemaSettingsResult,
  SearchDriverName,
  SearchEngineStatus,
  SearchEngineStore,
  SearchSchemaError,
  SearchSortDirection,
  SearchUnsupportedFeatureName,
} from '../src/index'
import {
  reciprocalRankFusion,
  SearchFeatureUnsupportedError,
  unsupportedFeature,
} from '../src/index'
import { assertSafeField, sortToList } from '../src/params'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Named literal unions
type _SortDir = Expect<Equal<SearchSortDirection, 'asc' | 'desc'>>
type _Fusion = Expect<Equal<HybridFusionAlgorithm, 'rrf' | 'weighted'>>
type _GeoBox = Expect<Equal<ResolvedGeo['box'], GeoBoundingBox | undefined>>
type _StatusDriver = Expect<Equal<SearchEngineStatus['driver'], SearchDriverName>>
type _ErrDriver = Expect<Equal<SearchFeatureUnsupportedError['driver'], SearchDriverName>>
type _ErrFeature = Expect<Equal<SearchFeatureUnsupportedError['feature'], SearchUnsupportedFeatureName>>
type _NumericField = Expect<Equal<NumericSearchFieldType, 'int32' | 'int64' | 'float'>>
type _SchemaErrIndex = Expect<Equal<SearchSchemaError['index'], string>>
type _SchemaErrField = Expect<Equal<SearchSchemaError['field'], string | undefined>>
type _SchemaSettings = Expect<Equal<SchemaSettingsResult['ignored'], string[]>>

// Generic SearchEngineStore preserves document type and narrowed filter/sort fields
interface ProductDoc extends Record<string, unknown> {
  id: string
  title: string
  price: number
}
const _store: SearchEngineStore<ProductDoc> = {
  index: 'products',
  filters: { price: 10 },
  sorts: { price: 'desc' },
  searchParams: { q: 'shoes', limit: 20 },
}
const _jsonlPath: JsonlFilePath = '/tmp/products.jsonl.zst'
void _store
void _jsonlPath

// Driver & feature open unions allow built-ins + custom strings
const _d1: SearchDriverName = 'meilisearch'
const _d2: SearchDriverName = 'custom-engine'
const _f1: SearchUnsupportedFeatureName = 'geo'
const _f2: SearchUnsupportedFeatureName = 'customFeature'
void _d1
void _d2
void _f1
void _f2

// params & errors helpers accept narrowed driver/feature names
const _checkParams = () => {
  assertSafeField('typesense', 'price')
  const objSort = sortToList('opensearch', { price: 'desc' })
  type _ObjSort = Expect<Equal<typeof objSort, `${string}:${SearchSortDirection}`[]>>
  const _ok: _ObjSort = true
  void _ok
  new SearchFeatureUnsupportedError('database', 'facets')
  unsupportedFeature('null', 'geo')
}
void _checkParams

// Hybrid options accept readonly weights and named fusion algorithm
const _rrfOpts: ReciprocalRankFusionOptions<{ id: string }> = {
  k: 60,
  weights: [1, 0.5] as const,
}
const _rrfRes = reciprocalRankFusion([[{ id: '1' }], [{ id: '2' }]], _rrfOpts)
void _rrfRes

const _hybridOpts: HybridSearchOptions<{ id: string }> = {
  query: 'shoes',
  keywordSearch: () => [{ id: '1' }],
  vectorSearch: () => [{ id: '2' }],
  fusion: 'weighted',
}
void _hybridOpts

type _All = [
  _SortDir,
  _Fusion,
  _GeoBox,
  _StatusDriver,
  _ErrDriver,
  _ErrFeature,
  _NumericField,
  _SchemaErrIndex,
  _SchemaErrField,
  _SchemaSettings,
]
export type { _All }
