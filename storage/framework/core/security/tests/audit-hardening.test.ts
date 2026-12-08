import { createHmac } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { MemoryRateLimitStore } from '../src/rate-limiter'
import { verifyHmac } from '../src/webhook'
import { createInboundWebhookMiddleware, MemoryWebhookIdempotencyStore } from '../src/webhook-middleware'

describe('security audit hardening', () => {
  test('MemoryRateLimitStore batch-evicts and preserves high-hit lockout buckets over single-hit spray', () => {
    let now = 1_000_000
    const store = new MemoryRateLimitStore({ now: () => now, maxBuckets: 20 })
    store.set('attacker-locked', { hits: 50, expiresAt: now + 60_000 })
    for (let i = 0; i < 25; i++) {
      store.set(`spray-${i}`, { hits: 1, expiresAt: now + 60_000 })
    }
    expect(store.size).toBeLessThanOrEqual(20)
    expect(store.get('attacker-locked')?.hits).toBe(50)
  })

  test('MemoryWebhookIdempotencyStore batch-evicts at capacity without scanning on every insert', () => {
    const now = 1_000_000
    const store = new MemoryWebhookIdempotencyStore({ now: () => now, maxEntries: 20 })
    for (let i = 0; i < 40; i++) {
      store.set(`id-${i}`, 60)
    }
    expect(store.size).toBeLessThanOrEqual(20)
  })

  test('createInboundWebhookMiddleware rejects oversized bodies with 413 before signature check', async () => {
    let nextCalled = false
    const mw = createInboundWebhookMiddleware({
      provider: 'generic',
      secret: 'topsecret',
      maxBodyBytes: 64,
    })
    const req = new Request('http://localhost/webhook', {
      method: 'POST',
      body: 'x'.repeat(256),
    })
    const res = await mw(req, () => {
      nextCalled = true
      return new Response('ok')
    })
    expect(res.status).toBe(413)
    expect(nextCalled).toBe(false)
  })

  test('verifyHmac accepts matching algo prefix and rejects mismatched algo prefix', () => {
    const body = '{"ok":true}'
    const digest = createHmac('sha256', 'secret').update(body).digest('hex')
    expect(verifyHmac('secret', body, `sha256=${digest}`, 'sha256')).toBe(true)
    expect(() => verifyHmac('secret', body, `md5=${digest}`, 'sha256')).toThrow(/does not match expected/i)
    expect(() => verifyHmac('secret', body, `sha1=${digest}`, 'sha256')).toThrow(/does not match expected/i)
  })
})
