import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { runAgent } from '../src/agent'
import { AIBudgetExceededError, createAIBudgetGuard, registerModelPricing } from '../src/budget'
import { completeStream, completionCache } from '../src/complete'
import { createDevMCPServer, validateReadOnlySql } from '../src/dev-mcp'
import { ollama } from '../src/drivers/ollama'
import { createDurableRetrievalStore } from '../src/durable-retrieval'
import { createSemanticCache } from '../src/semantic-cache'
import { toAISseResponse } from '../src/sse'
import type { AIResult, AIStreamEvent } from '../src/types'
import { clearUsageReporters, onUsage, recordUsage } from '../src/utils/usage'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  clearUsageReporters()
  completionCache.clear()
})

describe('ai security: dev-mcp read-only SQL bypass hardening & DB read-only mode', () => {
  test('rejects backslash-escaped quotes, PostgreSQL E-strings with escapes, and dollar-quoted injection payloads', () => {
    // Classic MySQL / PostgreSQL E-string quote-escape parser differential bypasses
    expect(validateReadOnlySql(`SELECT 'a\\', '; DROP TABLE users; --'`).ok).toBe(false)
    expect(validateReadOnlySql(`SELECT E'a\\', '; DROP TABLE users; --'`).ok).toBe(false)
    expect(validateReadOnlySql(`SELECT 'foo\\'`).ok).toBe(false)
    expect(validateReadOnlySql(`SELECT "col\\"; DROP TABLE users; --"`).ok).toBe(false)

    // PostgreSQL dollar-quoted literals hiding quote/statement boundary
    expect(validateReadOnlySql(`SELECT $$'$$; DROP TABLE users; --'`).ok).toBe(false)
    expect(validateReadOnlySql(`SELECT $tag$'$tag$; DELETE FROM users; --'`).ok).toBe(false)
    expect(validateReadOnlySql(`SELECT $a$unclosed`).ok).toBe(false)
    expect(validateReadOnlySql(`SELECT /* unclosed comment`).ok).toBe(false)

    // Legitimate dollar-quoted read-only SELECT should succeed safely
    expect(validateReadOnlySql(`SELECT $$hello; DROP TABLE users$$ AS msg`).ok).toBe(true)
    expect(validateReadOnlySql(`SELECT $tag$safe; DELETE FROM x$tag$ AS msg`).ok).toBe(true)
    // Legitimate standard SQL '' escape inside string literal succeeds
    expect(validateReadOnlySql(`SELECT 'it''s fine' AS msg`).ok).toBe(true)
  })

  test('enforces PRAGMA query_only = ON on SQLite with restoration in finally, and BEGIN READ ONLY on Postgres/MySQL', async () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'one');`)
    const executedSql: string[] = []

    try {
      const server = createDevMCPServer({
        queryRunner: {
          driver: 'sqlite',
          async query(sql: string) {
            executedSql.push(sql)
            return db.query(sql).all() as Record<string, unknown>[]
          },
        },
      })

      const res = await server.handle(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'database_query', arguments: { sql: 'SELECT * FROM items' } },
        }),
      }))
      const body = await res.json() as { result: { isError?: boolean, structuredContent: any } }
      expect(body.result.isError).toBeFalsy()
      expect(body.result.structuredContent.rows).toEqual([{ id: 1, name: 'one' }])
      expect(executedSql).toContain('PRAGMA query_only = ON')
      expect(executedSql).toContain('PRAGMA query_only = OFF')
      // Confirm SQLite is writable again after restoration in finally
      const status = db.query('PRAGMA query_only').get() as { query_only: number }
      expect(status.query_only).toBe(0)
    }
    finally {
      db.close()
    }

    // PostgreSQL read-only transaction enforcement (success + rollback on error)
    const pgSql: string[] = []
    const pgServer = createDevMCPServer({
      queryRunner: {
        driver: 'postgres',
        async query(sql: string) {
          pgSql.push(sql)
          if (sql.includes('FAIL_ME'))
            throw new Error('boom')
          return [{ ok: 1 }]
        },
      },
    })
    await pgServer.handle(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'database_query', arguments: { sql: 'SELECT 1' } } }),
    }))
    expect(pgSql).toEqual(['BEGIN READ ONLY', 'SELECT 1', 'COMMIT'])

    pgSql.length = 0
    const pgErrRes = await pgServer.handle(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'database_query', arguments: { sql: 'SELECT FAIL_ME' } } }),
    }))
    const pgErrBody = await pgErrRes.json() as { result: { isError?: boolean } }
    expect(pgErrBody.result.isError).toBe(true)
    expect(pgSql).toEqual(['BEGIN READ ONLY', 'SELECT FAIL_ME', 'ROLLBACK'])

    // MySQL read-only transaction enforcement
    const mysqlSql: string[] = []
    const mysqlServer = createDevMCPServer({
      queryRunner: {
        driver: 'mysql',
        async query(sql: string) {
          mysqlSql.push(sql)
          return [{ ok: 1 }]
        },
      },
    })
    await mysqlServer.handle(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'database_query', arguments: { sql: 'SELECT 1' } } }),
    }))
    expect(mysqlSql).toEqual(['START TRANSACTION READ ONLY', 'SELECT 1', 'COMMIT'])
  })
})

describe('ai security: SemanticCache tenant scope partitioning, wrap arg canonicalization & ttlMs <= 0', () => {
  test('enforces scope/namespace isolation on both exact and semantic cosine-similarity lookups', async () => {
    const cache = createSemanticCache<string>({ threshold: 0.9 })
    await cache.set('reset password', 'tenant-a-secret', { scope: 'tenant-a', embedding: [1, 0] })

    // Exact & semantic hits within tenant-a succeed
    expect((await cache.get('reset password', { scope: 'tenant-a' }))?.value).toBe('tenant-a-secret')
    expect((await cache.get('how to reset password?', { scope: 'tenant-a', embedding: [0.99, 0.1] }))?.value).toBe('tenant-a-secret')

    // Tenant-b MUST NOT get exact OR semantic hit from tenant-a
    expect(await cache.get('reset password', { scope: 'tenant-b', embedding: [1, 0] })).toBeUndefined()
    expect(await cache.get('how to reset password?', { namespace: 'tenant-b', embedding: [0.99, 0.1] })).toBeUndefined()

    // Deleting in tenant-b does not touch tenant-a
    expect(cache.delete('reset password', { scope: 'tenant-b' })).toBe(false)
    expect((await cache.get('reset password', { scope: 'tenant-a' }))?.value).toBe('tenant-a-secret')
  })

  test('wrap() includes canonicalized rest args and supports keyExtractor/scopeExtractor without cross-tenant collisions', async () => {
    const vectors: Record<string, number[]> = {
      'summarize report': [1, 0],
      'summarize the report': [0.99, 0.1],
    }
    const cache = createSemanticCache<string>({
      threshold: 0.92,
      embedder: text => vectors[text] ?? [0, 1],
    })

    let calls = 0
    const wrapped = cache.wrap(async (prompt: string, opts: { tenant: string, model: string }) => {
      calls++
      return `${opts.tenant}:${opts.model}:${prompt}`
    })

    const r1 = await wrapped('summarize report', { tenant: 'acme', model: 'gpt-4o' })
    expect(r1).toBe('acme:gpt-4o:summarize report')
    expect(calls).toBe(1)

    // Same options in different key order -> exact cache hit
    const r2 = await wrapped('summarize report', { model: 'gpt-4o', tenant: 'acme' })
    expect(r2).toBe('acme:gpt-4o:summarize report')
    expect(calls).toBe(1)

    // Semantically similar prompt with SAME options -> semantic cache hit
    const r3 = await wrapped('summarize the report', { tenant: 'acme', model: 'gpt-4o' })
    expect(r3).toBe('acme:gpt-4o:summarize report')
    expect(calls).toBe(1)

    // Different tenant with identical prompt -> MUST NOT collide (exact OR semantic)!
    const r4 = await wrapped('summarize report', { tenant: 'globex', model: 'gpt-4o' })
    expect(r4).toBe('globex:gpt-4o:summarize report')
    expect(calls).toBe(2)

    // Custom scopeExtractor + keyExtractor
    const customWrapped = cache.wrap(
      async (prompt: string, ctx: { orgId: string, requestId: string }) => {
        calls++
        return `${ctx.orgId}:${prompt}`
      },
      {
        scopeExtractor: (_p, ctx) => ctx.orgId,
        keyExtractor: prompt => prompt,
      },
    )
    expect(await customWrapped('hello', { orgId: 'org-1', requestId: 'req-1' })).toBe('org-1:hello')
    expect(await customWrapped('hello', { orgId: 'org-1', requestId: 'req-2' })).toBe('org-1:hello')
    expect(calls).toBe(3)
    expect(await customWrapped('hello', { orgId: 'org-2', requestId: 'req-3' })).toBe('org-2:hello')
    expect(calls).toBe(4)
  })

  test('skips cache insertion when ttlMs <= 0', async () => {
    const cache = createSemanticCache<string>({ ttlMs: 0 })
    await cache.set('k1', 'v1')
    expect(cache.stats().size).toBe(0)
    expect(await cache.get('k1')).toBeUndefined()

    const cache2 = createSemanticCache<string>()
    await cache2.set('k2', 'v2', { ttlMs: -50 })
    expect(cache2.stats().size).toBe(0)
  })
})

describe('ai security & concurrency: BudgetGuard NaN safety, pricing validation, bounded store & reservations', () => {
  test('validates registerModelPricing rates and constructor limits/window', () => {
    expect(() => registerModelPricing('bad-1', { inputPerMillion: -1, outputPerMillion: 1 })).toThrow(RangeError)
    expect(() => registerModelPricing('bad-2', { inputPerMillion: Number.NaN, outputPerMillion: 1 })).toThrow(RangeError)
    expect(() => registerModelPricing('bad-3', { inputPerMillion: 1, outputPerMillion: Number.POSITIVE_INFINITY })).toThrow(RangeError)

    expect(() => createAIBudgetGuard({ maxCostUsd: -1 })).toThrow(RangeError)
    expect(() => createAIBudgetGuard({ maxCostUsd: Number.NaN })).toThrow(RangeError)
    expect(() => createAIBudgetGuard({ maxTokens: Number.POSITIVE_INFINITY })).toThrow(RangeError)
    expect(() => createAIBudgetGuard({ windowMs: 0 })).toThrow(RangeError)
    expect(() => createAIBudgetGuard({ windowMs: -100 })).toThrow(RangeError)
    expect(() => createAIBudgetGuard({ maxTenants: 0 })).toThrow(RangeError)
  })

  test('autoTrack sanitizes NaN/negative/Infinity usage inside applyUsage so totalTokens cannot be poisoned', () => {
    const guard = createAIBudgetGuard({ maxTokens: 100, autoTrack: true })
    try {
      recordUsage({
        provider: 'openai',
        model: 'gpt-4o',
        promptTokens: Number.NaN,
        completionTokens: 40,
        totalTokens: Number.NaN,
        durationMs: 10,
        timestamp: Date.now(),
        metadata: { tenantId: 't-poison' },
      })
      const snap = guard.usage('t-poison')
      expect(snap.totalTokens).toBe(40)
      expect(Number.isFinite(snap.costUsd)).toBe(true)
      expect(() => guard.check('t-poison', { tokens: 61 })).toThrow(AIBudgetExceededError)
    }
    finally {
      guard.dispose()
    }
  })

  test('reserve()/release() prevents concurrent budget overruns and bounds in-memory tenant Map', () => {
    let clock = 1000
    const guard = createAIBudgetGuard({
      maxCostUsd: 1.0,
      maxTokens: 100,
      windowMs: 60_000,
      maxTenants: 3,
      autoTrack: false,
      now: () => clock,
    })

    // Reserve 60 tokens for request 1 -> succeeds
    const r1 = guard.reserve('tenant-1', { tokens: 60, costUsd: 0.6 })
    expect(guard.remaining('tenant-1')).toEqual({ costUsd: 0.4, tokens: 40 })

    // Concurrent request 2 asking for 50 tokens -> blocked by in-flight reservation!
    expect(() => guard.reserve('tenant-1', { tokens: 50 })).toThrow(AIBudgetExceededError)
    expect(() => guard.check('tenant-1', { tokens: 41 })).toThrow(AIBudgetExceededError)

    // Releasing r1 restores allowance (and is idempotent)
    expect(guard.release(r1)).toBe(true)
    expect(guard.release(r1)).toBe(false)
    expect(guard.remaining('tenant-1')).toEqual({ costUsd: 1, tokens: 100 })

    // Bounded in-memory store evicts expired/oldest tenants when exceeding maxTenants
    guard.record({ tenantId: 'a', promptTokens: 10 })
    guard.record({ tenantId: 'b', promptTokens: 20 })
    guard.record({ tenantId: 'c', promptTokens: 30 })
    clock += 61_000 // expire a, b, c
    guard.record({ tenantId: 'd', promptTokens: 40 })
    expect(guard.usage('d').totalTokens).toBe(40)
    // Expired entries evicted cleanly
    expect(guard.usage('a').totalTokens).toBe(0)
    guard.dispose()
  })
})

describe('ai streaming, agent, ollama & durable retrieval fixes', () => {
  test('toAISseResponse races hanging iterator.next() against AbortSignal and removes abort listener on cancel()', async () => {
    const controller = new AbortController()
    let returnCalled = false
    const hangingIterable: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            return new Promise(() => {}) // never resolves on its own
          },
          async return() {
            returnCalled = true
            return { value: undefined, done: true }
          },
        }
      },
    }

    const res = toAISseResponse(hangingIterable, { signal: controller.signal })
    const reader = res.body!.getReader()
    const readPromise = reader.read()
    controller.abort()
    const outcome = await Promise.race([
      readPromise,
      Bun.sleep(500).then(() => 'timeout' as const),
    ])
    expect(outcome).not.toBe('timeout')
    expect((outcome as ReadableStreamReadResult<Uint8Array>).done).toBe(true)
    expect(returnCalled).toBe(true)

    // Verify cancel() removes abort listener from signal
    let removed = false
    const fakeController = new AbortController()
    const origRemove = fakeController.signal.removeEventListener.bind(fakeController.signal)
    fakeController.signal.removeEventListener = ((type: string, listener: any, opts?: any) => {
      if (type === 'abort') removed = true
      return origRemove(type, listener, opts)
    }) as any

    const res2 = toAISseResponse(hangingIterable, { signal: fakeController.signal })
    await res2.body!.cancel()
    expect(removed).toBe(true)
  })

  test('completeStream does not cache partial output when aborted before completion', async () => {
    const ac = new AbortController()
    let streamCalls = 0
    const mockStream = async function* (): AsyncGenerator<AIStreamEvent> {
      streamCalls++
      yield { type: 'text', text: 'partial ' }
      if (streamCalls === 1) {
        ac.abort(new Error('cancelled'))
        // Stream ends silently after abort
        return
      }
      yield { type: 'text', text: 'complete text' }
      yield { type: 'done', result: { content: 'partial complete text', model: 'gpt-4o', finishReason: 'stop' } }
    }

    await expect(async () => {
      for await (const _ of completeStream(
        { before: 'Hello ', signal: ac.signal },
        { stream: mockStream, config: { default: 'openai' } },
      )) {
        // consume
      }
    }).toThrow()

    // Next non-aborted call MUST NOT receive cached 'partial '
    const results: string[] = []
    for await (const item of completeStream(
      { before: 'Hello ' },
      { stream: mockStream, config: { default: 'openai' } },
    )) {
      results.push(item.completion)
    }
    expect(streamCalls).toBe(2)
    expect(results.at(-1)).toBe('partial complete text')
  })

  test('runAgent guards maxSteps, uses Object.hasOwn on tool registry, and skips final-step tool execution', async () => {
    const baseClient = {
      async generate(): Promise<AIResult> {
        return {
          content: '',
          model: 'mock',
          toolCalls: [{ id: 'c1', name: 'toString', arguments: {} }],
        }
      },
    }

    await expect(runAgent({ client: baseClient, prompt: 'hi', maxSteps: 0 })).rejects.toThrow(RangeError)
    await expect(runAgent({ client: baseClient, prompt: 'hi', maxSteps: Number.NaN })).rejects.toThrow(RangeError)
    await expect(runAgent({ client: baseClient, prompt: 'hi', maxSteps: Number.POSITIVE_INFINITY })).rejects.toThrow(RangeError)

    // Inherited Object.prototype property (`toString`) MUST be treated as unknown tool
    const protoRes = await runAgent({ client: baseClient, prompt: 'hi', maxSteps: 2, tools: {} })
    expect(protoRes.toolCalls).toHaveLength(1)
    expect(protoRes.toolCalls[0]!.isError).toBe(true)
    expect(protoRes.toolCalls[0]!.result).toContain('Unknown tool "toString"')

    // Side-effecting tool on final exhausted step MUST NOT execute
    let sideEffects = 0
    const loopingClient = {
      async generate(): Promise<AIResult> {
        return {
          content: 'trying again',
          model: 'mock',
          toolCalls: [{ id: 't1', name: 'chargeCard', arguments: {} }],
        }
      },
    }
    const exhausted = await runAgent({
      client: loopingClient,
      prompt: 'pay',
      maxSteps: 1,
      tools: {
        chargeCard: {
          execute() {
            sideEffects++
            return 'charged'
          },
        },
      },
    })
    expect(exhausted.finishReason).toBe('max_steps')
    expect(sideEffects).toBe(0)
    expect(exhausted.toolCalls).toHaveLength(0)
    // Every call in the conversation is answered, so it can be sent on.
    expect(exhausted.messages.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', toolResult: { toolCallId: 't1', name: 'chargeCard', content: 'Error: "chargeCard" was not run. The agent stopped at its limit of 1 step.', isError: true } }],
    })
  })

  test('ollama adds AbortSignal.timeout, caps pullModel buffer, releases reader lock, and records usage in streamChatEvents', async () => {
    const signals: Array<AbortSignal | undefined> = []
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined)
      return new Response(JSON.stringify({ models: [], response: 'ok', model: 'llama3.2', modelfile: '', parameters: '', template: '', details: {} }), { status: 200 })
    }) as typeof fetch

    await ollama.generate('hi')
    await ollama.listModels()
    await ollama.deleteModel('llama3.2')
    await ollama.showModel('llama3.2')
    expect(await ollama.isRunning()).toBe(true)
    expect(signals).toHaveLength(5)
    for (const sig of signals)
      expect(sig).toBeInstanceOf(AbortSignal)

    // pullModel caps oversized line buffers and releases lock
    const encoder = new TextEncoder()
    const hugeChunk = encoder.encode('x'.repeat(1024 * 1024 + 32))
    let cancelled = false
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(hugeChunk)
      },
      cancel() {
        cancelled = true
      },
    }), { status: 200 })) as typeof fetch

    await expect(ollama.pullModel('llama3.2')).rejects.toThrow(/maximum buffer size/)
    expect(cancelled).toBe(true)

    // streamChatEvents invokes recordUsage()
    const recorded: any[] = []
    onUsage(r => recorded.push(r))
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`${JSON.stringify({ model: 'llama3.2', message: { content: 'hi' }, done: false })}\n`))
        controller.enqueue(encoder.encode(`${JSON.stringify({ model: 'llama3.2', message: { content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 11, eval_count: 7 })}\n`))
        controller.close()
      },
    }), { status: 200 })) as typeof fetch

    const events: AIStreamEvent[] = []
    for await (const ev of ollama.streamChatEvents([{ role: 'user', content: 'hi' }], { usageMetadata: { tenantId: 'local' } }))
      events.push(ev)
    expect(events.some(e => e.type === 'done')).toBe(true)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      provider: 'ollama',
      model: 'llama3.2',
      promptTokens: 11,
      completionTokens: 7,
      totalTokens: 18,
      metadata: { tenantId: 'local' },
    })
  })

  test('durable-retrieval returns [] for punctuation/whitespace-only SQLite lexical queries', async () => {
    let queried = false
    const store = createDurableRetrievalStore({
      dialect: 'sqlite',
      tables: { sources: 'knowledge_sources', indexes: 'knowledge_indexes', chunks: 'knowledge_chunks' },
      query: async () => {
        queried = true
        return [{ id: '1', source_id: '1', source_key: 'k', revision: 1, content: 'secret' }]
      },
    })
    const scope = { workspaceId: '1', projectId: '1', audience: 'public' as const, language: 'en', allowedSourceIds: ['1'] }
    expect(await store.search({ scope, query: '   !!! ??? ---   ' })).toEqual([])
    expect(queried).toBe(false)
  })
})
