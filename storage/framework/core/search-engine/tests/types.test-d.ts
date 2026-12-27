import type {
  GeoBoundingBox,
  HybridFusionAlgorithm,
  HybridSearchOptions,
  ReciprocalRankFusionOptions,
  ResolvedGeo,
  SearchDriverName,
  SearchEngineStatus,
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
  sortToList('opensearch', { price: 'desc' })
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

type _All = [_SortDir, _Fusion, _GeoBox, _StatusDriver, _ErrDriver, _ErrFeature]
export type { _All }
