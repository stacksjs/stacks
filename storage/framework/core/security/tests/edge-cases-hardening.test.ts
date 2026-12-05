import { afterEach, describe, expect, it } from 'bun:test'
import { createHmac, randomBytes } from 'node:crypto'
import {
  apiKeyHint,
  createCacheRateLimitStore,
  createEncryptCookiesMiddleware,
  createInboundWebhookMiddleware,
  createRateLimiter,
  decrypt,
  decryptCookie,
  encrypt,
  encryptCookie,
  fetchPublicUrl,
  generateApiKey,
  hashApiKey,
  hashDetectAlgorithm,
  hashInfo,
  Limit,
  MemoryWebhookIdempotencyStore,
  outboundUrlProblem,
  RateLimiter,
  signCookie,
  signWebhook,
  timingSafeEqualString,
  verifyLinear,
  verifySignedCookie,
  verifySignedWebhook,
  verifySlack,
  verifyStripe,
  verifySvix,
} from '../src'

const KEY_A = `base64:${randomBytes(32).toString('base64')}`
const KEY_B = `base64:${randomBytes(32).toString('base64')}`

afterEach(() => {
  RateLimiter.resetStore()
  RateLimiter.clearLimiters()
})

describe('@stacksjs/security — cryptographic & protocol hardening', () => {
  it('AES-GCM encrypt/decrypt handles empty plaintext, Unicode/NUL, wrong key, and tampered salt/IV/ciphertext/tag', async () => {
    for (const plaintext of ['', 'hello\0world', '🔐 café 日本語 🚀']) {
      const ct = await encrypt(plaintext, KEY_A)
      expect(await decrypt(ct, KEY_A)).toBe(plaintext)
      await expect(decrypt(ct, KEY_B)).rejects.toThrow()
    }

    const ct = await encrypt('sensitive payload', KEY_A)
    const raw = Buffer.from(ct, 'base64')
    // Tamper version byte (0), salt (5), IV (20), ciphertext (32), auth tag (last byte)
    for (const offset of [0, 5, 20, 32, raw.length - 1]) {
      const tampered = Buffer.from(raw)
      tampered[offset]! ^= 0x01
      await expect(decrypt(tampered.toString('base64'), KEY_A)).rejects.toThrow()
    }

    // Truncated envelope and empty string rejected
    await expect(decrypt(raw.subarray(0, 20).toString('base64'), KEY_A)).rejects.toThrow()
    await expect(decrypt('', KEY_A)).rejects.toThrow()
  })

  it('timingSafeEqualString handles empty strings, length mismatches, Unicode normalization, and multi-byte UTF-8', () => {
    expect(timingSafeEqualString('', '')).toBe(true)
    expect(timingSafeEqualString('abc', 'abc')).toBe(true)
    expect(timingSafeEqualString('abc', 'abd')).toBe(false)
    expect(timingSafeEqualString('abc', 'abcd')).toBe(false)
    expect(timingSafeEqualString('', 'a')).toBe(false)
    // Same JS .length (2) but different UTF-8 byte lengths (4 vs 2)
    expect(timingSafeEqualString('🚀', 'ab')).toBe(false)
    expect(timingSafeEqualString('🚀', '🚀')).toBe(true)
    // NFC vs NFD accented characters must not match
    expect(timingSafeEqualString('\u00E9', 'e\u0301')).toBe(false)
  })

  it('blocks decimal, octal, hex, shorthand, IPv4-mapped IPv6, 6to4 metadata, and userinfo SSRF bypasses', async () => {
    const ssrfUrls = [
      'https://2130706433/loopback-decimal', // 127.0.0.1
      'https://0177.0.0.1/loopback-octal',
      'https://0x7f000001/loopback-hex',
      'https://127.1/loopback-short',
      'https://2852039166/latest/meta-data/', // 169.254.169.254 decimal
      'https://0xa9fea9fe/latest/meta-data/', // 169.254.169.254 hex
      'https://[::ffff:7f00:1]/v6-mapped-loopback',
      'https://[::ffff:a9fe:a9fe]/v6-mapped-metadata',
      'https://[2002:a9fe:a9fe::1]/6to4-metadata',
      'https://127.0.0.1./trailing-dot',
      'https://user@example.com/userinfo-only-user',
      'https://:pass@example.com/userinfo-only-pass',
    ]

    for (const url of ssrfUrls) {
      const problem = outboundUrlProblem(url)
      expect(problem).not.toBeNull()
    }

    // fetchPublicUrl rejects NaN / negative bounds so caps cannot be bypassed
    await expect(fetchPublicUrl('https://example.com', {}, { maxBytes: Number.NaN })).rejects.toThrow(RangeError)
    await expect(fetchPublicUrl('https://example.com', {}, { maxBytes: -1 })).rejects.toThrow(RangeError)
    await expect(fetchPublicUrl('https://example.com', {}, { maxRedirects: Number.NaN })).rejects.toThrow(RangeError)
    await expect(fetchPublicUrl('https://example.com', {}, { maxRedirects: -1 })).rejects.toThrow(RangeError)
    await expect(fetchPublicUrl('https://example.com', {}, { timeoutMs: Number.NaN })).rejects.toThrow(RangeError)
    await expect(fetchPublicUrl('https://example.com', {}, { timeoutMs: 0 })).rejects.toThrow(RangeError)
  })

  it('rejects NaN/negative/Infinite toleranceSeconds in all timestamped webhook verifiers (no replay bypass)', () => {
    const nowSec = 1_750_000_000
    const nowMs = nowSec * 1000
    const secret = 'whsec_test_secret'
    const body = JSON.stringify({ id: 'evt_1', webhookTimestamp: nowMs })
    const signed = signWebhook(secret, body, { timestamp: nowSec })
    const linearSig = createHmac('sha256', secret).update(body).digest('hex')
    const slackSig = `v0=${createHmac('sha256', secret).update(`v0:${nowSec}:${body}`).digest('hex')}`
    const svixRaw = randomBytes(32)
    const svixSecret = `whsec_${svixRaw.toString('base64')}`
    const svixSig = `v1,${createHmac('sha256', svixRaw).update(`msg_1.${nowSec}.${body}`).digest('base64')}`

    for (const badTolerance of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(() => verifyStripe(secret, signed.header, body, { now: nowMs, toleranceSeconds: badTolerance })).toThrow(RangeError)
      expect(() => verifySignedWebhook(secret, signed.header, body, { now: nowMs, toleranceSeconds: badTolerance })).toThrow(RangeError)
      expect(() => verifyLinear(body, linearSig, secret, { now: nowMs, toleranceSeconds: badTolerance })).toThrow(RangeError)
      expect(() => verifySlack(body, slackSig, nowSec, secret, { now: nowMs, toleranceSeconds: badTolerance })).toThrow(RangeError)
      expect(() => verifySvix(body, { id: 'msg_1', timestamp: nowSec, signature: svixSig }, svixSecret, { now: nowMs, toleranceSeconds: badTolerance })).toThrow(RangeError)
    }
  })

  it('hardens inbound webhook middleware deduplication, error retry release, secret rotation, and store TTL bounds', async () => {
    const now = 1_750_000_000_000
    const store = new MemoryWebhookIdempotencyStore({ now: () => now })
    // NaN or <= 0 TTL must not stick permanently
    store.set('bad-nan', Number.NaN)
    store.set('bad-zero', 0)
    expect(store.has('bad-nan')).toBe(false)
    expect(store.has('bad-zero')).toBe(false)

    const oldSecret = 'sec_old'
    const newSecret = 'sec_new'
    const body = JSON.stringify({ id: 'evt_dedup_1', type: 'payment.succeeded' })
    const signed = signWebhook(oldSecret, body, { timestamp: Math.floor(now / 1000) })

    const mw = createInboundWebhookMiddleware({
      provider: 'stripe',
      secret: [newSecret, oldSecret],
      idempotencyStore: store,
      now: () => now,
    })

    const makeReq = () => new Request('https://app.test/webhooks/stripe', {
      method: 'POST',
      headers: { 'stripe-signature': signed.header, 'content-type': 'application/json' },
      body,
    })

    // Downstream error releases the idempotency lock so provider retry succeeds
    await expect(mw(makeReq(), async () => { throw new Error('db down') })).rejects.toThrow('db down')

    let handled = 0
    const firstOk = await mw(makeReq(), async () => {
      handled++
      return new Response('ok', { status: 200 })
    })
    expect(firstOk.status).toBe(200)
    expect(handled).toBe(1)

    // Replay returns 200 { duplicate: true } without invoking handler again
    const replay = await mw(makeReq(), async () => {
      handled++
      return new Response('should not run', { status: 200 })
    })
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ duplicate: true, deliveryId: 'stripe:evt_dedup_1' })
    expect(handled).toBe(1)

    // Tampered signature returns 401
    const badReq = new Request('https://app.test/webhooks/stripe', {
      method: 'POST',
      headers: { 'stripe-signature': `t=${Math.floor(now / 1000)},v1=${'0'.repeat(64)}` },
      body,
    })
    const badRes = await mw(badReq, () => new Response('nope'))
    expect(badRes.status).toBe(401)
  })

  it('preserves negative Max-Age cookie deletions, supports empty values, and rejects empty cookie names', async () => {
    await expect(signCookie('', 'v', { key: KEY_A })).rejects.toThrow()
    await expect(encryptCookie('', 'v', { key: KEY_A })).rejects.toThrow()

    const emptySigned = await signCookie('empty_s', '', { key: KEY_A })
    expect(await verifySignedCookie('empty_s', emptySigned, { key: KEY_A })).toBe('')
    const emptyEnc = await encryptCookie('empty_e', '', { key: KEY_A })
    expect(await decryptCookie('empty_e', emptyEnc, { key: KEY_A })).toBe('')

    const mw = createEncryptCookiesMiddleware({ key: KEY_A, mode: 'sign' })
    const res = await mw(
      new Request('https://app.test/', { headers: { Cookie: `empty_s=${emptySigned}; forged=s1.bad.sig` } }),
      (innerReq) => {
        expect(innerReq.headers.get('cookie')).toBe('empty_s=')
        const headers = new Headers()
        headers.append('Set-Cookie', 'session=; Max-Age=-1; Path=/')
        headers.append('Set-Cookie', 'fresh=hello; Path=/; HttpOnly')
        return new Response('ok', { headers })
      },
    )
    const setCookies = res.headers.getSetCookie()
    expect(setCookies.find(c => c.startsWith('session=; Max-Age=-1'))).toBeTruthy()
    expect(setCookies.find(c => c.startsWith('fresh=s1.'))).toBeTruthy()
  })

  it('fails closed on NaN/negative/zero RateLimiter maxAttempts and handles corrupted cache store entries', async () => {
    expect(new Limit('', Number.NaN, 60).isUnlimited).toBe(false)
    expect(new Limit('', Number.NEGATIVE_INFINITY, 60).isUnlimited).toBe(false)
    expect(Limit.none().isUnlimited).toBe(true)

    const limiter = createRateLimiter()
    for (const badMax of [Number.NaN, Number.NEGATIVE_INFINITY, 0, -5]) {
      expect(await limiter.tooManyAttempts('k', badMax)).toBe(true)
      expect(await limiter.remaining('k', badMax)).toBe(0)
      expect(await limiter.attempt('k', badMax, () => 'should-not-run')).toBe(false)
    }

    // Corrupted non-JSON entry in cache store does not crash rate limiter
    const cacheStore = createCacheRateLimitStore({
      get: async () => '{corrupted-json' as never,
      set: async () => {},
      delete: async () => {},
    })
    const safeLimiter = createRateLimiter({ store: cacheStore })
    expect(await safeLimiter.attempts('broken')).toBe(0)
  })

  it('enforces API key entropy floor, hint masking, and hash inspection edge cases', () => {
    expect(() => generateApiKey('pk_', 15)).toThrow(/at least 16/)
    expect(() => generateApiKey('pk_', Number.NaN)).toThrow(/at least 16/)
    expect(() => generateApiKey('pk_', 16.5)).toThrow(/at least 16/)

    const gen = generateApiKey('stk_live_', 32)
    expect(gen.key.startsWith('stk_live_')).toBe(true)
    expect(gen.hash).toBe(hashApiKey(gen.key))
    expect(gen.hint.startsWith('stk_live_')).toBe(true)
    expect(gen.hint).toContain('…')
    expect(apiKeyHint('stk_short', 'stk_')).toBe('stk_…')

    expect(hashDetectAlgorithm('')).toBe('unknown')
    expect(hashDetectAlgorithm('$2y$12$abcdef')).toBe('bcrypt')
    expect(hashInfo('$2b$14$abcdef')).toEqual({ algorithm: 'bcrypt', options: { rounds: 14 } })
    expect(hashInfo('$argon2id$v=19$m=65536,t=3,p=4$salt$hash')).toEqual({
      algorithm: 'argon2id',
      options: { version: 19, memory: 65536, rounds: 3, parallelism: 4 },
    })
  })
})
