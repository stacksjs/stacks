import { createHmac, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'bun:test'
import {
  createCacheRateLimitStore,
  createRateLimiter,
  Limit,
  MemoryRateLimitStore,
  RateLimiter,
} from '../src/rate-limiter'
import {
  InvalidWebhookSignature,
  signWebhook,
  verifyLinear,
  verifyShopify,
  verifySlack,
  verifySvix,
  verifyWebhook,
} from '../src/webhook'
import {
  createInboundWebhookMiddleware,
  MemoryWebhookIdempotencyStore,
  type WebhookIdempotencyStore,
  type WebhookRequest,
} from '../src/webhook-middleware'

function signatureErrorReason(fn: () => unknown): string | undefined {
  try {
    fn()
  }
  catch (err) {
    if (err instanceof InvalidWebhookSignature)
      return err.reason
    throw err
  }
  return undefined
}

const FIXED_NOW_SEC = 1_760_000_000
const FIXED_NOW_MS = FIXED_NOW_SEC * 1000

afterEach(() => {
  RateLimiter.resetStore()
  RateLimiter.clearLimiters()
})

// ============================================================================
// 1. EXPANDED INBOUND WEBHOOK VERIFIERS
// ============================================================================

describe('Expanded inbound webhook verifiers', () => {
  describe('verifyShopify', () => {
    const secret = 'shpss_shopify_secret_123'
    const payload = JSON.stringify({ id: 101, topic: 'orders/create' })

    it('verifies valid base64 HMAC-SHA256 for string and Buffer payloads', () => {
      const sig = createHmac('sha256', secret).update(payload).digest('base64')
      expect(verifyShopify(payload, sig, secret)).toBe(true)
      expect(verifyShopify(Buffer.from(payload), sig, secret)).toBe(true)
      expect(verifyWebhook('shopify', secret, sig, payload)).toBe(true)
    })

    it('rejects tampered payload, bad base64, and missing inputs', () => {
      const sig = createHmac('sha256', secret).update(payload).digest('base64')
      expect(signatureErrorReason(() => verifyShopify(`${payload} `, sig, secret))).toBe('mismatch')
      expect(signatureErrorReason(() => verifyShopify(payload, '!!!not-base64!!!', secret))).toBe('malformed')
      expect(signatureErrorReason(() => verifyShopify(payload, '', secret))).toBe('missing')
      expect(signatureErrorReason(() => verifyShopify(payload, sig, ''))).toBe('missing')
    })
  })

  describe('verifyLinear', () => {
    const secret = 'lin_wh_secret_abc'

    it('verifies hex HMAC-SHA256 and respects payload webhookTimestamp replay guard', () => {
      const payload = JSON.stringify({ action: 'create', webhookTimestamp: FIXED_NOW_MS })
      const sig = createHmac('sha256', secret).update(payload).digest('hex')

      expect(verifyLinear(payload, sig, secret, { now: FIXED_NOW_MS })).toBe(true)
      expect(verifyWebhook('linear', secret, sig, payload, { now: FIXED_NOW_MS })).toBe(true)

      // Expired payload timestamp (> toleranceSeconds) rejected
      expect(signatureErrorReason(() => verifyLinear(payload, sig, secret, {
        now: FIXED_NOW_MS + 301_000,
        toleranceSeconds: 300,
      }))).toBe('expired')

      // Custom explicit timestamp override works too
      const plainPayload = JSON.stringify({ action: 'update' })
      const plainSig = createHmac('sha256', secret).update(plainPayload).digest('hex')
      expect(verifyLinear(plainPayload, plainSig, secret, {
        timestamp: FIXED_NOW_SEC,
        now: FIXED_NOW_MS,
      })).toBe(true)
      expect(signatureErrorReason(() => verifyLinear(plainPayload, plainSig, secret, {
        timestamp: FIXED_NOW_SEC - 400,
        now: FIXED_NOW_MS,
        toleranceSeconds: 300,
      }))).toBe('expired')
    })

    it('rejects mismatched or missing signatures', () => {
      const payload = JSON.stringify({ action: 'create' })
      const sig = createHmac('sha256', secret).update(payload).digest('hex')
      expect(signatureErrorReason(() => verifyLinear(`${payload}!`, sig, secret))).toBe('mismatch')
      expect(signatureErrorReason(() => verifyLinear(payload, '', secret))).toBe('missing')
      expect(signatureErrorReason(() => verifyLinear(payload, sig, ''))).toBe('missing')
    })
  })

  describe('verifySlack', () => {
    const secret = 'slack_signing_secret_xyz'
    const payload = 'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J'

    it('verifies v0=<hex> HMAC-SHA256 over v0:${ts}:${payload} with replay guard', () => {
      const sig = `v0=${createHmac('sha256', secret).update(`v0:${FIXED_NOW_SEC}:${payload}`).digest('hex')}`

      expect(verifySlack(payload, sig, String(FIXED_NOW_SEC), secret, { now: FIXED_NOW_MS })).toBe(true)
      expect(verifyWebhook('slack', secret, sig, payload, { timestamp: FIXED_NOW_SEC, now: FIXED_NOW_MS })).toBe(true)

      // Expired timestamp rejected
      expect(signatureErrorReason(() => verifySlack(payload, sig, String(FIXED_NOW_SEC), secret, {
        now: FIXED_NOW_MS + 301_000,
      }))).toBe('expired')

      // Future timestamp beyond tolerance rejected
      expect(signatureErrorReason(() => verifySlack(payload, sig, String(FIXED_NOW_SEC + 305), secret, {
        now: FIXED_NOW_MS,
      }))).toBe('expired')
    })

    it('rejects wrong version prefix, tampered payload, and missing headers', () => {
      const sig = `v0=${createHmac('sha256', secret).update(`v0:${FIXED_NOW_SEC}:${payload}`).digest('hex')}`
      expect(signatureErrorReason(() => verifySlack(`${payload}&extra=1`, sig, FIXED_NOW_SEC, secret, { now: FIXED_NOW_MS }))).toBe('mismatch')
      expect(signatureErrorReason(() => verifySlack(payload, sig.replace('v0=', 'v1='), FIXED_NOW_SEC, secret, { now: FIXED_NOW_MS }))).toBe('malformed')
      expect(signatureErrorReason(() => verifySlack(payload, sig, 'not-a-number', secret, { now: FIXED_NOW_MS }))).toBe('malformed')
      expect(signatureErrorReason(() => verifySlack(payload, sig, '', secret, { now: FIXED_NOW_MS }))).toBe('missing')
    })
  })

  describe('verifySvix / Standard Webhooks', () => {
    const rawKey = randomBytes(32)
    const secret = `whsec_${rawKey.toString('base64')}`
    const id = 'msg_2KWP8x9AbCdEf'
    const payload = JSON.stringify({ type: 'invoice.paid', amount: 4900 })

    function signSvix(keyBytes: Buffer, msgId: string, ts: number, body: string): string {
      return `v1,${createHmac('sha256', keyBytes).update(`${msgId}.${ts}.${body}`).digest('base64')}`
    }

    it('strips whsec_, base64-decodes key, verifies v1,<base64> and space-delimited rotation list', () => {
      const primary = signSvix(rawKey, id, FIXED_NOW_SEC, payload)
      const oldKey = randomBytes(32)
      const rotatedHeader = `${signSvix(oldKey, id, FIXED_NOW_SEC, payload)} ${primary}`

      expect(verifySvix(payload, { id, timestamp: FIXED_NOW_SEC, signature: primary }, secret, { now: FIXED_NOW_MS })).toBe(true)
      expect(verifySvix(payload, { id, timestamp: FIXED_NOW_SEC, signature: rotatedHeader }, secret, { now: FIXED_NOW_MS })).toBe(true)
      expect(verifyWebhook('svix', secret, rotatedHeader, payload, { id, timestamp: FIXED_NOW_SEC, now: FIXED_NOW_MS })).toBe(true)
      expect(verifyWebhook('standard-webhooks', secret, primary, payload, { id, timestamp: FIXED_NOW_SEC, now: FIXED_NOW_MS })).toBe(true)
    })

    it('rejects expired timestamps, tampered id/body, and malformed headers', () => {
      const sig = signSvix(rawKey, id, FIXED_NOW_SEC, payload)

      expect(signatureErrorReason(() => verifySvix(payload, { id, timestamp: FIXED_NOW_SEC, signature: sig }, secret, {
        now: FIXED_NOW_MS + 305_000,
      }))).toBe('expired')

      // Binding check: changing id invalidates signature
      expect(signatureErrorReason(() => verifySvix(payload, { id: 'msg_other', timestamp: FIXED_NOW_SEC, signature: sig }, secret, {
        now: FIXED_NOW_MS,
      }))).toBe('mismatch')

      // Missing v1 entry
      expect(signatureErrorReason(() => verifySvix(payload, { id, timestamp: FIXED_NOW_SEC, signature: 'v2,abcdef' }, secret, {
        now: FIXED_NOW_MS,
      }))).toBe('malformed')

      expect(signatureErrorReason(() => verifySvix(payload, { id: '', timestamp: FIXED_NOW_SEC, signature: sig }, secret, {
        now: FIXED_NOW_MS,
      }))).toBe('missing')
    })
  })
})

// ============================================================================
// 2. GENERIC INBOUND WEBHOOK MIDDLEWARE
// ============================================================================

describe('createInboundWebhookMiddleware', () => {
  it('verifies signature, preserves body for downstream handlers, and deduplicates replays', async () => {
    const rawKey = randomBytes(32)
    const secret = `whsec_${rawKey.toString('base64')}`
    const payload = JSON.stringify({ event: 'user.created', id: 42 })
    const msgId = 'msg_unique_1'
    const sig = `v1,${createHmac('sha256', rawKey).update(`${msgId}.${FIXED_NOW_SEC}.${payload}`).digest('base64')}`

    let verifiedCalls = 0
    let downstreamCalls = 0
    let downstreamParsed: unknown
    let seenRawBody: string | undefined

    const middleware = createInboundWebhookMiddleware({
      provider: 'svix',
      secret,
      now: () => FIXED_NOW_MS,
      onVerified: ({ rawBody }) => {
        verifiedCalls++
        seenRawBody = rawBody
      },
    })

    const makeReq = () => new Request('https://app.test/webhooks/svix', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'svix-id': msgId,
        'svix-timestamp': String(FIXED_NOW_SEC),
        'svix-signature': sig,
      },
      body: payload,
    }) as WebhookRequest

    // First delivery succeeds and downstream can still call req.json()
    const req1 = makeReq()
    const res1 = await middleware(req1, async () => {
      downstreamCalls++
      downstreamParsed = await req1.json()
      return new Response(JSON.stringify({ handled: true }), { status: 200 })
    })
    expect(res1.status).toBe(200)
    expect(await res1.json()).toEqual({ handled: true })
    expect(downstreamParsed).toEqual({ event: 'user.created', id: 42 })
    expect(req1._rawBody).toBe(payload)
    expect(seenRawBody).toBe(payload)
    expect(verifiedCalls).toBe(1)
    expect(downstreamCalls).toBe(1)

    // Repeat delivery returns 200 { duplicate: true } without running next() or onVerified()
    const req2 = makeReq()
    const res2 = await middleware(req2, () => {
      downstreamCalls++
      return new Response('should not run', { status: 200 })
    })
    expect(res2.status).toBe(200)
    expect(await res2.json()).toEqual({ duplicate: true, deliveryId: `svix:${msgId}` })
    expect(verifiedCalls).toBe(1)
    expect(downstreamCalls).toBe(1)
  })

  it('returns 401 on invalid or expired webhook signatures', async () => {
    const secret = 'whsec_stripe_test'
    const body = JSON.stringify({ id: 'evt_123', type: 'charge.succeeded' })
    const { header } = signWebhook(secret, body, { timestamp: FIXED_NOW_SEC - 1000 })

    const middleware = createInboundWebhookMiddleware({
      provider: 'stripe',
      secret,
      toleranceSeconds: 300,
      now: () => FIXED_NOW_MS,
    })

    const expiredReq = new Request('https://app.test/webhooks/stripe', {
      method: 'POST',
      headers: { 'stripe-signature': header },
      body,
    }) as WebhookRequest

    const res = await middleware(expiredReq, () => new Response('ok'))
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Invalid webhook signature', reason: 'expired' })

    const badReq = new Request('https://app.test/webhooks/stripe', {
      method: 'POST',
      headers: { 'stripe-signature': 't=1760000000,v1=0000' },
      body,
    }) as WebhookRequest
    const badRes = await middleware(badReq, () => new Response('ok'))
    expect(badRes.status).toBe(401)
    expect((await badRes.json() as { reason: string }).reason).toBe('mismatch')
  })

  it('supports custom async idempotency store, secret rotation, and releases delivery ID if downstream throws', async () => {
    const seen = new Set<string>()
    const customStore: WebhookIdempotencyStore = {
      async has(id) { return seen.has(id) },
      async set(id) { seen.add(id) },
      async delete(id) { seen.delete(id) },
    }

    const body = JSON.stringify({ order: 9 })
    const newSecret = 'shopify_new_secret'
    const sig = createHmac('sha256', newSecret).update(body).digest('base64')

    const middleware = createInboundWebhookMiddleware({
      provider: 'shopify',
      secret: ['shopify_old_secret', newSecret],
      idempotencyStore: customStore,
    })

    const makeReq = () => new Request('https://app.test/webhooks/shopify', {
      method: 'POST',
      headers: {
        'x-shopify-hmac-sha256': sig,
        'x-shopify-webhook-id': 'shop_evt_1',
      },
      body,
    }) as WebhookRequest

    // First attempt throws — delivery ID is released so retry can run
    await expect(
      middleware(makeReq(), () => { throw new Error('db hiccup') }),
    ).rejects.toThrow('db hiccup')
    expect(seen.size).toBe(0)

    // Retry succeeds and records authenticated content-hash delivery ID (never unsigned header)
    const okRes = await middleware(makeReq(), () => new Response('processed', { status: 201 }))
    expect(okRes.status).toBe(201)
    expect(seen.size).toBe(1)
    const [recordedId] = [...seen]
    expect(recordedId).toStartWith('shopify:sha256:')

    // Subsequent duplicate returns 200 { duplicate: true } even if unsigned header changes
    const replayWithForgedHeader = new Request('https://app.test/webhooks/shopify', {
      method: 'POST',
      headers: {
        'x-shopify-hmac-sha256': sig,
        'x-shopify-webhook-id': 'shop_evt_forged_999',
      },
      body,
    }) as WebhookRequest
    const dupRes = await middleware(replayWithForgedHeader, () => new Response('nope'))
    expect(dupRes.status).toBe(200)
    expect(await dupRes.json()).toEqual({ duplicate: true, deliveryId: recordedId })
  })

  it('falls back to SHA-256 body hash when no provider delivery header is present', async () => {
    const store = new MemoryWebhookIdempotencyStore()
    const secret = 'generic_secret'
    const body = '{"hello":"world"}'
    const sig = createHmac('sha256', secret).update(body).digest('hex')

    const middleware = createInboundWebhookMiddleware({
      provider: 'generic',
      secret,
      idempotencyStore: store,
    })

    const makeReq = () => new Request('https://app.test/webhooks/custom', {
      method: 'POST',
      headers: { 'x-signature': sig },
      body,
    }) as WebhookRequest

    const first = await middleware(makeReq(), () => new Response('first', { status: 200 }))
    expect(await first.text()).toBe('first')

    const second = await middleware(makeReq(), () => new Response('second', { status: 200 }))
    expect(second.status).toBe(200)
    const parsed = await second.json() as { duplicate: boolean, deliveryId: string }
    expect(parsed.duplicate).toBe(true)
    expect(parsed.deliveryId).toStartWith('generic:sha256:')
  })
})

// ============================================================================
// 3. STANDALONE IMPERATIVE RateLimiter FACADE
// ============================================================================

describe('Standalone imperative RateLimiter facade', () => {
  it('supports attempt, hit, increment, decrement, remaining, retriesLeft, availableIn, resetAttempts, clear', async () => {
    let now = 1_760_000_000_000
    const limiter = createRateLimiter({ now: () => now })

    expect(await limiter.attempts('send-msg:1')).toBe(0)
    expect(await limiter.remaining('send-msg:1', 3)).toBe(3)
    expect(await limiter.retriesLeft('send-msg:1', 3)).toBe(3)
    expect(await limiter.tooManyAttempts('send-msg:1', 3)).toBe(false)
    expect(await limiter.availableIn('send-msg:1')).toBe(0)

    const r1 = await limiter.attempt('send-msg:1', 3, () => 'first-sent', 60)
    expect(r1).toBe('first-sent')
    expect(await limiter.attempts('send-msg:1')).toBe(1)
    expect(await limiter.remaining('send-msg:1', 3)).toBe(2)
    expect(await limiter.availableIn('send-msg:1')).toBe(60)

    // Void callback returns true when allowed
    let ran = false
    const r2 = await limiter.attempt('send-msg:1', 3, () => { ran = true }, 60)
    expect(ran).toBe(true)
    expect(r2).toBe(true)

    // Third hit fills quota
    expect(await limiter.hit('send-msg:1', 60)).toBe(3)
    expect(await limiter.tooManyAttempts('send-msg:1', 3)).toBe(true)
    expect(await limiter.remaining('send-msg:1', 3)).toBe(0)

    // Fourth attempt is throttled and does not run callback
    let throttledRan = false
    const r4 = await limiter.attempt('send-msg:1', 3, () => { throttledRan = true; return 'no' }, 60)
    expect(r4).toBe(false)
    expect(throttledRan).toBe(false)

    // Decrement frees capacity
    expect(await limiter.decrement('send-msg:1', 60, 2)).toBe(1)
    expect(await limiter.tooManyAttempts('send-msg:1', 3)).toBe(false)

    // Increment by custom amount
    expect(await limiter.increment('send-msg:1', 60, 2)).toBe(3)
    expect(await limiter.tooManyAttempts('send-msg:1', 3)).toBe(true)

    // resetAttempts resets count while keeping active timer window
    await limiter.resetAttempts('send-msg:1')
    expect(await limiter.attempts('send-msg:1')).toBe(0)
    expect(await limiter.availableIn('send-msg:1')).toBe(60)

    // clear wipes both counter and timer
    await limiter.clear('send-msg:1')
    expect(await limiter.attempts('send-msg:1')).toBe(0)
    expect(await limiter.availableIn('send-msg:1')).toBe(0)

    // Window expires cleanly after decaySeconds
    await limiter.hit('decay-key', 30)
    now += 10_000
    expect(await limiter.availableIn('decay-key')).toBe(20)
    now += 25_000
    expect(await limiter.attempts('decay-key')).toBe(0)
    expect(await limiter.availableIn('decay-key')).toBe(0)
  })

  it('supports named limiters and fluent Limit builders', async () => {
    const customResponder = () => new Response('Slow down', { status: 429 })

    RateLimiter.for('api', (req: { userId?: number, ip: string }) => {
      if (req.userId)
        return Limit.perMinute(100).by(req.userId).response(customResponder)
      return Limit.perMinute(20).by(req.ip)
    })

    const fn = RateLimiter.limiter<{ userId?: number, ip: string }>('api')
    expect(fn).toBeDefined()

    const authedLimit = await fn!({ userId: 42, ip: '1.2.3.4' }) as Limit
    expect(authedLimit.maxAttempts).toBe(100)
    expect(authedLimit.decaySeconds).toBe(60)
    expect(authedLimit.key).toBe('42')
    expect(authedLimit.responseCallback).toBe(customResponder)

    const guestLimit = await fn!({ ip: '1.2.3.4' }) as Limit
    expect(guestLimit.maxAttempts).toBe(20)
    expect(guestLimit.key).toBe('1.2.3.4')

    expect(Limit.perSecond(5).decaySeconds).toBe(1)
    expect(Limit.perHour(500).decaySeconds).toBe(3600)
    expect(Limit.perDay(10_000).decaySeconds).toBe(86_400)
    expect(Limit.none().isUnlimited).toBe(true)
    expect(await RateLimiter.tooManyAttempts('unlimited', Limit.none().maxAttempts)).toBe(false)
  })

  it('works with pluggable async cache store via createCacheRateLimitStore()', async () => {
    const backing = new Map<string, { value: unknown, ttl: number }>()
    const asyncCache = {
      async get<T>(key: string) {
        return backing.get(key)?.value as T | undefined
      },
      async set(key: string, value: unknown, ttl = 60) {
        backing.set(key, { value, ttl })
      },
      async forget(key: string) {
        backing.delete(key)
      },
    }

    RateLimiter.useStore(createCacheRateLimitStore(asyncCache, { prefix: 'rl:' }))

    const res1 = await RateLimiter.attempt('checkout:7', 2, async () => 'ok-1', 120)
    expect(res1).toBe('ok-1')
    expect(backing.has('rl:checkout:7')).toBe(true)

    const res2 = await RateLimiter.attempt('checkout:7', 2, async () => 'ok-2', 120)
    expect(res2).toBe('ok-2')

    const res3 = await RateLimiter.attempt('checkout:7', 2, async () => 'blocked', 120)
    expect(res3).toBe(false)
    expect(await RateLimiter.remaining('checkout:7', 2)).toBe(0)

    await RateLimiter.clear('checkout:7')
    expect(backing.has('rl:checkout:7')).toBe(false)
    expect(await RateLimiter.attempts('checkout:7')).toBe(0)

    // Memory store still available independently
    const mem = new MemoryRateLimitStore()
    expect(mem.size).toBe(0)
  })
})
