import { afterEach, describe, expect, it } from 'bun:test'
import { createSeededRandom, Faults } from '../src'

afterEach(() => {
  Faults.restore()
})

describe('Faults chaos & fault injection', () => {
  it('injects synthetic HTTP error responses via wrapFetch with match and times budget', async () => {
    const baseFetch = (async (input: RequestInfo | URL) => {
      return new Response(JSON.stringify({ ok: true, url: String(input) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const wrapped = Faults.wrapFetch(baseFetch)
    const handle = Faults.inject({
      id: 'flaky-payments',
      target: 'fetch',
      match: '/api/payments',
      status: 503,
      times: 2,
    })

    // Non-matching route passes straight through
    const okHealth = await wrapped('https://example.com/api/health')
    expect(okHealth.status).toBe(200)
    expect(handle.hits()).toBe(0)

    // First two matching requests fail with synthetic 503
    const first = await wrapped('https://example.com/api/payments/charge')
    expect(first.status).toBe(503)
    const second = await wrapped('https://example.com/api/payments/charge')
    expect(second.status).toBe(503)
    expect(handle.hits()).toBe(2)
    expect(handle.failures()).toBe(2)

    // Third request succeeds because `times: 2` is exhausted
    const third = await wrapped('https://example.com/api/payments/charge')
    expect(third.status).toBe(200)
  })

  it('installs safely on globalThis.fetch and restores cleanly', async () => {
    const originalFetch = globalThis.fetch
    const restore = Faults.installOnGlobalFetch({ autoRestore: false })

    Faults.inject({
      target: 'fetch',
      match: /^https:\/\/chaos\.local\/fail/,
      error: 'ECONNRESET simulated',
    })

    await expect(globalThis.fetch('https://chaos.local/fail')).rejects.toThrow('ECONNRESET simulated')

    restore()
    expect(globalThis.fetch).toBe(originalFetch)
    expect(Faults.list()).toHaveLength(0)
  })

  it('injects latency and failures into custom boundaries via maybeFail', async () => {
    const handle = Faults.inject({
      target: 'db',
      match: ctx => ctx.metadata?.table === 'orders',
      latencyMs: 25,
      error: new Error('SQLITE_BUSY: database is locked'),
      times: 1,
    })

    // Non-matching table does not fail
    await Faults.maybeFail('db', { table: 'users' })
    expect(handle.hits()).toBe(0)

    // Matching table delays and throws
    const started = Date.now()
    await expect(Faults.maybeFail('db', { table: 'orders' })).rejects.toThrow('SQLITE_BUSY')
    expect(Date.now() - started).toBeGreaterThanOrEqual(20)
    expect(handle.failures()).toBe(1)

    // Subsequent call passes once `times` budget is spent
    await Faults.maybeFail('db', { table: 'orders' })
  })

  it('produces 100% deterministic sequences when a PRNG seed is configured', async () => {
    const prngA = createSeededRandom(1337)
    const prngB = createSeededRandom(1337)
    expect(Array.from({ length: 10 }, () => prngA())).toEqual(Array.from({ length: 10 }, () => prngB()))

    const runTrial = async (): Promise<boolean[]> => {
      Faults.clear()
      Faults.inject({
        target: 'cache',
        errorRate: 0.5,
        error: 'cache timeout',
        seed: 20260412,
      })

      const outcomes: boolean[] = []
      for (let i = 0; i < 12; i++) {
        try {
          await Faults.maybeFail('cache', { key: `k:${i}` })
          outcomes.push(true)
        }
        catch {
          outcomes.push(false)
        }
      }
      return outcomes
    }

    const firstRun = await runTrial()
    const secondRun = await runTrial()
    expect(firstRun).toEqual(secondRun)
    expect(firstRun).toContain(true)
    expect(firstRun).toContain(false)
  })
})
