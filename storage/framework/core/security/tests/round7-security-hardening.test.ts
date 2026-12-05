import { Buffer } from 'node:buffer'
import { createHmac, randomBytes } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import {
  createEncryptCookiesMiddleware,
  createInboundWebhookMiddleware,
  createRateLimiter,
  decrypt,
  encrypt,
  encryptCookie,
  extractWebhookDeliveryId,
  signCookie,
  signWebhook,
  verifySignedCookie,
  type RateLimitBucket,
  type RateLimitStore,
  type WebhookRequest,
} from '../src'

function makeRandomKey(): string {
  return `base64:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')}`
}

const FIXED_NOW_SEC = 1_760_000_000
const FIXED_NOW_MS = FIXED_NOW_SEC * 1000

describe('@stacksjs/security Round 7 hardening', () => {
  describe('Canonical base64url MAC & cookie injection protection', () => {
    test('verifySignedCookie rejects all non-canonical trailing padding-bit variants on a 32-byte MAC', async () => {
      const key = makeRandomKey()
      const signed = await signCookie('session', 'user-42', { key })
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
      const lastChar = signed[signed.length - 1]!
      const idx = alphabet.indexOf(lastChar)
      // A 32-byte MAC encodes to 43 base64url chars; low 2 bits of char 43 are padding bits.
      expect(idx & 0x03).toBe(0)
      for (const delta of [1, 2, 3]) {
        const mutated = `${signed.slice(0, -1)}${alphabet[idx | delta]!}`
        expect(await verifySignedCookie('session', mutated, { key })).toBeNull()
      }
      expect(await verifySignedCookie('session', signed, { key })).toBe('user-42')
    })

    test('createEncryptCookiesMiddleware drops decrypted/verified cookies containing semicolons or control chars to block cookie injection', async () => {
      const key = makeRandomKey()
      for (const mode of ['encrypt', 'sign'] as const) {
        const mw = createEncryptCookiesMiddleware({ key, mode })
        const maliciousVal = 'innocent; admin=true'
        const crlfVal = 'innocent\r\nX-Injected: 1'
        const ctrlVal = 'innocent\x00evil'
        const safeVal = 'user-123'

        const protectedMal = mode === 'encrypt'
          ? await encryptCookie('prefs', maliciousVal, { key })
          : await signCookie('prefs', maliciousVal, { key })
        const protectedCrlf = mode === 'encrypt'
          ? await encryptCookie('theme', crlfVal, { key })
          : await signCookie('theme', crlfVal, { key })
        const protectedCtrl = mode === 'encrypt'
          ? await encryptCookie('ctrl', ctrlVal, { key })
          : await signCookie('ctrl', ctrlVal, { key })
        const protectedSafe = mode === 'encrypt'
          ? await encryptCookie('ok', safeVal, { key })
          : await signCookie('ok', safeVal, { key })

        const req = new Request('https://example.com/profile', {
          headers: {
            cookie: `prefs=${protectedMal}; theme=${protectedCrlf}; ctrl=${protectedCtrl}; ok=${protectedSafe}`,
          },
        })

        let seenCookie: string | null = null
        await mw(req, (nextReq) => {
          seenCookie = nextReq.headers.get('cookie')
          return new Response('ok')
        })

        expect(seenCookie!).toBe('ok=user-123')
        expect(seenCookie!).not.toContain('admin=true')
        expect(seenCookie!).not.toContain('prefs=')
        expect(seenCookie!).not.toContain('theme=')
        expect(seenCookie!).not.toContain('ctrl=')
      }
    })
  })

  describe('Webhook replay / idempotency bypass protection', () => {
    test('standard-webhooks binds deliveryId strictly to verified webhook-id, ignoring forged unsigned svix-id', async () => {
      const rawKey = randomBytes(32)
      const secret = `whsec_${rawKey.toString('base64')}`
      const body = JSON.stringify({ event: 'order.paid', amount: 100 })
      const realId = 'wh_real_123'
      const sig = `v1,${createHmac('sha256', rawKey).update(`${realId}.${FIXED_NOW_SEC}.${body}`).digest('base64')}`

      let calls = 0
      const mw = createInboundWebhookMiddleware({
        provider: 'standard-webhooks',
        secret,
        now: () => FIXED_NOW_MS,
      })

      const req1 = new Request('https://app.test/wh', {
        method: 'POST',
        headers: {
          'webhook-id': realId,
          'webhook-timestamp': String(FIXED_NOW_SEC),
          'webhook-signature': sig,
          'svix-id': 'attacker-random-1',
        },
        body,
      }) as WebhookRequest

      const res1 = await mw(req1, () => {
        calls++
        return new Response('ok')
      })
      expect(res1.status).toBe(200)
      expect(calls).toBe(1)

      // Replay with a DIFFERENT unsigned svix-id MUST still be deduplicated
      const req2 = new Request('https://app.test/wh', {
        method: 'POST',
        headers: {
          'webhook-id': realId,
          'webhook-timestamp': String(FIXED_NOW_SEC),
          'webhook-signature': sig,
          'svix-id': 'attacker-random-2',
        },
        body,
      }) as WebhookRequest

      const res2 = await mw(req2, () => {
        calls++
        return new Response('replayed')
      })
      expect(res2.status).toBe(200)
      expect(await res2.json()).toEqual({ duplicate: true, deliveryId: `standard-webhooks:${realId}` })
      expect(calls).toBe(1)
    })

    test('stripe and github ignore forged unsigned delivery headers on replay', async () => {
      // Stripe: ignores unsigned svix-id / x-delivery-id and uses signed payload event id
      const stripeSecret = 'whsec_stripe_r7'
      const stripeBody = JSON.stringify({ id: 'evt_signed_99', type: 'payment_intent.succeeded' })
      const { header: stripeSig } = signWebhook(stripeSecret, stripeBody, { timestamp: FIXED_NOW_SEC })
      const stripeMw = createInboundWebhookMiddleware({
        provider: 'stripe',
        secret: stripeSecret,
        now: () => FIXED_NOW_MS,
      })

      let stripeCalls = 0
      await stripeMw(new Request('https://app.test/stripe', {
        method: 'POST',
        headers: { 'stripe-signature': stripeSig, 'svix-id': 'fake-1', 'x-delivery-id': 'fake-a' },
        body: stripeBody,
      }) as WebhookRequest, () => {
        stripeCalls++
        return new Response('ok')
      })

      const stripeReplay = await stripeMw(new Request('https://app.test/stripe', {
        method: 'POST',
        headers: { 'stripe-signature': stripeSig, 'svix-id': 'fake-2', 'x-delivery-id': 'fake-b' },
        body: stripeBody,
      }) as WebhookRequest, () => {
        stripeCalls++
        return new Response('replayed')
      })

      expect(stripeCalls).toBe(1)
      expect(await stripeReplay.json()).toEqual({ duplicate: true, deliveryId: 'stripe:evt_signed_99' })

      // GitHub: ignores unsigned x-github-delivery and binds to sha256(rawBody)
      const ghSecret = 'gh_secret_r7'
      const ghBody = JSON.stringify({ action: 'opened', number: 7 })
      const ghSig = `sha256=${createHmac('sha256', ghSecret).update(ghBody).digest('hex')}`
      const ghMw = createInboundWebhookMiddleware({
        provider: 'github',
        secret: ghSecret,
      })

      let ghCalls = 0
      await ghMw(new Request('https://app.test/gh', {
        method: 'POST',
        headers: { 'x-hub-signature-256': ghSig, 'x-github-delivery': 'deliv-1' },
        body: ghBody,
      }) as WebhookRequest, () => {
        ghCalls++
        return new Response('ok')
      })

      const ghReplay = await ghMw(new Request('https://app.test/gh', {
        method: 'POST',
        headers: { 'x-hub-signature-256': ghSig, 'x-github-delivery': 'deliv-2' },
        body: ghBody,
      }) as WebhookRequest, () => {
        ghCalls++
        return new Response('replayed')
      })

      expect(ghCalls).toBe(1)
      const ghJson = await ghReplay.json() as { duplicate: boolean, deliveryId: string }
      expect(ghJson.duplicate).toBe(true)
      expect(ghJson.deliveryId).toStartWith('github:sha256:')
    })

    test('slack binds deliveryId to signed timestamp + rawBody (ignoring unsigned x-slack-request-id)', () => {
      const body = 'payload=123'
      const h1 = new Headers({ 'x-slack-request-timestamp': String(FIXED_NOW_SEC), 'x-slack-request-id': 'id-1' })
      const h2 = new Headers({ 'x-slack-request-timestamp': String(FIXED_NOW_SEC), 'x-slack-request-id': 'id-2' })
      const h3 = new Headers({ 'x-slack-request-timestamp': String(FIXED_NOW_SEC + 1), 'x-slack-request-id': 'id-1' })

      const d1 = extractWebhookDeliveryId('slack', h1, body)
      const d2 = extractWebhookDeliveryId('slack', h2, body)
      const d3 = extractWebhookDeliveryId('slack', h3, body)

      expect(d1).toBe(d2)
      expect(d1).not.toBe(d3)
    })
  })

  describe('RateLimiterManager atomicity & NaN/negative validation', () => {
    test('rejects NaN, Infinity, zero, and negative amount or decaySeconds', async () => {
      const limiter = createRateLimiter()

      for (const badAmount of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
        await expect(limiter.increment('k', 60, badAmount)).rejects.toThrow(RangeError)
        await expect(limiter.decrement('k', 60, badAmount)).rejects.toThrow(RangeError)
      }

      for (const badDecay of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
        await expect(limiter.hit('k', badDecay)).rejects.toThrow(RangeError)
        await expect(limiter.increment('k', badDecay, 1)).rejects.toThrow(RangeError)
        await expect(limiter.decrement('k', badDecay, 1)).rejects.toThrow(RangeError)
        await expect(limiter.attempt('k', 5, () => 'ok', badDecay)).rejects.toThrow(RangeError)
      }

      // Bucket was never poisoned with NaN
      expect(await limiter.attempts('k')).toBe(0)
      expect(await limiter.tooManyAttempts('k', 5)).toBe(false)
    })

    test('attempt() uses atomic store.increment first so concurrent bursts never overshoot maxAttempts', async () => {
      const map = new Map<string, RateLimitBucket>()
      const asyncAtomicStore: RateLimitStore = {
        async get(key) {
          await Bun.sleep(2)
          return map.get(key)
        },
        async set(key, bucket) {
          await Bun.sleep(2)
          map.set(key, { ...bucket })
        },
        async delete(key) {
          map.delete(key)
        },
        async increment(key, amount, decaySeconds) {
          // Atomic read-modify-write happens synchronously before yielding, modeling Redis INCR
          const existing = map.get(key)
          const next: RateLimitBucket = existing
            ? { hits: existing.hits + amount, expiresAt: existing.expiresAt }
            : { hits: amount, expiresAt: Date.now() + decaySeconds * 1000 }
          map.set(key, next)
          await Bun.sleep(2)
          return { ...next }
        },
      }

      const limiter = createRateLimiter({ store: asyncAtomicStore })
      let executed = 0
      const results = await Promise.all(
        Array.from({ length: 15 }, () =>
          limiter.attempt('burst-key', 3, () => {
            executed++
            return 'allowed'
          }, 60)),
      )

      expect(executed).toBe(3)
      expect(results.filter(r => r === 'allowed')).toHaveLength(3)
      expect(results.filter(r => r === false)).toHaveLength(12)
    })
  })

  describe('crypt.ts V2 fast-fail (no PBKDF2 amplification)', () => {
    test('wrong-key or tampered V2 ciphertexts fail fast without 200k-iteration PBKDF2 fallback', async () => {
      const k1 = makeRandomKey()
      const k2 = makeRandomKey()
      const ct = await encrypt('sensitive-data', k1)

      const start = performance.now()
      for (let i = 0; i < 10; i++) {
        await expect(decrypt(ct, k2)).rejects.toThrow()
      }
      const elapsedMs = performance.now() - start
      // 10 calls of 200k PBKDF2 would take hundreds of ms; HKDF fast-fail takes < 50ms total
      expect(elapsedMs).toBeLessThan(150)
    })
  })
})
