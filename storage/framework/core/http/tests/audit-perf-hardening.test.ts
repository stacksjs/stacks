import { afterEach, describe, expect, it } from 'bun:test'
import { Http, retryAfterMilliseconds } from '../src'

afterEach(() => {
  Http.clearFake()
})

describe('http client retry-after cap, redirect cleanup, and non-blocking telemetry', () => {
  it('caps Retry-After milliseconds when maxMs is provided', () => {
    expect(retryAfterMilliseconds('86400', 1_000, 60_000)).toBe(60_000)
    expect(retryAfterMilliseconds('10', 1_000, 60_000)).toBe(10_000)
    expect(retryAfterMilliseconds('86400', 1_000)).toBe(86_400_000)
  })

  it('caps PendingRequest Retry-After sleep using maxRetryAfter()', async () => {
    let attempts = 0
    Http.fake({
      'https://retry.example.test/*': () => {
        attempts++
        if (attempts === 1) {
          return Http.response('slow down', 429, { 'retry-after': '86400' })
        }
        return Http.response({ ok: true }, 200, { 'content-type': 'application/json' })
      },
    })

    const start = performance.now()
    const res = await Http.maxRetryAfter(20).retry(2, 5).get('https://retry.example.test/items')
    const elapsed = performance.now() - start

    expect(res.status()).toBe(200)
    expect(attempts).toBe(2)
    expect(elapsed).toBeLessThan(1_000)
  })
})
