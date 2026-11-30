import { describe, expect, test } from 'bun:test'
import { fetchWithBudget, retryAfterMilliseconds } from '../src'

describe('@stacksjs/http budget & Retry-After edge cases', () => {
  test('retryAfterMilliseconds parses delta-seconds and RFC HTTP-dates while rejecting junk and overflow', () => {
    const now = Date.UTC(2026, 4, 1, 12, 0, 0)
    expect(retryAfterMilliseconds('0', now)).toBe(0)
    expect(retryAfterMilliseconds('2.5', now)).toBe(2500)
    expect(retryAfterMilliseconds('Fri, 01 May 2026 12:00:10 GMT', now)).toBe(10_000)
    // Past HTTP-date clamps to 0ms rather than returning negative
    expect(retryAfterMilliseconds('Fri, 01 May 2026 11:00:00 GMT', now)).toBe(0)

    for (const bad of [null, undefined, '', '   ', '-5', 'NaN', 'Infinity', '2026-05-01', '9999999999999999999999', 'not-a-date']) {
      expect(retryAfterMilliseconds(bad, now)).toBeNull()
    }
    expect(retryAfterMilliseconds('5', Number.NaN)).toBeNull()
  })

  test('fetchWithBudget rejects invalid timeoutMs and retry counts before issuing any network call', async () => {
    for (const timeoutMs of [0, -100, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      await expect(fetchWithBudget('https://example.com', { timeoutMs })).rejects.toThrow(RangeError)
    }
    for (const retry of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(fetchWithBudget('https://example.com', { retry })).rejects.toThrow(RangeError)
    }
  })

  test('fetchWithBudget honors Retry-After on 429, never replays ReadableStream bodies, and isolates throwing observers', async () => {
    const originalFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      if (calls === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '0' },
        })
      }
      return new Response('ok', { status: 200, headers: { 'content-length': '2' } })
    }) as typeof fetch

    try {
      const observedAttempts: number[] = []
      const res = await fetchWithBudget('https://api.example.com/items', {
        method: 'POST',
        body: JSON.stringify({ x: 1 }),
        timeoutMs: 5000,
        retry: 2,
        observer: {
          onAttempt(info) {
            observedAttempts.push(info.attempt)
            expect(Object.isFrozen(info)).toBe(true)
            throw new Error('observer failure must be isolated')
          },
          async onResponse() {
            throw new Error('async observer failure must be isolated')
          },
        },
      })
      expect(res.status).toBe(200)
      expect(calls).toBe(2)
      expect(observedAttempts).toEqual([1, 2])

      // ReadableStream request body is one-shot (never replayed on 429)
      calls = 0
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk'))
          controller.close()
        },
      })
      const streamRes = await fetchWithBudget('https://api.example.com/upload', {
        method: 'POST',
        body: stream,
        timeoutMs: 5000,
        retry: 3,
      })
      expect(streamRes.status).toBe(429)
      expect(calls).toBe(1)
    }
    finally {
      globalThis.fetch = originalFetch
    }
  })
})
