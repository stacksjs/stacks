import type { EnqueuedTask, SearchEngineDriver } from '@stacksjs/types'
import type { Synonyms } from 'meilisearch'
import type { AlgoliaHit, searchRules, searchSynonyms } from '../src/drivers/algolia'
import type collectionDriver from '../src/drivers/collection'
import type meilisearchDriver from '../src/drivers/meilisearch'
import type zigSearchDriver from '../src/drivers/zig-search'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// All narrowed drivers satisfy SearchEngineDriver with strict Synonyms and EnqueuedTask contracts
type _CollectionSatisfies = Expect<typeof collectionDriver extends SearchEngineDriver ? true : false>
type _MeiliSatisfies = Expect<typeof meilisearchDriver extends SearchEngineDriver ? true : false>
type _ZigSatisfies = Expect<typeof zigSearchDriver extends SearchEngineDriver ? true : false>
type _SynonymsReturn = Expect<Equal<ReturnType<typeof meilisearchDriver.getSynonyms>, Promise<Synonyms>>>
type _CollectionUpdateParam = Expect<Equal<Parameters<typeof collectionDriver.updateDocument>[1], Record<string, unknown>>>
type _CollectionUpdateReturn = Expect<Equal<ReturnType<typeof collectionDriver.updateDocuments>, Promise<EnqueuedTask>>>
type _AlgoliaHitExtra = Expect<Equal<AlgoliaHit[string], unknown>>
type _AlgoliaSynonymsHits = Expect<Equal<Awaited<ReturnType<typeof searchSynonyms>>['hits'], Record<string, unknown>[]>>
type _AlgoliaRulesHits = Expect<Equal<Awaited<ReturnType<typeof searchRules>>['hits'], Record<string, unknown>[]>>

type _All = [
  _CollectionSatisfies,
  _MeiliSatisfies,
  _ZigSatisfies,
  _SynonymsReturn,
  _CollectionUpdateParam,
  _CollectionUpdateReturn,
  _AlgoliaHitExtra,
  _AlgoliaSynonymsHits,
  _AlgoliaRulesHits,
]
export type { _All }
