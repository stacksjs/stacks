import { afterEach, describe, expect, test } from 'bun:test'
import { runAgent } from '../src/agent'
import { AIBudgetExceededError, calculateCostUsd, createAIBudgetGuard, MODEL_PRICING, registerModelPricing } from '../src/budget'
import { createAIClient, createFallbackAIClient, parseAIObject, validateAISchema } from '../src/client'
import { completeStream } from '../src/complete'
import { createDevMCPServer } from '../src/dev-mcp'
import { createEmbedding, rag, VectorIndex } from '../src/search'
import { createSemanticCache } from '../src/semantic-cache'
import { toAISseResponse } from '../src/sse'
import type { AIMessage, AIResult, AIStreamEvent, ConfiguredAIClient } from '../src/types'
import { clearUsageReporters, onUsage, recordUsage } from '../src/utils/usage'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  clearUsageReporters()
})

function sseStreamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function makeMockClient(
  provider: ConfiguredAIClient['provider'],
  overrides: Partial<ConfiguredAIClient>,
): ConfiguredAIClient {
  const base: ConfiguredAIClient = {
    provider,
    configuration: { provider, model: 'mock-model', configured: true, source: 'config' },
    async generate() {
      return { content: 'ok', model: 'mock-model' }
    },
    async generateObject<T>() {
      return { data: {} as T, result: { content: '{}', model: 'mock-model' } }
    },
    async* streamEvents(): AsyncGenerator<AIStreamEvent, void, undefined> {
      yield { type: 'text', text: 'ok' }
      yield { type: 'done', result: { content: 'ok', model: 'mock-model' } }
    },
    async* stream(): AsyncGenerator<string, AIResult, undefined> {
      yield 'ok'
      return { content: 'ok', model: 'mock-model' }
    },
    runAgent(opts) {
      return runAgent({ ...opts, client: base })
    },
    ...overrides,
  }
  return base
}

describe('completeStream per-provider driverConfig forwarding', () => {
  test('passes custom apiKey, baseUrl, and anthropicVersion to streaming driver (never ignored)', async () => {
    const requests: Array<{ url: string, headers: Record<string, string> }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      })
      return sseStreamResponse([
        `data: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-custom', usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`,
        `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'world!' } })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ])
    }) as typeof fetch

    const outputs: string[] = []
    for await (const item of completeStream(
      { before: 'Hello ', kind: 'text' },
      {
        cache: false,
        config: {
          default: 'anthropic',
          drivers: {
            anthropic: {
              apiKey: 'sk-ant-custom-stream',
              baseUrl: 'https://proxy.anthropic.internal/v1',
              anthropicVersion: '2024-10-01',
              model: 'claude-custom',
            },
          },
        },
      },
    )) {
      outputs.push(item.completion)
    }

    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe('https://proxy.anthropic.internal/v1/messages')
    expect(requests[0]!.headers['x-api-key']).toBe('sk-ant-custom-stream')
    expect(requests[0]!.headers['anthropic-version']).toBe('2024-10-01')
    expect(outputs[outputs.length - 1]).toBe('world!')
  })

  test('passes custom OpenAI baseUrl and apiKey during completeStream', async () => {
    const seen: Array<{ url: string, auth: string }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      seen.push({ url: String(input), auth: headers.Authorization ?? '' })
      return sseStreamResponse([
        `data: ${JSON.stringify({ model: 'gpt-local', choices: [{ delta: { content: 'milk' }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ model: 'gpt-local', choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
        `data: [DONE]\n\n`,
      ])
    }) as typeof fetch

    const chunks: string[] = []
    for await (const item of completeStream(
      { before: 'Buy ', kind: 'todo' },
      {
        cache: false,
        config: {
          default: 'openai',
          drivers: {
            openai: {
              apiKey: 'sk-custom-openai',
              baseUrl: 'https://gateway.local/v1',
              model: 'gpt-local',
            },
          },
        },
      },
    )) {
      chunks.push(item.completion)
    }

    expect(seen).toEqual([{ url: 'https://gateway.local/v1/chat/completions', auth: 'Bearer sk-custom-openai' }])
    expect(chunks[chunks.length - 1]).toBe('milk')
  })
})

describe('ConfiguredAIClient.stream and streamEvents', () => {
  test('streams text deltas and typed events from string prompt or AIMessage[]', async () => {
    globalThis.fetch = (async () => sseStreamResponse([
      `data: ${JSON.stringify({ model: 'gpt-4o', choices: [{ delta: { content: 'Hello' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ model: 'gpt-4o', choices: [{ delta: { content: ' world' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ model: 'gpt-4o', choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
      `data: ${JSON.stringify({ model: 'gpt-4o', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`,
      `data: [DONE]\n\n`,
    ])) as unknown as typeof fetch

    const client = createAIClient({
      default: 'openai',
      drivers: { openai: { apiKey: 'test-key', model: 'gpt-4o' } },
    })

    const deltas: string[] = []
    for await (const delta of client.stream('Say hi'))
      deltas.push(delta)
    expect(deltas).toEqual(['Hello', ' world'])

    const events: AIStreamEvent[] = []
    for await (const ev of client.streamEvents([{ role: 'user', content: 'Say hi' }]))
      events.push(ev)
    expect(events.map(e => e.type)).toEqual(['text', 'text', 'done'])
    const done = events[2] as Extract<AIStreamEvent, { type: 'done' }>
    expect(done.result.content).toBe('Hello world')
    expect(done.result.usage?.totalTokens).toBe(5)
  })
})

describe('toAISseResponse', () => {
  test('frames text and AIStreamEvent items with SSE headers and [DONE] terminator', async () => {
    async function* source(): AsyncGenerator<string | AIStreamEvent> {
      yield 'Hi '
      yield { type: 'text', text: 'there' }
      yield { type: 'done', result: { content: 'Hi there', model: 'gpt-4o' } }
    }

    const res = toAISseResponse(source(), { headers: { 'X-Custom': 'yes' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('text/event-stream')
    expect(res.headers.get('X-Custom')).toBe('yes')

    const body = await res.text()
    const lines = body.trim().split('\n\n')
    expect(lines).toEqual([
      'data: {"type":"text","text":"Hi "}',
      'data: {"type":"text","text":"there"}',
      'data: {"type":"done","result":{"content":"Hi there","model":"gpt-4o"}}',
      'data: [DONE]',
    ])
  })

  test('terminates cleanly on AbortSignal without emitting [DONE] and calls iterator.return()', async () => {
    const controller = new AbortController()
    let returnCalled = false
    let step = 0

    const iterable: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            step++
            if (step === 1)
              return { value: 'chunk-1', done: false }
            await new Promise(resolve => setTimeout(resolve, 200))
            return { value: 'chunk-2', done: false }
          },
          async return() {
            returnCalled = true
            return { value: undefined, done: true }
          },
        }
      },
    }

    const res = toAISseResponse(iterable, { signal: controller.signal })
    const reader = res.body!.getReader()
    const first = await reader.read()
    const firstText = new TextDecoder().decode(first.value)
    expect(firstText).toContain('chunk-1')

    controller.abort()
    const second = await reader.read()
    expect(second.done).toBe(true)
    expect(returnCalled).toBe(true)
  })
})

describe('multi-turn runAgent & client.runAgent', () => {
  test('rejects ambiguous tool call IDs before any tool in the batch executes', async () => {
    let writes = 0
    const call = { id: 'same', name: 'write', arguments: {} }
    const client = makeMockClient('openai', {
      async generate() {
        return { model: 'mock', content: '', toolCalls: [call, { ...call }] }
      },
    })
    await expect(client.runAgent({
      prompt: 'Save',
      tools: { write: { execute: () => ++writes } },
    })).rejects.toThrow(/tool call ID/)
    expect(writes).toBe(0)
  })

  test('runs parallel tool calls, validates schemas, accumulates usage, and invokes onStepFinish', async () => {
    let turn = 0
    const toolOrder: string[] = []
    const stepLog: number[] = []

    const mockClient = makeMockClient('openai', {
      async generate(messages: AIMessage[]): Promise<AIResult> {
        turn++
        if (turn === 1) {
          return {
            content: 'Let me check both.',
            model: 'gpt-4o',
            toolCalls: [
              { id: 'c1', name: 'weather', arguments: { city: 'Austin' } },
              { id: 'c2', name: 'time', arguments: { tz: 'CST' } },
            ],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
            finishReason: 'tool_calls',
          }
        }
        // Verify tool results arrived back in messages
        const lastMessage = messages[messages.length - 1]!
        expect(lastMessage.role).toBe('user')
        expect(Array.isArray(lastMessage.content)).toBe(true)
        return {
          content: 'It is 78F and 3pm in Austin.',
          model: 'gpt-4o',
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          finishReason: 'stop',
        }
      },
    })

    const result = await mockClient.runAgent({
      prompt: 'Weather and time in Austin?',
      maxSteps: 5,
      tools: {
        weather: {
          description: 'Get weather',
          schema: { type: 'object', required: ['city'], properties: { city: { type: 'string' } } },
          async execute(args: { city: string }) {
            toolOrder.push('weather:start')
            await Bun.sleep(20)
            toolOrder.push('weather:end')
            return { city: args.city, tempF: 78 }
          },
        },
        time: {
          description: 'Get time',
          async execute(args: { tz: string }) {
            toolOrder.push('time:start')
            await Bun.sleep(5)
            toolOrder.push('time:end')
            return { tz: args.tz, time: '3pm' }
          },
        },
      },
      onStepFinish(step) {
        stepLog.push(step.step)
      },
    })

    expect(result.text).toBe('It is 78F and 3pm in Austin.')
    expect(result.steps).toHaveLength(2)
    expect(result.toolCalls).toHaveLength(2)
    expect(result.usage).toEqual({ promptTokens: 30, completionTokens: 15, totalTokens: 45 })
    expect(stepLog).toEqual([1, 2])
    // Parallel execution: time starts before weather finishes
    expect(toolOrder.indexOf('time:start')).toBeLessThan(toolOrder.indexOf('weather:end'))
  })

  test('reports schema errors and unknown tools back to LLM and respects maxSteps & AbortSignal', async () => {
    let calls = 0
    const mockClient = makeMockClient('anthropic', {
      async generate(): Promise<AIResult> {
        calls++
        return {
          content: '',
          model: 'claude-sonnet-4-6',
          toolCalls: [{ id: `id-${calls}`, name: calls === 1 ? 'strictTool' : 'missingTool', arguments: { count: 'not-a-number' } }],
        }
      },
    })

    const res = await runAgent({
      client: mockClient,
      prompt: 'Loop forever',
      maxSteps: 3,
      tools: {
        strictTool: {
          schema: { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } },
          execute: () => 'never',
        },
      },
    })
    expect(res.finishReason).toBe('max_steps')
    expect(res.steps).toHaveLength(3)
    expect(res.toolCalls).toHaveLength(2)
    expect(res.toolCalls[0]!.isError).toBe(true)
    expect(res.toolCalls[0]!.result).toContain('Invalid arguments')
    expect(res.toolCalls[1]!.isError).toBe(true)
    expect(res.toolCalls[1]!.result).toContain('Unknown tool')
    // Final exhausted step must not execute tools whose results would be discarded
    expect(res.steps[2]!.toolCalls).toEqual([])

    const ac = new AbortController()
    ac.abort(new Error('user cancelled'))
    await expect(runAgent({ client: mockClient, prompt: 'hi', signal: ac.signal })).rejects.toThrow('user cancelled')
  })
})

describe('createFallbackAIClient', () => {
  test('uses actual provider HTTP status even when the response text is misleading', async () => {
    const primary = createAIClient({ default: 'openai', drivers: { openai: { apiKey: 'test' } } })
    const client = createFallbackAIClient([primary, makeMockClient('ollama', {})])
    globalThis.fetch = (async () => new Response('busy', { status: 503 })) as typeof fetch
    expect((await client.generate([], { maxRetries: 0 })).content).toBe('ok')
    expect((await client.stream('hi', { maxRetries: 0 }).next()).value).toBe('ok')
    globalThis.fetch = (async () => new Response('invalid timeout setting', { status: 400 })) as typeof fetch
    await expect(client.generate([])).rejects.toMatchObject({ status: 400 })
  })

  test('stops failover when the caller cancels with a timeout reason', async () => {
    const controller = new AbortController()
    const reason = new Error('network timeout')
    const primary = makeMockClient('openai', {
      async generate() {
        controller.abort(reason)
        throw reason
      },
    })
    const client = createFallbackAIClient([primary, makeMockClient('ollama', {})])
    await expect(client.generate([], { signal: controller.signal })).rejects.toBe(reason)
    await expect(client.stream('hi', { signal: controller.signal }).next()).rejects.toBe(reason)
    await expect(client.generateObject([], {}, { signal: controller.signal })).rejects.toBe(reason)
  })

  test('fails over on 429, 5xx, timeout, and network errors, and does not fail over on 400 or AbortError', async () => {
    const fallbackEvents: Array<{ from: string, to: string, index: number }> = []
    const primary = makeMockClient('anthropic', {
      async generate() {
        throw Object.assign(new Error('HTTP 429 rate limit exceeded'), { status: 429 })
      },
    })
    const secondary = makeMockClient('openai', {
      async generate() {
        throw Object.assign(new Error('503 Service Unavailable'), { status: 503 })
      },
    })
    const tertiary = makeMockClient('ollama', {
      async generate() {
        return { content: 'saved by ollama', model: 'llama3.2' }
      },
    })

    const router = createFallbackAIClient([primary, secondary, tertiary], {
      onFallback: ev => fallbackEvents.push({ from: ev.from.provider, to: ev.to.provider, index: ev.index }),
    })

    const result = await router.generate([{ role: 'user', content: 'Hello' }])
    expect(result.content).toBe('saved by ollama')
    expect(fallbackEvents).toEqual([
      { from: 'anthropic', to: 'openai', index: 0 },
      { from: 'openai', to: 'ollama', index: 1 },
    ])

    // 400 bad request must NOT fall back
    let secondCalled = false
    const badReqClient = createFallbackAIClient([
      makeMockClient('openai', {
        async generate() {
          throw Object.assign(new Error('Invalid request'), { status: 400 })
        },
      }),
      makeMockClient('anthropic', {
        async generate() {
          secondCalled = true
          return { content: 'should not reach', model: 'claude' }
        },
      }),
    ])
    await expect(badReqClient.generate([{ role: 'user', content: 'hi' }])).rejects.toThrow('Invalid request')
    expect(secondCalled).toBe(false)
  })

  test('fails over on streaming before first event', async () => {
    const failing = makeMockClient('anthropic', {
      async* streamEvents(): AsyncGenerator<AIStreamEvent, void, undefined> {
        throw new Error('fetch failed: ECONNRESET')
      },
    })
    const healthy = makeMockClient('openai', {
      async* streamEvents(): AsyncGenerator<AIStreamEvent, void, undefined> {
        yield { type: 'text', text: 'recovered' }
        yield { type: 'done', result: { content: 'recovered', model: 'gpt-4o' } }
      },
    })

    const router = createFallbackAIClient([failing, healthy])
    const chunks: string[] = []
    for await (const text of router.stream('hi'))
      chunks.push(text)
    expect(chunks).toEqual(['recovered'])
  })
})

describe('parseAIObject arrays and upgraded validateAISchema', () => {
  test('parseAIObject parses top-level JSON arrays (bare, fenced, and prose-wrapped)', () => {
    expect(parseAIObject('[{"id":1},{"id":2}]')).toEqual([{ id: 1 }, { id: 2 }])
    expect(parseAIObject('```json\n[1, 2, 3]\n```')).toEqual([1, 2, 3])
    expect(parseAIObject('Here are the items:\n[{"name":"a"}]\nHope that helps!')).toEqual([{ name: 'a' }])
    expect(parseAIObject('Result: {"ok":true}')).toEqual({ ok: true })
  })

  test('validateAISchema supports anyOf, oneOf, allOf, and string formats (email, uri/url, uuid, date-time, date)', () => {
    // String formats
    expect(validateAISchema('ada@example.com', { type: 'string', format: 'email' })).toEqual([])
    expect(validateAISchema('not-an-email', { type: 'string', format: 'email' })).toHaveLength(1)

    expect(validateAISchema('https://stacksjs.com/docs', { type: 'string', format: 'uri' })).toEqual([])
    expect(validateAISchema('https://stacksjs.com', { type: 'string', format: 'url' })).toEqual([])
    expect(validateAISchema('not a url', { type: 'string', format: 'url' })).toHaveLength(1)

    expect(validateAISchema('550e8400-e29b-41d4-a716-446655440000', { type: 'string', format: 'uuid' })).toEqual([])
    expect(validateAISchema('1234', { type: 'string', format: 'uuid' })).toHaveLength(1)

    expect(validateAISchema('2026-06-15T14:30:00Z', { type: 'string', format: 'date-time' })).toEqual([])
    expect(validateAISchema('2026-06-15', { type: 'string', format: 'date-time' })).toHaveLength(1)

    expect(validateAISchema('2026-02-28', { type: 'string', format: 'date' })).toEqual([])
    expect(validateAISchema('2026-02-30', { type: 'string', format: 'date' })).toHaveLength(1)

    // anyOf
    const anyOfSchema = { anyOf: [{ type: 'string' }, { type: 'integer' }] }
    expect(validateAISchema('ok', anyOfSchema)).toEqual([])
    expect(validateAISchema(42, anyOfSchema)).toEqual([])
    expect(validateAISchema(true, anyOfSchema)).toHaveLength(1)

    // oneOf (must match EXACTLY one)
    const oneOfSchema = { oneOf: [{ type: 'number', minimum: 0 }, { type: 'number', maximum: 10 }] }
    expect(validateAISchema(-5, oneOfSchema)).toEqual([])
    expect(validateAISchema(20, oneOfSchema)).toEqual([])
    expect(validateAISchema(5, oneOfSchema)).toHaveLength(1) // matches both!

    // allOf
    const allOfSchema = {
      allOf: [
        { type: 'object', required: ['a'], properties: { a: { type: 'string' } } },
        { type: 'object', required: ['b'], properties: { b: { type: 'number' } } },
      ],
    }
    expect(validateAISchema({ a: 'x', b: 1 }, allOfSchema)).toEqual([])
    expect(validateAISchema({ a: 'x' }, allOfSchema)).toHaveLength(1)
  })
})

describe('model pricing & tenant BudgetGuard', () => {
  test('remaining allowance excludes expired reservations without a separate check', () => {
    let now = 0
    const guard = createAIBudgetGuard({ maxTokens: 10, autoTrack: false, now: () => now })
    guard.reserve('tenant', { tokens: 5 })
    now = 6 * 60_000
    expect(guard.remaining('tenant').tokens).toBe(10)
  })

  test('cost includes the missing token category when the total is known', () => {
    expect(calculateCostUsd('gpt-4o', { totalTokens: 1000, promptTokens: 800 })).toBe(0.004)
    expect(calculateCostUsd('gpt-4o', { totalTokens: 1000, completionTokens: 200 })).toBe(0.004)
    const guard = createAIBudgetGuard({ autoTrack: false, maxCostUsd: 0.003 })
    expect(() => guard.record({ model: 'gpt-4o', totalTokens: 1000, promptTokens: 800 }))
      .toThrow(AIBudgetExceededError)
  })

  test('a stale nonzero total cannot discount known input and output tokens', () => {
    const guard = createAIBudgetGuard({ autoTrack: false, maxTokens: 10 })
    expect(() => guard.record({ promptTokens: 9, completionTokens: 4, totalTokens: 9 }))
      .toThrow(AIBudgetExceededError)
    expect(guard.usage().totalTokens).toBe(13)
  })

  test('record returns an independent snapshot of recorded spend', () => {
    const guard = createAIBudgetGuard({ autoTrack: false, maxTokens: 10 })
    const receipt = guard.record({ totalTokens: 10 })
    receipt.totalTokens = 0
    expect(() => guard.check()).toThrow(AIBudgetExceededError)
  })

  test('calculates cost for built-in and custom models and enforces tenant budgets via recordUsage hook', () => {
    expect(MODEL_PRICING['gpt-4o']).toBeDefined()
    expect(MODEL_PRICING['claude-sonnet-4-6']).toBeDefined()

    // 1M input ($3) + 500k output ($7.5) = $10.50
    expect(calculateCostUsd('claude-sonnet-4-6', { promptTokens: 1_000_000, completionTokens: 500_000 })).toBeCloseTo(10.5, 6)
    // Bedrock geo-prefixed model resolves pricing too
    expect(calculateCostUsd('us.anthropic.claude-sonnet-4-6', { promptTokens: 1_000_000, completionTokens: 0 })).toBeCloseTo(3, 6)

    registerModelPricing('custom-fast-1', { inputPerMillion: 1, outputPerMillion: 2 })
    expect(calculateCostUsd('custom-fast-1', { promptTokens: 500_000, completionTokens: 500_000 })).toBeCloseTo(1.5, 6)

    let currentTime = 1_000_000
    const guard = createAIBudgetGuard({
      maxCostUsd: 0.05,
      maxTokens: 10_000,
      windowMs: 60_000,
      now: () => currentTime,
    })

    try {
      // Automatic hook from recordUsage()
      recordUsage({
        provider: 'openai',
        model: 'gpt-4o',
        promptTokens: 2000,
        completionTokens: 1000,
        totalTokens: 3000,
        durationMs: 50,
        timestamp: currentTime,
        metadata: { tenantId: 'acme' },
      })

      const snap = guard.usage('acme')
      expect(snap.totalTokens).toBe(3000)
      expect(snap.costUsd).toBeCloseTo(0.015, 6)
      expect(guard.remaining('acme').tokens).toBe(7000)
      expect(guard.remaining('acme').costUsd).toBeCloseTo(0.035, 6)

      // Recording over token limit throws AIBudgetExceededError
      expect(() => guard.record({ tenantId: 'acme', model: 'gpt-4o-mini', promptTokens: 8000, completionTokens: 0 }))
        .toThrow(AIBudgetExceededError)

      // check() throws while over limit
      expect(() => guard.check('acme')).toThrow(AIBudgetExceededError)

      // Window expiration resets allowance
      currentTime += 61_000
      expect(() => guard.check('acme')).not.toThrow()
      expect(guard.usage('acme').totalTokens).toBe(0)
    }
    finally {
      guard.dispose()
    }
  })
})

describe('createSemanticCache', () => {
  test('drops expired entries before evicting older live results at capacity', async () => {
    let now = 0
    const cache = createSemanticCache({ maxEntries: 2, now: () => now })
    await cache.set('kept', 'long-lived')
    await cache.set('expired', 'short-lived', { ttlMs: 1 })
    now = 5
    await cache.set('new', 'new')
    expect((await cache.get('kept'))?.value).toBe('long-lived')
    expect(cache.stats().evictions).toBe(0)
  })

  test('rechecks expiration after waiting for a query embedding', async () => {
    let now = 0
    const cache = createSemanticCache({
      now: () => now,
      embedder: async () => {
        now = 20
        return [1, 0]
      },
    })
    await cache.set('one', 'expired', { embedding: [1, 0], ttlMs: 10 })
    expect(await cache.get('similar')).toBeUndefined()
  })

  test('uses exact-hash fast path without embedder, performs cosine similarity lookup, and enforces LRU + TTL', async () => {
    let embedCalls = 0
    const vectors: Record<string, number[]> = {
      'what is stacks?': [1, 0, 0],
      'tell me about stacks': [0.98, 0.19, 0], // cos sim ~ 0.981
      'unrelated cooking recipe': [0, 1, 0],
      'entry-c': [0, 0, 1],
    }

    let now = 1000
    const cache = createSemanticCache<string>({
      threshold: 0.92,
      maxEntries: 2,
      ttlMs: 5000,
      now: () => now,
      embedder: async (text) => {
        embedCalls++
        return vectors[text] ?? [0.5, 0.5, 0.5]
      },
    })

    await cache.set('what is stacks?', 'A full-stack TypeScript framework.')
    expect(embedCalls).toBe(1)

    // Exact match does NOT call embedder
    const exact = await cache.get('what is stacks?')
    expect(exact?.hitType).toBe('exact')
    expect(exact?.value).toBe('A full-stack TypeScript framework.')
    expect(embedCalls).toBe(1)

    // Semantic match hits via cosine similarity
    const semantic = await cache.get('tell me about stacks')
    expect(semantic?.hitType).toBe('semantic')
    expect(semantic?.similarity).toBeGreaterThan(0.92)
    expect(semantic?.value).toBe('A full-stack TypeScript framework.')

    // Unrelated query misses
    expect(await cache.get('unrelated cooking recipe')).toBeUndefined()

    // LRU eviction with maxEntries = 2
    await cache.set('unrelated cooking recipe', 'Pasta')
    await cache.get('what is stacks?') // refresh MRU
    await cache.set('entry-c', 'C') // should evict 'unrelated cooking recipe'
    expect(cache.stats().evictions).toBe(1)
    expect(cache.stats().size).toBe(2)

    // wrap() caches underlying LLM calls
    let fnCalls = 0
    const wrapped = cache.wrap(async (prompt: string) => {
      fnCalls++
      return `computed:${prompt}`
    })
    expect(await wrapped('what is stacks?')).toBe('A full-stack TypeScript framework.')
    expect(fnCalls).toBe(0)

    // TTL expiration
    now += 6000
    expect(await wrapped('what is stacks?')).toBe('computed:what is stacks?')
    expect(fnCalls).toBe(1)

    cache.clear()
    expect(cache.stats().size).toBe(0)
  })
})

describe('search.ts driver fixes (Ollama batched /api/embed, fallback, retry, config, recordUsage)', () => {
  test('maps indexed embedding batches back to the original document order', async () => {
    const options = { provider: 'openai' as const, apiKey: 'test', config: {} }
    const first = { index: 0, embedding: [1, 0] }
    const second = { index: 1, embedding: [0, 1] }
    globalThis.fetch = (async () => Response.json({ data: [second, first] })) as typeof fetch
    expect(await createEmbedding(['a', 'b'], options)).toEqual([[1, 0], [0, 1]])
    globalThis.fetch = (async () => Response.json({ data: [first, first] })) as typeof fetch
    await expect(createEmbedding(['a', 'b'], options)).rejects.toThrow(/indices/)
  })

  test('rejects malformed embedding batches before indexing any documents', async () => {
    const index = new VectorIndex({ provider: 'openai', apiKey: 'test', config: {} })
    const documents = [{ id: 'a', content: 'one' }, { id: 'b', content: 'two' }]
    for (const embedding of [undefined, [], 'value', [null], ['1'], [1, 2]]) {
      const data = [{ index: 0, embedding: [1] }, { index: 1, embedding }]
      globalThis.fetch = (async () => Response.json({ data })) as unknown as typeof fetch
      await expect(index.add(documents)).rejects.toThrow(/embedding/i)
      expect(index.size).toBe(0)
    }
    globalThis.fetch = (async () => new Response('{"data":[{"embedding":[1]},{"embedding":[1e999]}]}')) as unknown as typeof fetch
    await expect(index.add(documents)).rejects.toThrow(/embedding/i)
    expect(index.size).toBe(0)
  })

  test('uses Ollama /api/embed in one batched call, falls back to /api/embeddings on 404, and records usage', async () => {
    const usageRecords: any[] = []
    onUsage(r => { usageRecords.push(r) })

    // 1. Batched /api/embed
    const batchCalls: Array<{ url: string, body: any }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      batchCalls.push({ url: String(input), body: JSON.parse(String(init?.body)) })
      return new Response(JSON.stringify({
        model: 'nomic-embed-text',
        embeddings: [[1, 0], [0, 1]],
        prompt_eval_count: 12,
      }), { status: 200 })
    }) as typeof fetch

    const vectors = await createEmbedding(['doc 1', 'doc 2'], {
      provider: 'ollama',
      config: { drivers: { ollama: { host: 'http://ollama.local:11434' } } },
    })
    expect(vectors).toEqual([[1, 0], [0, 1]])
    expect(batchCalls).toHaveLength(1)
    expect(batchCalls[0]!.url).toBe('http://ollama.local:11434/api/embed')
    expect(batchCalls[0]!.body).toEqual({ model: 'nomic-embed-text', input: ['doc 1', 'doc 2'] })
    expect(usageRecords.at(-1)?.promptTokens).toBe(12)

    // 2. Fallback to /api/embeddings when /api/embed returns 404
    const fallbackUrls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      fallbackUrls.push(url)
      if (url.endsWith('/api/embed'))
        return new Response('not found', { status: 404 })
      return new Response(JSON.stringify({ embedding: [0.5, 0.5] }), { status: 200 })
    }) as typeof fetch

    const fallbackVecs = await createEmbedding(['a', 'b'], {
      provider: 'ollama',
      host: 'http://legacy-ollama:11434',
    })
    expect(fallbackVecs).toEqual([[0.5, 0.5], [0.5, 0.5]])
    expect(fallbackUrls).toEqual([
      'http://legacy-ollama:11434/api/embed',
      'http://legacy-ollama:11434/api/embeddings',
      'http://legacy-ollama:11434/api/embeddings',
    ])
  })

  test('RAG respects config.drivers overrides, retries transient 503, and calls recordUsage', async () => {
    const usageRecords: any[] = []
    onUsage(r => { usageRecords.push(r) })

    let chatAttempts = 0
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/embeddings')) {
        return new Response(JSON.stringify({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 4, total_tokens: 4 } }), { status: 200 })
      }
      chatAttempts++
      if (chatAttempts === 1)
        return new Response('temporary overload', { status: 503 })
      return new Response(JSON.stringify({
        model: 'gpt-4o-custom',
        choices: [{ message: { content: 'Answer [Source 1]' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 25, completion_tokens: 8, total_tokens: 33 },
      }), { status: 200 })
    }) as typeof fetch

    const index = new VectorIndex({
      provider: 'openai',
      config: { drivers: { openai: { apiKey: 'cfg-openai-key', baseUrl: 'https://custom.openai/v1' } } },
    })
    index.addWithEmbedding({ id: '1', content: 'Stacks runs on Bun.' }, [1, 0])

    const res = await rag('What does Stacks run on?', index, {
      provider: 'openai',
      maxRetries: 2,
      config: { drivers: { openai: { apiKey: 'cfg-openai-key', baseUrl: 'https://custom.openai/v1', model: 'gpt-4o-custom' } } },
    })

    expect(chatAttempts).toBe(2)
    expect(res.content).toBe('Answer [Source 1]')
    expect(usageRecords.some(r => r.provider === 'openai' && r.metadata?.feature === 'rag' && r.totalTokens === 33)).toBe(true)
  })
})

describe('dev-mcp tinker_eval with @stacksjs/tinker session', () => {
  test('executes TypeScript with persistent declarations and top-level await when tinkerSession is enabled', async () => {
    const server = createDevMCPServer({
      tinkerSession: { boot: false },
      tinkerContext: { seedMultiplier: 7 },
    })

    const callTool = async (code: string, timeoutMs?: number) => {
      const resp = await server.handle(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'tinker_eval', arguments: { code, ...(timeoutMs ? { timeoutMs } : {}) } },
        }),
      }))
      const body = await resp.json() as { result?: any, error?: any }
      if (body.error)
        throw new Error(`RPC error ${body.error.code}: ${body.error.message}`)
      return body.result
    }

    const r1 = await callTool('const typedVal: number = 6 * seedMultiplier; console.log("computed", typedVal); typedVal')
    expect(r1.isError).toBeFalsy()
    expect(r1.structuredContent.result).toBe(42)
    expect(r1.structuredContent.logs).toContain('computed 42')

    // Variable persisted across calls via tinker session globals
    const r2 = await callTool('typedVal + 8')
    expect(r2.isError).toBeFalsy()
    expect(r2.structuredContent.result).toBe(50)

    // Clean timeout cancellation
    const r3 = await callTool('await new Promise(resolve => setTimeout(resolve, 2000))', 80)
    expect(r3.isError).toBe(true)
    expect(r3.structuredContent.error).toContain('timed out')

    // Clean up test globals
    delete (globalThis as Record<string, unknown>).typedVal
    delete (globalThis as Record<string, unknown>).seedMultiplier
  })
})
