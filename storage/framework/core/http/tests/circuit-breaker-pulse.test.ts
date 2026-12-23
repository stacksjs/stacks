import { afterEach, describe, expect, it } from 'bun:test'
import { Pulse } from '@stacksjs/debugbar'
import { CircuitBreaker, CircuitOpenError } from '@stacksjs/utils'
import { Http } from '../src'

afterEach(() => {
  Http.restore()
  CircuitBreaker.clear()
  Pulse.reset()
  Pulse.configure({ slowOutboundMs: 1000, enabled: true })
})

describe('Http.withCircuitBreaker()', () => {
  it('does not count a 404 that retry() gave up on as the service failing', async () => {
    let status = 404
    Http.fake(() => Http.response({}, status))
    const get = () => Http.retry(2, 0).withCircuitBreaker('catalog', { failureThreshold: 2 }).get('https://shop.test/item').then(() => 'answered', () => 'threw')
    for (let i = 0; i < 4; i++) await get()
    expect(CircuitBreaker.get('catalog')?.state()).toBe('closed')

    status = 503
    for (let i = 0; i < 2; i++) await get()
    expect(CircuitBreaker.get('catalog')?.state()).toBe('open')
  })

  it('opens after consecutive 5xx responses, rejects fast with CircuitOpenError, and closes after half-open probe succeeds', async () => {
    let now = 10_000
    let upstreamCalls = 0

    Http.fake(() => {
      upstreamCalls++
      if (upstreamCalls <= 3)
        return Http.response({ error: 'upstream down' }, 503)
      return Http.response({ ok: true }, 200)
    })

    const opts = {
      failureThreshold: 3,
      resetTimeoutMs: 5000,
      now: () => now,
    }

    const r1 = await Http.withCircuitBreaker('payments', opts).get('https://pay.test/charge')
    expect(r1.status()).toBe(503)
    const r2 = await Http.withCircuitBreaker('payments', opts).get('https://pay.test/charge')
    expect(r2.status()).toBe(503)
    const r3 = await Http.withCircuitBreaker('payments', opts).get('https://pay.test/charge')
    expect(r3.status()).toBe(503)

    expect(CircuitBreaker.get('payments')?.state()).toBe('open')
    expect(upstreamCalls).toBe(3)

    // While open, rejects fast without hitting upstream
    await expect(
      Http.withCircuitBreaker('payments', opts).get('https://pay.test/charge'),
    ).rejects.toBeInstanceOf(CircuitOpenError)
    expect(upstreamCalls).toBe(3)

    // Advance clock past resetTimeoutMs -> half-open probe succeeds -> closes circuit
    now += 5001
    expect(CircuitBreaker.get('payments')?.state()).toBe('half-open')
    const r4 = await Http.withCircuitBreaker('payments', opts).get('https://pay.test/charge')
    expect(r4.ok()).toBe(true)
    expect(r4.json('ok')).toBe(true)
    expect(upstreamCalls).toBe(4)
    expect(CircuitBreaker.get('payments')?.state()).toBe('closed')
  })

  it('opens after consecutive network errors and invokes optional fallback when open', async () => {
    let calls = 0
    Http.fake(() => {
      calls++
      throw new Error('ECONNREFUSED')
    })

    await expect(
      Http.withCircuitBreaker({ name: 'inventory', failureThreshold: 2, resetTimeoutMs: 60_000 })
        .get('https://inv.test/items'),
    ).rejects.toThrow('ECONNREFUSED')

    await expect(
      Http.withCircuitBreaker({ name: 'inventory', failureThreshold: 2, resetTimeoutMs: 60_000 })
        .get('https://inv.test/items'),
    ).rejects.toThrow('ECONNREFUSED')

    expect(calls).toBe(2)

    let seenError: unknown
    const fallbackRes = await Http.withCircuitBreaker('inventory', {
      failureThreshold: 2,
      resetTimeoutMs: 60_000,
      fallback: (err, req) => {
        seenError = err
        return Http.response({ degraded: true, url: req.url() }, 200)
      },
    }).get('https://inv.test/items')

    expect(calls).toBe(2) // did not hit upstream
    expect(seenError).toBeInstanceOf(CircuitOpenError)
    expect(fallbackRes.ok()).toBe(true)
    expect(fallbackRes.json('degraded')).toBe(true)
  })

  it('does not count 4xx client errors as circuit failures', async () => {
    Http.fake(() => Http.response({ error: 'not found' }, 404))

    for (let i = 0; i < 5; i++) {
      const res = await Http.withCircuitBreaker('catalog', { failureThreshold: 2 }).get('https://cat.test/missing')
      expect(res.status()).toBe(404)
    }

    expect(CircuitBreaker.get('catalog')?.state()).toBe('closed')
  })

  it('supports isolated unnamed circuit breaker via createCircuitBreaker on a reused PendingRequest', async () => {
    Http.fake(() => Http.response({ error: 'boom' }, 500))
    const client = Http.withCircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 10_000 })

    expect((await client.get('https://anon.test/1')).status()).toBe(500)
    expect((await client.get('https://anon.test/2')).status()).toBe(500)
    await expect(client.get('https://anon.test/3')).rejects.toBeInstanceOf(CircuitOpenError)
  })
})

describe('Http Pulse outbound telemetry', () => {
  it('records completed outbound requests into Pulse.recordOutboundHttp()', async () => {
    Pulse.configure({ slowOutboundMs: 0, enabled: true })
    Http.fake({
      'https://telemetry.test/*': Http.response({ ok: true }, 201),
    })

    const res = await Http.post('https://telemetry.test/events?token=secret123', { event: 'signup' })
    expect(res.status()).toBe(201)

    const snap = Pulse.snapshot()
    expect(snap.totals.outboundHttp).toBeGreaterThanOrEqual(1)
    const entry = snap.slowOutboundHttp.find(e => e.host === 'telemetry.test')
    expect(entry).toBeDefined()
    expect(entry?.method).toBe('POST')
    expect(entry?.status).toBe(201)
    expect(entry?.durationMs).toBeGreaterThanOrEqual(0)
    // Pulse redacts query parameter values automatically
    expect(entry?.url).not.toContain('secret123')
  })
})
