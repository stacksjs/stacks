import { afterEach, describe, expect, test } from 'bun:test'
import { AIBudgetExceededError, calculateCostUsd, createAIBudgetGuard } from '../src/budget'
import { chunkDocument, searchDocuments } from '../src/documents'
import { cosineSimilarity, dotProduct, euclideanDistance, VectorIndex } from '../src/search'
import { createSemanticCache } from '../src/semantic-cache'
import { toAISseResponse } from '../src/sse'
import { fetchWithRetry } from '../src/utils/retry'
import { ndjson, sseJson, streamText } from '../src/utils/stream'
import { assistantTurn, parseToolArguments, toChatCompletionMessages, toOllamaMessages, toolResultsTurn } from '../src/utils/tools'
import { clearUsageReporters, listUsageReporters, onUsage, recordUsage } from '../src/utils/usage'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  clearUsageReporters()
})

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(chunk)
      controller.close()
    },
  })
}

describe('ai hardening: SSE & NDJSON stream parsing and toAISseResponse', () => {
  test('sseJson reassembles split UTF-8, split CRLF, trailing line without newline, empty data keepalives, and [DONE]', async () => {
    const encoder = new TextEncoder()
    const payload = [
      'event: message',
      'data:   ',
      'data: {"text":"🚀 日本語"}\r',
      'data: {"text":"split"}\n',
      'data: [DONE]   ',
      'data: {"final":true}',
    ].join('\n')
    const rawBytes = encoder.encode(payload)

    // Feed 1 byte at a time so multi-byte UTF-8 sequences and CRLF are split across chunks
    const byteChunks: Uint8Array[] = []
    for (let i = 0; i < rawBytes.length; i++)
      byteChunks.push(rawBytes.slice(i, i + 1))

    const events: unknown[] = []
    for await (const evt of sseJson(streamFromChunks(byteChunks), 'test-provider'))
      events.push(evt)

    expect(events).toEqual([
      { text: '🚀 日本語' },
      { text: 'split' },
      { final: true },
    ])
  })

  test('sseJson and ndjson throw descriptive errors on malformed JSON and handle trailing NDJSON without newline', async () => {
    const enc = new TextEncoder()

    const badSse = streamFromChunks([enc.encode('data: {broken-json\n\n')])
    await expect((async () => {
      for await (const _ of sseJson(badSse, 'openai')) {
        // should throw before yielding
      }
    })()).rejects.toThrow('openai sent a stream event that is not JSON')

    const validNdjson = streamFromChunks([
      enc.encode('{"a":1}\r\n'),
      enc.encode('   \n'),
      enc.encode('{"b":2}'),
    ])
    const items: unknown[] = []
    for await (const item of ndjson(validNdjson, 'ollama'))
      items.push(item)
    expect(items).toEqual([{ a: 1 }, { b: 2 }])
  })

  test('streamText rejects streams ending without a done event and toAISseResponse handles errors and pre-aborted signals', async () => {
    async function* incomplete() {
      yield { type: 'text' as const, text: 'partial' }
    }
    await expect((async () => {
      const gen = streamText(incomplete())
      const first = await gen.next()
      expect(first).toEqual({ value: 'partial', done: false })
      await gen.next()
    })()).rejects.toThrow('The stream ended without a result')

    // toAISseResponse redacts error message by default, and exposes details only when opted in
    let capturedErr: unknown
    async function* failing() {
      yield 'hello'
      throw new Error('upstream boom')
    }
    const errRes = toAISseResponse(failing(), {
      includeDone: false,
      onError: e => { capturedErr = e },
    })
    const bodyText = await errRes.text()
    expect(bodyText).toContain('data: {"type":"text","text":"hello"}\n\n')
    expect(bodyText).toContain('data: {"type":"error","message":"Stream error"}\n\n')
    expect(bodyText).not.toContain('upstream boom')
    expect(bodyText).not.toContain('[DONE]')
    expect(capturedErr).toBeInstanceOf(Error)

    const detailedRes = toAISseResponse(failing(), {
      includeDone: false,
      exposeErrorDetails: true,
    })
    expect(await detailedRes.text()).toContain('data: {"type":"error","message":"upstream boom"}\n\n')

    // Pre-aborted signal terminates immediately without yielding
    const controller = new AbortController()
    controller.abort()
    async function* neverCalled() {
      yield 'should-not-appear'
    }
    const abortedRes = toAISseResponse(neverCalled(), { signal: controller.signal })
    expect(await abortedRes.text()).toBe('')
  })
})

describe('ai hardening: text chunker and BM25 document retrieval', () => {
  test('chunkDocument rejects invalid overlap/size, avoids infinite loops on huge tokens, and never splits surrogate pairs', () => {
    const doc = { id: 'd1', content: 'x'.repeat(200) }
    expect(() => chunkDocument(doc, { size: 63 })).toThrow(TypeError)
    expect(() => chunkDocument(doc, { size: 64, overlap: 64 })).toThrow(TypeError)
    expect(() => chunkDocument(doc, { size: 64, overlap: 100 })).toThrow(TypeError)
    expect(() => chunkDocument(doc, { size: 64, overlap: -1 })).toThrow(TypeError)
    expect(() => chunkDocument(doc, { size: Number.NaN })).toThrow(TypeError)

    // Empty / whitespace-only content produces no chunks
    expect(chunkDocument({ id: 'empty', content: '   \n\t  ' })).toEqual([])

    // Single huge unspaced token longer than chunk size terminates cleanly
    const huge = chunkDocument({ id: 'huge', content: 'A'.repeat(250) }, { size: 64, overlap: 16 })
    expect(huge.length).toBeGreaterThan(3)
    expect(huge.length).toBeLessThan(10)

    // Emoji (surrogate pairs) positioned across boundaries must never produce lone surrogates
    const emojiContent = `a${'🎉'.repeat(80)}`
    const emojiChunks = chunkDocument({ id: 'emoji', content: emojiContent }, { size: 64, overlap: 15 })
    expect(emojiChunks.length).toBeGreaterThan(1)
    for (const chunk of emojiChunks) {
      for (let i = 0; i < chunk.content.length; i++) {
        const code = chunk.content.charCodeAt(i)
        if (code >= 0xD800 && code <= 0xDBFF) {
          const next = chunk.content.charCodeAt(i + 1)
          expect(next >= 0xDC00 && next <= 0xDFFF).toBe(true)
          i++
        }
        else {
          expect(code >= 0xDC00 && code <= 0xDFFF).toBe(false)
        }
      }
    }
  })

  test('searchDocuments handles 0 docs, 1 doc, empty/punctuation queries, duplicate terms, and maxCharacters budget', () => {
    expect(searchDocuments('hello', [])).toEqual([])
    expect(searchDocuments('   !!!   ', [{ id: '1', content: 'hello world' }])).toEqual([])
    expect(() => searchDocuments('a', [], { topK: 0 })).toThrow(TypeError)
    expect(() => searchDocuments('a', [], { maxCharacters: 0 })).toThrow(TypeError)

    // Single document corpus
    const single = searchDocuments('stacks stacks stacks', [{ id: 'only', content: 'Stacks framework' }])
    expect(single).toHaveLength(1)
    expect(single[0]!.document.id).toBe('only')
    expect(single[0]!.rank).toBe(1)
    expect(Number.isFinite(single[0]!.score)).toBe(true)

    // Oversized highest-scoring doc is skipped when maxCharacters is smaller, allowing smaller match through
    const docs = [
      { id: 'big', content: `target target target ${'z'.repeat(100)}` },
      { id: 'small', content: 'target doc' },
    ]
    const budgeted = searchDocuments('target', docs, { topK: 5, maxCharacters: 20 })
    expect(budgeted.map(r => r.document.id)).toEqual(['small'])
  })
})

describe('ai hardening: vector similarity, VectorIndex, and SemanticCache', () => {
  test('cosineSimilarity, dotProduct, and euclideanDistance handle zero vectors, empty vectors, and dimension mismatches', () => {
    expect(cosineSimilarity([0, 0, 0], [1, 2, 3])).toBe(0)
    expect(cosineSimilarity([0, 0], [0, 0])).toBe(0)
    expect(cosineSimilarity([], [])).toBe(0)
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 10)
    expect(cosineSimilarity([3, 4], [6, 8])).toBeCloseTo(1, 10)
    expect(() => cosineSimilarity([1, 2], [1, 2, 3])).toThrow(/dimensions must match/i)
    expect(() => dotProduct([1], [1, 2])).toThrow(/dimensions must match/i)
    expect(() => euclideanDistance([1, 2], [1])).toThrow(/dimensions must match/i)
    expect(dotProduct([], [])).toBe(0)
    expect(euclideanDistance([0, 0], [3, 4])).toBeCloseTo(5, 10)
  })

  test('VectorIndex.searchByVector clamps negative, zero, NaN, and Infinity topK cleanly', () => {
    const index = new VectorIndex()
    index.addWithEmbedding({ id: 'a', content: 'alpha' }, [1, 0])
    index.addWithEmbedding({ id: 'b', content: 'beta' }, [0, 1])

    expect(index.searchByVector([1, 0], -1)).toEqual([])
    expect(index.searchByVector([1, 0], 0)).toEqual([])
    expect(index.searchByVector([1, 0], Number.NaN)).toEqual([])
    expect(index.searchByVector([1, 0], Number.POSITIVE_INFINITY).map(r => r.document.id)).toEqual(['a', 'b'])
    expect(index.searchByVector([1, 0], 1).map(r => r.document.id)).toEqual(['a'])
  })

  test('createSemanticCache guards NaN options, handles antipodal threshold=-1, and skips mismatched dimensions', async () => {
    let clock = 1000
    const cache = createSemanticCache<string>({
      maxEntries: Number.NaN,
      ttlMs: Number.NaN,
      threshold: -1,
      now: () => clock,
    })

    await cache.set('a', 'val-a', { embedding: [1, 0] })
    await cache.set('other-dim', 'val-3d', { embedding: [1, 0, 0] })

    // Antipodal vector has cosineSimilarity === -1, which must match when threshold === -1
    const antipodal = await cache.get('opposite', { embedding: [-1, 0] })
    expect(antipodal?.hitType).toBe('semantic')
    expect(antipodal?.value).toBe('val-a')
    expect(antipodal?.similarity).toBeCloseTo(-1, 10)

    // TTL expiration + LRU eviction with valid bounds
    const lru = createSemanticCache<string>({ maxEntries: 2, ttlMs: 100, now: () => clock })
    await lru.set('k1', 'v1')
    await lru.set('k2', 'v2')
    // Touch k1 so k2 becomes least-recently-used
    expect((await lru.get('k1'))?.value).toBe('v1')
    await lru.set('k3', 'v3')
    expect(await lru.get('k2')).toBeUndefined()
    expect(lru.stats().evictions).toBe(1)

    clock += 100
    expect(await lru.get('k1')).toBeUndefined()
  })
})

describe('ai hardening: tool arguments, retry bounds, budget NaN safety, and usage reporter snapshots', () => {
  test('parseToolArguments rejects non-plain-object values (arrays, primitives, malformed strings) consistently', () => {
    expect(parseToolArguments(undefined, 't')).toEqual({})
    expect(parseToolArguments(null, 't')).toEqual({})
    expect(parseToolArguments('', 't')).toEqual({})
    expect(parseToolArguments('{"q":"ok"}', 't')).toEqual({ q: 'ok' })
    expect(parseToolArguments({ q: 'ok' }, 't')).toEqual({ q: 'ok' })

    expect(() => parseToolArguments('[1,2]', 'search')).toThrow(/not a JSON object/)
    expect(() => parseToolArguments('42', 'search')).toThrow(/not a JSON object/)
    expect(() => parseToolArguments('{bad', 'search')).toThrow(/not a JSON object/)
    expect(() => parseToolArguments([1, 2], 'search')).toThrow(/not a JSON object/)
    expect(() => parseToolArguments(42, 'search')).toThrow(/not a JSON object/)
    expect(() => parseToolArguments(true, 'search')).toThrow(/not a JSON object/)

    // Round-trip tool messages + Ollama URL image rejection
    const asst = assistantTurn({
      content: 'checking',
      toolCalls: [{ id: 'c1', name: 'lookup', arguments: { id: 1 } }],
    })
    const resTurn = toolResultsTurn([{ toolCallId: 'c1', name: 'lookup', content: '{"ok":true}' }])
    const openaiMsgs = toChatCompletionMessages([asst, resTurn], { argumentsAsString: true })
    expect(openaiMsgs).toHaveLength(2)
    expect(openaiMsgs[1]).toEqual({ role: 'tool', tool_call_id: 'c1', tool_name: 'lookup', content: '{"ok":true}' })

    expect(() => toOllamaMessages([
      { role: 'user', content: [{ type: 'image_url', imageUrl: 'https://example.com/cat.png' }] },
    ])).toThrow(/Ollama takes image bytes, not a URL/)
  })

  test('fetchWithRetry normalizes negative/NaN maxRetries and zero baseDelayMs without returning undefined', async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return new Response('ok', { status: 200 })
    }) as unknown as typeof fetch

    const r1 = await fetchWithRetry('https://example.test/api', {}, { maxRetries: -5 })
    expect(r1.status).toBe(200)
    expect(calls).toBe(1)

    const r2 = await fetchWithRetry('https://example.test/api', {}, { maxRetries: Number.NaN })
    expect(r2.status).toBe(200)
    expect(calls).toBe(2)

    // Retry with baseDelayMs: 0 on 503 succeeds cleanly
    let retryCalls = 0
    globalThis.fetch = (async () => {
      retryCalls++
      return retryCalls === 1
        ? new Response('busy', { status: 503 })
        : new Response('recovered', { status: 200 })
    }) as unknown as typeof fetch

    const r3 = await fetchWithRetry('https://example.test/api', {}, { maxRetries: 2, baseDelayMs: 0, maxDelayMs: 10 })
    expect(r3.status).toBe(200)
    expect(retryCalls).toBe(2)
  })

  test('calculateCostUsd and BudgetGuard ignore NaN/Infinity inputs so tenant budgets cannot be poisoned', () => {
    expect(calculateCostUsd('gpt-4o', { promptTokens: Number.NaN, completionTokens: 1000 })).toBeCloseTo(0.01, 10)
    expect(calculateCostUsd('gpt-4o', { promptTokens: Number.POSITIVE_INFINITY, completionTokens: 0 })).toBe(0)

    const guard = createAIBudgetGuard({ maxCostUsd: 1, maxTokens: 100, autoTrack: false })
    guard.record({ tenantId: 't1', promptTokens: Number.NaN, completionTokens: 50, costUsd: Number.NaN })

    const snap = guard.usage('t1')
    expect(Number.isFinite(snap.costUsd)).toBe(true)
    expect(snap.totalTokens).toBe(50)

    // Budget enforcement must still trigger after the NaN record
    expect(() => guard.check('t1', { tokens: 51 })).toThrow(AIBudgetExceededError)
    expect(() => guard.check('t1', { tokens: Number.NaN })).not.toThrow()
    guard.dispose()
  })

  test('recordUsage snapshots reporters so mid-dispatch unregister never skips subsequent reporters', () => {
    const fired: string[] = []
    let unregisterFirst: (() => void) | undefined
    unregisterFirst = onUsage(() => {
      fired.push('first')
      unregisterFirst?.()
    })
    onUsage(() => {
      fired.push('second')
    })

    const snapshot = listUsageReporters()
    expect(snapshot).toHaveLength(2)

    recordUsage({
      provider: 'openai',
      model: 'gpt-4o',
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      durationMs: 25,
      timestamp: Date.now(),
    })

    expect(fired).toEqual(['first', 'second'])
    // Snapshot captured earlier must not have been mutated in place
    expect(snapshot).toHaveLength(2)
    expect(listUsageReporters()).toHaveLength(1)
  })
})
