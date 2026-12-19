import { describe, expect, test } from 'bun:test'
import { githubRequest, mapWithConcurrency } from '../src/client'

describe('mapWithConcurrency', () => {
  test('preserves input order even when workers finish out of order', async () => {
    const result = await mapWithConcurrency([1, 2, 3, 4, 5], 3, async (n) => {
      // largest values resolve first to flip natural ordering
      await new Promise(r => setTimeout(r, (10 - n) * 5))
      return n * 2
    })
    expect(result).toEqual([2, 4, 6, 8, 10])
  })

  test('caps concurrency at the requested limit', async () => {
    let inFlight = 0
    let peak = 0
    const items = Array.from({ length: 20 }, (_, i) => i)
    await mapWithConcurrency(items, 4, async () => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise(r => setTimeout(r, 5))
      inFlight--
    })
    expect(peak).toBeLessThanOrEqual(4)
  })

  test('handles empty input without spinning workers', async () => {
    const result = await mapWithConcurrency([], 8, async () => 1)
    expect(result).toEqual([])
  })
})

describe('githubRequest security & timeout hardening', () => {
  test('enforces allowed origin even when anonymous: true (blocks SSRF)', async () => {
    let called = false
    const fakeFetch: typeof fetch = async () => {
      called = true
      return new Response('{}', { status: 200 })
    }

    await expect(
      githubRequest('http://169.254.169.254/latest/meta-data/', {}, { anonymous: true, fetch: fakeFetch }),
    ).rejects.toThrow(/unexpected origin/i)
    expect(called).toBe(false)

    await expect(
      githubRequest('https://evil.example/repos', {}, { anonymous: true, fetch: fakeFetch }),
    ).rejects.toThrow(/unexpected origin/i)
    expect(called).toBe(false)
  })

  test('enforces redirect: "error" even if caller passes redirect: "follow"', async () => {
    let seenRedirect: RequestRedirect | undefined
    const fakeFetch: typeof fetch = async (url, init) => {
      void url
      seenRedirect = init?.redirect
      return new Response('{"ok":true}', { status: 200 })
    }

    await githubRequest('/zen', { redirect: 'follow' }, { anonymous: true, fetch: fakeFetch })
    expect(seenRedirect).toBe('error')
  })

  test('aborts stalled requests after configurable timeoutMs', async () => {
    const fakeFetch: typeof fetch = async (url, init) => {
      void url
      return new Promise<Response>((resolve, reject) => {
        void resolve
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'))
        }, { once: true })
      })
    }

    await expect(
      githubRequest('/zen', {}, { anonymous: true, timeoutMs: 25, fetch: fakeFetch }),
    ).rejects.toThrow()
  })

  test('rejects invalid timeoutMs values', async () => {
    const fakeFetch: typeof fetch = async () => new Response('{}', { status: 200 })
    await expect(
      githubRequest('/zen', {}, { anonymous: true, timeoutMs: 0, fetch: fakeFetch }),
    ).rejects.toThrow(/timeoutMs/i)
    await expect(
      githubRequest('/zen', {}, { anonymous: true, timeoutMs: -10, fetch: fakeFetch }),
    ).rejects.toThrow(/timeoutMs/i)
    await expect(
      githubRequest('/zen', {}, { anonymous: true, timeoutMs: Number.NaN, fetch: fakeFetch }),
    ).rejects.toThrow(/timeoutMs/i)
  })
})

test('returns an intact rate-limit response if the required delay exceeds the retry budget', async () => {
  const fakeFetch: typeof fetch = async () => new Response('wait', {
    status: 429,
    headers: { 'retry-after': '120' },
  })
  const response = await githubRequest('/user', {}, { anonymous: true, fetch: fakeFetch, signal: AbortSignal.timeout(100) })
  expect(response.status).toBe(429)
  expect(await response.text()).toBe('wait')
})
