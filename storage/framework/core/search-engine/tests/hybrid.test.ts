import { describe, expect, test } from 'bun:test'
import { hybridSearch, reciprocalRankFusion, weightedScoreFusion } from '../src/hybrid'
import * as searchEngineIndex from '../src/index'

interface Doc {
  id: string
  title: string
  score?: number
}

describe('hybrid search exports', () => {
  test('exports RRF, weightedScoreFusion, and hybridSearch from package entry', () => {
    expect(typeof searchEngineIndex.reciprocalRankFusion).toBe('function')
    expect(typeof searchEngineIndex.weightedScoreFusion).toBe('function')
    expect(typeof searchEngineIndex.hybridSearch).toBe('function')
  })
})

describe('reciprocalRankFusion', () => {
  test('computes exact RRF scores sum(w_i / (k + rank_i)) and ranks overlap highest', () => {
    const keyword: Doc[] = [
      { id: 'a', title: 'Alpha' },
      { id: 'b', title: 'Beta' },
      { id: 'c', title: 'Gamma' },
    ]
    const vector: Doc[] = [
      { id: 'b', title: 'Beta' },
      { id: 'd', title: 'Delta' },
      { id: 'a', title: 'Alpha' },
    ]

    const fused = reciprocalRankFusion([keyword, vector], { k: 60 })
    // b: 1/62 + 1/61, a: 1/61 + 1/63, d: 1/62, c: 1/63
    expect(fused.map(r => r.id)).toEqual(['b', 'a', 'd', 'c'])
    expect(fused[0]!.score).toBeCloseTo(1 / 62 + 1 / 61, 10)
    expect(fused[0]!.ranks).toEqual([2, 1])
    expect(fused[0]!.sources).toEqual([0, 1])
    expect(fused[1]!.score).toBeCloseTo(1 / 61 + 1 / 63, 10)
    expect(fused[1]!.ranks).toEqual([1, 3])
    expect(fused[2]!.ranks).toEqual([undefined, 2])
    expect(fused[2]!.sources).toEqual([1])
  })

  test('supports per-list weights and N > 2 lists', () => {
    const l1 = [{ id: 'x' }, { id: 'y' }]
    const l2 = [{ id: 'y' }, { id: 'z' }]
    const l3 = [{ id: 'z' }, { id: 'x' }]

    const fused = reciprocalRankFusion([l1, l2, l3], { k: 10, weights: [3, 1, 1] })
    // x: 3/11 + 1/12, y: 3/12 + 1/11, z: 1/12 + 1/11
    expect(fused[0]!.id).toBe('x')
    expect(fused[0]!.score).toBeCloseTo(3 / 11 + 1 / 12, 10)
    expect(fused[1]!.id).toBe('y')
    expect(fused[2]!.id).toBe('z')
  })

  test('deduplicates repeated IDs within the same list using best rank', () => {
    const fused = reciprocalRankFusion([[{ id: 'dup' }, { id: 'other' }, { id: 'dup' }]], { k: 60 })
    expect(fused).toHaveLength(2)
    expect(fused[0]!.id).toBe('dup')
    expect(fused[0]!.score).toBeCloseTo(1 / 61, 10)
  })

  test('supports custom getId and handles empty lists', () => {
    expect(reciprocalRankFusion([])).toEqual([])
    expect(reciprocalRankFusion([[], []])).toEqual([])

    const fused = reciprocalRankFusion(
      [[{ slug: 'one' }], [{ slug: 'one' }, { slug: 'two' }]],
      { k: 10, getId: item => item.slug },
    )
    expect(fused[0]!.id).toBe('one')
    expect(fused[0]!.score).toBeCloseTo(2 / 11, 10)
  })

  test('throws on invalid k', () => {
    expect(() => reciprocalRankFusion([], { k: -1 })).toThrow(RangeError)
  })
})

describe('weightedScoreFusion', () => {
  test('min-max normalizes scores independently per list and combines with weights', () => {
    const keyword: Doc[] = [
      { id: 'a', title: 'A', score: 100 }, // norm = 1.0
      { id: 'b', title: 'B', score: 50 },  // norm = 0.5
      { id: 'c', title: 'C', score: 0 },   // norm = 0.0
    ]
    const vector: Doc[] = [
      { id: 'b', title: 'B', score: 0.9 }, // norm = 1.0
      { id: 'd', title: 'D', score: 0.8 }, // norm = 0.5
      { id: 'a', title: 'A', score: 0.7 }, // norm = 0.0
    ]

    const fused = weightedScoreFusion(keyword, vector, { keywordWeight: 0.4, vectorWeight: 0.6 })
    // b: 0.4*0.5 + 0.6*1.0 = 0.8
    // a: 0.4*1.0 + 0.6*0.0 = 0.4
    // d: 0.4*0.0 + 0.6*0.5 = 0.3
    // c: 0.4*0.0 + 0.6*0.0 = 0.0
    expect(fused.map(r => r.id)).toEqual(['b', 'a', 'd', 'c'])
    expect(fused[0]!.score).toBeCloseTo(0.8, 10)
    expect(fused[0]!.keywordRank).toBe(2)
    expect(fused[0]!.vectorRank).toBe(1)
    expect(fused[0]!.sources).toEqual(['keyword', 'vector'])
    expect(fused[1]!.score).toBeCloseTo(0.4, 10)
    expect(fused[2]!.score).toBeCloseTo(0.3, 10)
    expect(fused[2]!.sources).toEqual(['vector'])
  })

  test('handles single-item lists, missing scores, and custom getScore', () => {
    const fused = weightedScoreFusion(
      [{ id: 'only-kw', title: 'K', score: 12 }],
      [{ id: 'only-vec', title: 'V', score: 0.88 }],
      { keywordWeight: 0.7, vectorWeight: 0.3 },
    )
    expect(fused[0]!.id).toBe('only-kw')
    expect(fused[0]!.score).toBeCloseTo(0.7, 10)
    expect(fused[1]!.id).toBe('only-vec')
    expect(fused[1]!.score).toBeCloseTo(0.3, 10)

    const rankFallback = weightedScoreFusion(
      [{ id: 'r1', title: '1' }, { id: 'r2', title: '2' }],
      [{ id: 'r2', title: '2' }, { id: 'r1', title: '1' }],
      { keywordWeight: 0.75, vectorWeight: 0.25 },
    )
    expect(rankFallback[0]!.id).toBe('r1')
    expect(rankFallback[0]!.score).toBeCloseTo(0.75, 10)
  })
})

describe('hybridSearch', () => {
  test('executes keyword and vector searches concurrently via Promise.all and fuses with RRF', async () => {
    const events: string[] = []
    let resolveKeyword!: (docs: Doc[]) => void
    let resolveVector!: (docs: Doc[]) => void

    const pending = hybridSearch<Doc>({
      query: 'typescript orm',
      keywordSearch: async (q) => {
        events.push(`kw-start:${q}`)
        return new Promise<Doc[]>((resolve) => {
          resolveKeyword = (docs) => {
            events.push('kw-end')
            resolve(docs)
          }
        })
      },
      vectorSearch: async (q) => {
        events.push(`vec-start:${q}`)
        return new Promise<Doc[]>((resolve) => {
          resolveVector = (docs) => {
            events.push('vec-end')
            resolve(docs)
          }
        })
      },
      limit: 2,
    })

    // Both searches must have started concurrently before either resolves
    await Promise.resolve()
    expect(events).toEqual(['kw-start:typescript orm', 'vec-start:typescript orm'])

    resolveVector([
      { id: '2', title: 'ORM Guide', score: 0.95 },
      { id: '3', title: 'Models', score: 0.82 },
    ])
    resolveKeyword([
      { id: '1', title: 'TypeScript', score: 12 },
      { id: '2', title: 'ORM Guide', score: 9 },
    ])

    const results = await pending
    expect(results).toHaveLength(2)
    expect(results[0]!.id).toBe('2')
    expect(results[0]!.keywordRank).toBe(2)
    expect(results[0]!.vectorRank).toBe(1)
    expect(results[0]!.sources).toEqual(['keyword', 'vector'])
  })

  test('supports fusion: weighted with custom weights and limit', async () => {
    const results = await hybridSearch<Doc>({
      query: 'search',
      fusion: 'weighted',
      keywordWeight: 0.2,
      vectorWeight: 0.8,
      limit: 3,
      keywordSearch: () => [
        { id: 'kw1', title: 'KW 1', score: 10 },
        { id: 'shared', title: 'Shared', score: 5 },
      ],
      vectorSearch: () => [
        { id: 'vec1', title: 'Vec 1', score: 0.99 },
        { id: 'shared', title: 'Shared', score: 0.90 },
      ],
    })

    expect(results).toHaveLength(3)
    expect(results[0]!.id).toBe('vec1')
    expect(results[0]!.sources).toEqual(['vector'])
    expect(results[0]!.score).toBeCloseTo(0.8, 10)
    expect(results[1]!.id).toBe('kw1')
    expect(results[1]!.score).toBeCloseTo(0.2, 10)
  })
})
