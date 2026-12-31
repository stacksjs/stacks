/**
 * Hybrid Keyword + Vector Semantic Search with Reciprocal Rank Fusion (RRF)
 * and min-max normalized Weighted Score Fusion.
 */

export type HybridSearchSource = 'keyword' | 'vector'

export type HybridFusionAlgorithm = 'rrf' | 'weighted'

export interface ReciprocalRankFusionOptions<T = unknown> {
  /** RRF smoothing constant `k`. Standard default is 60. */
  k?: number
  /** Optional per-list weights aligned with `resultLists`. Missing entries default to 1. */
  weights?: readonly number[]
  /** Extract a stable unique identifier for deduplication across result lists. */
  getId?: (item: T) => string
}

export interface RrfFusedResult<T = unknown> {
  item: T
  id: string
  score: number
  /** 1-based rank in each input list (`undefined` when absent from that list). */
  ranks: Array<number | undefined>
  /** Zero-based indices of input lists that contained this item. */
  sources: number[]
}

export interface WeightedScoreFusionOptions<T = unknown> {
  /** Weight applied to normalized keyword scores. Default: 0.5. */
  keywordWeight?: number
  /** Weight applied to normalized vector scores. Default: 0.5. */
  vectorWeight?: number
  /** Extract a stable unique identifier for deduplication across lists. */
  getId?: (item: T) => string
  /** Extract the numeric relevance score from an item (falls back to `score`/`_score`/`similarity` or rank). */
  getScore?: (item: T) => number | undefined
}

export interface HybridFusedResult<T = unknown> {
  item: T
  id: string
  score: number
  /** 1-based rank in keyword results, if present. */
  keywordRank?: number
  /** 1-based rank in vector results, if present. */
  vectorRank?: number
  /** Which retrievers contributed this item. */
  sources: HybridSearchSource[]
}

export interface HybridSearchOptions<T = unknown> {
  query: string
  keywordSearch: (query: string) => Promise<ReadonlyArray<T>> | ReadonlyArray<T>
  vectorSearch: (query: string) => Promise<ReadonlyArray<T>> | ReadonlyArray<T>
  /** Fusion algorithm: `'rrf'` (default) or `'weighted'`. */
  fusion?: HybridFusionAlgorithm
  /** Maximum number of fused results to return. */
  limit?: number
  /** RRF smoothing constant `k` (only used when `fusion === 'rrf'`). Default: 60. */
  k?: number
  /** Keyword retriever weight. Default: `1` for RRF, `0.5` for weighted fusion. */
  keywordWeight?: number
  /** Vector retriever weight. Default: `1` for RRF, `0.5` for weighted fusion. */
  vectorWeight?: number
  /** Extract a stable unique identifier for deduplication. */
  getId?: (item: T) => string
  /** Extract a numeric score for weighted score fusion. */
  getScore?: (item: T) => number | undefined
}

function defaultGetId(item: unknown): string {
  if (item && typeof item === 'object') {
    const record = item as Record<string, unknown>
    if (record.id !== undefined && record.id !== null)
      return String(record.id)
    if (record._id !== undefined && record._id !== null)
      return String(record._id)

    if (record.document && typeof record.document === 'object') {
      const doc = record.document as Record<string, unknown>
      if (doc.id !== undefined && doc.id !== null)
        return String(doc.id)
      if (doc._id !== undefined && doc._id !== null)
        return String(doc._id)
    }
  }

  if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
    return String(item)

  try {
    return JSON.stringify(item)
  }
  catch {
    return String(item)
  }
}

function defaultGetScore(item: unknown): number | undefined {
  if (!item || typeof item !== 'object')
    return undefined

  const record = item as Record<string, unknown>

  for (const key of ['score', '_score', 'similarity', 'relevance']) {
    const candidate = record[key]
    if (typeof candidate === 'number' && Number.isFinite(candidate))
      return candidate
  }

  return undefined
}

/**
 * Reciprocal Rank Fusion (Cormack et al., 2009).
 *
 * Combines N ranked result lists using:
 * `score(d) = sum_i(w_i / (k + rank_i(d)))`
 * where `rank_i(d)` is the 1-based position of document `d` in list `i`.
 */
export function reciprocalRankFusion<T>(
  resultLists: ReadonlyArray<ReadonlyArray<T>>,
  options: ReciprocalRankFusionOptions<T> = {},
): RrfFusedResult<T>[] {
  const k = options.k ?? 60
  if (!Number.isFinite(k) || k < 0)
    throw new RangeError(`RRF constant k must be a non-negative finite number, got ${k}`)

  const weights = options.weights ?? []

  for (let i = 0; i < weights.length; i++) {
    const w = weights[i]
    if (w !== undefined && (!Number.isFinite(w) || w < 0))
      throw new RangeError(`RRF weight at index ${i} must be a non-negative finite number, got ${w}`)
  }

  const getId = options.getId ?? (defaultGetId as (item: T) => string)

  const byId = new Map<string, {
    item: T
    id: string
    score: number
    ranks: Array<number | undefined>
    sources: number[]
    bestRank: number
    order: number
  }>()

  let encounterOrder = 0
  const listCount = resultLists.length

  for (let listIndex = 0; listIndex < listCount; listIndex++) {
    const list = resultLists[listIndex] ?? []
    const weight = weights[listIndex] ?? 1
    const seenInList = new Set<string>()

    for (let position = 0; position < list.length; position++) {
      const item = list[position]!
      const id = getId(item)
      if (seenInList.has(id))
        continue

      seenInList.add(id)

      const rank = position + 1
      const contribution = weight / (k + rank)

      let entry = byId.get(id)

      if (!entry) {
        entry = {
          item,
          id,
          score: 0,
          ranks: Array.from({ length: listCount }, () => undefined),
          sources: [],
          bestRank: rank,
          order: encounterOrder++,
        }
        byId.set(id, entry)
      }

      entry.score += contribution
      entry.ranks[listIndex] = rank
      entry.sources.push(listIndex)
      if (rank < entry.bestRank)
        entry.bestRank = rank
    }
  }

  return [...byId.values()]
    .sort((a, b) => (b.score - a.score) || (a.bestRank - b.bestRank) || (a.order - b.order))
    .map(({ item, id, score, ranks, sources }) => ({ item, id, score, ranks, sources }))
}

interface ScoredEntry<T> {
  item: T
  id: string
  rank: number
  rawScore: number
}

function extractAndNormalize<T>(
  list: ReadonlyArray<T>,
  getId: (item: T) => string,
  getScore: (item: T) => number | undefined,
): Map<string, { item: T, rank: number, normalized: number }> {
  const deduped: ScoredEntry<T>[] = []
  const seen = new Set<string>()

  for (let i = 0; i < list.length; i++) {
    const item = list[i]!
    const id = getId(item)
    if (seen.has(id))
      continue

    seen.add(id)
    const rank = i + 1
    const extracted = getScore(item)
    const rawScore = (typeof extracted === 'number' && Number.isFinite(extracted)) ? extracted : 1 / rank
    deduped.push({ item, id, rank, rawScore })
  }

  const normalized = new Map<string, { item: T, rank: number, normalized: number }>()
  if (deduped.length === 0)
    return normalized

  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const entry of deduped) {
    if (entry.rawScore < min) min = entry.rawScore
    if (entry.rawScore > max) max = entry.rawScore
  }

  const range = max - min
  for (const entry of deduped) {
    // When all scores in a non-empty list are equal (including a 1-item list),
    // treat every matched result as 1.0 unless its raw score is <= 0.
    const score = range > 0
      ? (entry.rawScore - min) / range
      : (entry.rawScore > 0 ? 1 : 0)
    normalized.set(entry.id, { item: entry.item, rank: entry.rank, normalized: score })
  }

  return normalized
}

/**
 * Min-max normalized linear fusion of keyword and vector search result lists.
 *
 * Each list's scores are normalized independently to `[0, 1]`, then combined as:
 * `(keywordWeight * normKeyword + vectorWeight * normVector) / (keywordWeight + vectorWeight)`.
 */
export function weightedScoreFusion<T>(
  keywordResults: ReadonlyArray<T>,
  vectorResults: ReadonlyArray<T>,
  options: WeightedScoreFusionOptions<T> = {},
): HybridFusedResult<T>[] {
  const keywordWeight = options.keywordWeight ?? 0.5
  const vectorWeight = options.vectorWeight ?? 0.5
  if (!Number.isFinite(keywordWeight) || keywordWeight < 0)
    throw new RangeError(`keywordWeight must be a non-negative finite number, got ${keywordWeight}`)
  if (!Number.isFinite(vectorWeight) || vectorWeight < 0)
    throw new RangeError(`vectorWeight must be a non-negative finite number, got ${vectorWeight}`)

  const getId = options.getId ?? (defaultGetId as (item: T) => string)
  const getScore = options.getScore ?? (defaultGetScore as (item: T) => number | undefined)

  const keywordMap = extractAndNormalize(keywordResults, getId, getScore)
  const vectorMap = extractAndNormalize(vectorResults, getId, getScore)

  const totalWeight = keywordWeight + vectorWeight
  const allIds = new Set<string>([...keywordMap.keys(), ...vectorMap.keys()])
  const fused: Array<HybridFusedResult<T> & { bestRank: number, order: number }> = []
  let order = 0

  for (const id of allIds) {
    const kw = keywordMap.get(id)
    const vec = vectorMap.get(id)
    const item = (kw?.item ?? vec?.item)!
    const kwScore = kw?.normalized ?? 0
    const vecScore = vec?.normalized ?? 0
    const score = totalWeight > 0
      ? (keywordWeight * kwScore + vectorWeight * vecScore) / totalWeight
      : 0

    const sources: HybridSearchSource[] = []
    if (kw) sources.push('keyword')
    if (vec) sources.push('vector')

    const bestRank = Math.min(kw?.rank ?? Number.POSITIVE_INFINITY, vec?.rank ?? Number.POSITIVE_INFINITY)
    fused.push({
      item,
      id,
      score,
      ...(kw ? { keywordRank: kw.rank } : {}),
      ...(vec ? { vectorRank: vec.rank } : {}),
      sources,
      bestRank,
      order: order++,
    })
  }

  return fused
    .sort((a, b) => (b.score - a.score) || (a.bestRank - b.bestRank) || (a.order - b.order))
    .map(({ item, id, score, keywordRank, vectorRank, sources }) => ({
      item,
      id,
      score,
      ...(keywordRank !== undefined ? { keywordRank } : {}),
      ...(vectorRank !== undefined ? { vectorRank } : {}),
      sources,
    }))
}

/**
 * Execute keyword and vector searches concurrently and fuse their results via
 * Reciprocal Rank Fusion (default) or min-max normalized weighted score fusion.
 */
export async function hybridSearch<T>(options: HybridSearchOptions<T>): Promise<HybridFusedResult<T>[]> {
  const {
    query,
    keywordSearch,
    vectorSearch,
    fusion = 'rrf',
    limit,
    k = 60,
    keywordWeight,
    vectorWeight,
    getId,
    getScore,
  } = options

  const [keywordResults, vectorResults] = await Promise.all([
    Promise.resolve(keywordSearch(query)),
    Promise.resolve(vectorSearch(query)),
  ])

  let fused: HybridFusedResult<T>[]

  if (fusion === 'weighted') {
    fused = weightedScoreFusion(keywordResults, vectorResults, {
      keywordWeight: keywordWeight ?? 0.5,
      vectorWeight: vectorWeight ?? 0.5,
      getId,
      getScore,
    })
  }
  else {
    const rrf = reciprocalRankFusion([keywordResults, vectorResults], {
      k,
      weights: [keywordWeight ?? 1, vectorWeight ?? 1],
      getId,
    })
    fused = rrf.map((entry) => {
      const keywordRank = entry.ranks[0]
      const vectorRank = entry.ranks[1]
      const sources: HybridSearchSource[] = []
      if (keywordRank !== undefined) sources.push('keyword')
      if (vectorRank !== undefined) sources.push('vector')
      return {
        item: entry.item,
        id: entry.id,
        score: entry.score,
        ...(keywordRank !== undefined ? { keywordRank } : {}),
        ...(vectorRank !== undefined ? { vectorRank } : {}),
        sources,
      }
    })
  }

  if (limit !== undefined)
    return fused.slice(0, Math.max(0, Math.floor(limit)))

  return fused
}
