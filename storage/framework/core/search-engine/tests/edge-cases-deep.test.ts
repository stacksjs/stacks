import { describe, expect, test } from 'bun:test'
import { hybridSearch, reciprocalRankFusion, weightedScoreFusion } from '../src/hybrid'

interface Doc {
  id: string
  title?: string
  score?: number
}

describe('@stacksjs/search-engine deep edge cases — hybrid RRF & weighted fusion', () => {
  test('reciprocalRankFusion validates k, handles empty lists, duplicate IDs, custom weights, and deterministic tie-breaking', () => {
    expect(() => reciprocalRankFusion([], { k: -1 })).toThrow(RangeError)
    expect(() => reciprocalRankFusion([], { k: Number.NaN })).toThrow(RangeError)
    expect(() => reciprocalRankFusion([], { k: Number.POSITIVE_INFINITY })).toThrow(RangeError)

    // Empty inputs
    expect(reciprocalRankFusion([])).toEqual([])
    expect(reciprocalRankFusion([[], []])).toEqual([])

    // One empty list + one populated list
    const singleSide = reciprocalRankFusion<Doc>([
      [],
      [{ id: 'v1' }, { id: 'v2' }],
    ], { k: 60 })
    expect(singleSide.map(r => r.id)).toEqual(['v1', 'v2'])
    expect(singleSide[0]!.ranks).toEqual([undefined, 1])
    expect(singleSide[0]!.sources).toEqual([1])

    // Duplicate IDs within one list: first occurrence wins, subsequent duplicates ignored
    const duped = reciprocalRankFusion<Doc>([
      [{ id: 'a', title: 'first' }, { id: 'a', title: 'dup' }, { id: 'b', title: 'second' }],
    ], { k: 0 })
    expect(duped).toHaveLength(2)
    expect(duped[0]!.id).toBe('a')
    expect(duped[0]!.item.title).toBe('first')
    expect(duped[0]!.score).toBe(1) // 1 / (0 + 1)
    expect(duped[1]!.id).toBe('b')
    expect(duped[1]!.ranks).toEqual([3]) // position 2 -> 1-based rank 3
    expect(duped[1]!.score).toBeCloseTo(1 / 3, 10)

    // Exact score tie-breaking: better bestRank wins; if bestRank also ties, encounter order wins
    const tiedByRank = reciprocalRankFusion<Doc>([
      [{ id: 'x' }, { id: 'y' }, { id: 'z' }],
      [{ id: 'z' }, { id: 'y' }, { id: 'x' }],
    ], { k: 60 })
    // x has ranks [1, 3] => 1/61 + 1/63; z has ranks [3, 1] => 1/63 + 1/61 (exact same score & bestRank=1!)
    // y has ranks [2, 2] => 2/62 (slightly different), x encountered before z so x precedes z
    const xIdx = tiedByRank.findIndex(r => r.id === 'x')
    const zIdx = tiedByRank.findIndex(r => r.id === 'z')
    expect(xIdx).toBeLessThan(zIdx)

    // Distinct bestRank tie-breaking with equal RRF scores:
    // List 0 weight=2: A at rank 2 -> 2/(0+2) = 1.0
    // List 1 weight=1: B at rank 1 -> 1/(0+1) = 1.0
    // Same score (1.0), B has bestRank 1 < A's bestRank 2 -> B MUST beat A even though A was encountered first!
    const bestRankWins = reciprocalRankFusion<Doc>([
      [{ id: 'filler' }, { id: 'A' }],
      [{ id: 'B' }],
    ], { k: 0, weights: [2, 1] })
    const bIdx = bestRankWins.findIndex(r => r.id === 'B')
    const aIdx = bestRankWins.findIndex(r => r.id === 'A')
    expect(bIdx).toBeLessThan(aIdx)

    // Missing weights default to 1; supports _id and nested document.id
    const nestedIds = reciprocalRankFusion([
      [{ document: { _id: 'doc-1' } }],
      [{ _id: 'doc-1' }],
    ], { weights: [2] })
    expect(nestedIds).toHaveLength(1)
    expect(nestedIds[0]!.id).toBe('doc-1')
    expect(nestedIds[0]!.score).toBeCloseTo(2 / 61 + 1 / 61, 10)
  })

  test('weightedScoreFusion handles weight validation, zero weights, uniform/negative scores, missing scores, and duplicates', () => {
    expect(() => weightedScoreFusion([], [], { keywordWeight: -0.1 })).toThrow(RangeError)
    expect(() => weightedScoreFusion([], [], { vectorWeight: Number.NaN })).toThrow(RangeError)
    expect(() => weightedScoreFusion([], [], { vectorWeight: Number.POSITIVE_INFINITY })).toThrow(RangeError)

    expect(weightedScoreFusion([], [])).toEqual([])

    // Both weights 0 -> all scores 0, deterministic rank/order tie-break
    const zeroWeights = weightedScoreFusion<Doc>(
      [{ id: 'k1', score: 10 }, { id: 'k2', score: 5 }],
      [{ id: 'v1', score: 9 }],
      { keywordWeight: 0, vectorWeight: 0 },
    )
    expect(zeroWeights.every(r => r.score === 0)).toBe(true)
    expect(zeroWeights.map(r => r.id)).toEqual(['k1', 'v1', 'k2'])

    // Single-item / uniform scores: positive -> 1.0, zero or negative -> 0.0
    const uniformPos = weightedScoreFusion<Doc>([{ id: 'p', score: 5 }], [], { keywordWeight: 1, vectorWeight: 0 })
    expect(uniformPos[0]!.score).toBe(1)

    const uniformZero = weightedScoreFusion<Doc>([{ id: 'z', score: 0 }], [], { keywordWeight: 1, vectorWeight: 0 })
    expect(uniformZero[0]!.score).toBe(0)

    const uniformNeg = weightedScoreFusion<Doc>([{ id: 'n', score: -3 }], [], { keywordWeight: 1, vectorWeight: 0 })
    expect(uniformNeg[0]!.score).toBe(0)

    // Non-uniform negative-to-positive range normalizes strictly to [0, 1]
    const signedRange = weightedScoreFusion<Doc>(
      [{ id: 'high', score: 10 }, { id: 'mid', score: 0 }, { id: 'low', score: -10 }],
      [],
      { keywordWeight: 1, vectorWeight: 0 },
    )
    expect(signedRange.map(r => [r.id, r.score])).toEqual([
      ['high', 1],
      ['mid', 0.5],
      ['low', 0],
    ])

    // Duplicate IDs within a list keep first occurrence; missing scores fall back to 1/rank
    const fallback = weightedScoreFusion<Doc>(
      [{ id: 'a' }, { id: 'a' }, { id: 'b' }],
      [{ id: 'b', score: 0.9 }],
      { keywordWeight: 0.3, vectorWeight: 0.7 },
    )
    expect(fallback).toHaveLength(2)
    expect(fallback[0]!.id).toBe('b')
    expect(fallback[0]!.sources).toEqual(['keyword', 'vector'])
    expect(fallback[0]!.keywordRank).toBe(3)
    expect(fallback[0]!.vectorRank).toBe(1)
  })

  test('hybridSearch enforces limit boundaries (0, 1, fractional, negative, > total) across RRF and weighted modes', async () => {
    const lexical: Doc[] = [
      { id: '1', score: 100 },
      { id: '2', score: 60 },
      { id: '3', score: 20 },
    ]
    const semantic: Doc[] = [
      { id: '2', score: 0.95 },
      { id: '4', score: 0.85 },
    ]

    const baseOpts = {
      query: 'bun runtime',
      keywordSearch: () => lexical,
      vectorSearch: async () => semantic,
    }

    // limit = 0 and negative limit both return empty array
    expect(await hybridSearch({ ...baseOpts, limit: 0 })).toEqual([])
    expect(await hybridSearch({ ...baseOpts, limit: -10 })).toEqual([])

    // limit = 1 returns single top result (id '2', which appears in both lists)
    const top1 = await hybridSearch({ ...baseOpts, limit: 1 })
    expect(top1).toHaveLength(1)
    expect(top1[0]!.id).toBe('2')
    expect(top1[0]!.sources).toEqual(['keyword', 'vector'])

    // Fractional limit floors down
    const frac = await hybridSearch({ ...baseOpts, fusion: 'weighted', limit: 2.9 })
    expect(frac).toHaveLength(2)

    // limit > total unique items returns all 4 unique items
    const overLimit = await hybridSearch({ ...baseOpts, limit: 100 })
    expect(overLimit).toHaveLength(4)

    // Empty both retrievers
    const empty = await hybridSearch({
      query: 'nothing',
      keywordSearch: () => [],
      vectorSearch: () => [],
      fusion: 'weighted',
      limit: 10,
    })
    expect(empty).toEqual([])
  })
})
