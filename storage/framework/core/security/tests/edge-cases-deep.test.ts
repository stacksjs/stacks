import { afterEach, describe, expect, it } from 'bun:test'
import { createHmac, randomBytes } from 'node:crypto'
import {
  assertPublicOutboundUrl,
  createCacheRateLimitStore,
  createEncryptCookiesMiddleware,
  createRateLimiter,
  decrypt,
  decryptCookie,
  encrypt,
  encryptCookie,
  fetchPublicUrl,
  InvalidWebhookSignature,
  isPrivateAddress,
  isSealed,
  Limit,
  matchBoundedRegex,
  needsReencryption,
  openSealed,
  OutboundUrlError,
  outboundUrlProblem,
  RateLimiter,
  RegexTimeoutError,
  seal,
  SEALED_PREFIX,
  signCookie,
  signWebhook,
  verifyGithub,
  verifyHmac,
  verifyLinear,
  verifyShopify,
  verifySignedCookie,
  verifySignedWebhook,
  verifySlack,
  verifyStripe,
  verifySvix,
  verifyWebhook,
} from '../src'

const TEST_KEY_1 = `base64:${randomBytes(32).toString('base64')}`
const TEST_KEY_2 = `base64:${randomBytes(32).toString('base64')}`

afterEach(() => {
  RateLimiter.resetStore()
  RateLimiter.clearLimiters()
})

describe('Outbound SSRF IP, IPv6-tunneling, DNS, and fetchPublicUrl edge cases', () => {
  it('classifies private, reserved, loopback, link-local, CGNAT, and IPv6-embedded IPv4 addresses accurately', () => {
    const privateAddrs = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '::ffff:0:127.0.0.1', // SIIT
      '64:ff9b::10.0.0.1', // well-known NAT64
      '64:ff9b:1::1', // local NAT64
      '2002:7f00:0001::1', // 6to4 loopback
      '2002:0a00:0001::1', // 6to4 10/8
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1%en0',
      'fec0::1',
      'ff02::1',
      '2001:db8::1',
      '2001::1', // Teredo
      '0100::1', // discard-only
      'not-an-ip.example.com', // non-IP fails closed
      '',
    ]

    for (const addr of privateAddrs) {
      expect(isPrivateAddress(addr)).toBe(true)
    }

    const publicAddrs = [
      '1.1.1.1',
      '93.184.216.34',
      '100.63.255.255',
      '172.15.255.255',
      '172.32.0.1',
      '2606:2800:220:1:248:1893:25c8:1946',
      '::ffff:93.184.216.34',
      '64:ff9b::93.184.216.34',
      '2002:5db8:d822::1', // 6to4 wrapping 93.184.216.34
    ]

    for (const addr of publicAddrs) {
      expect(isPrivateAddress(addr)).toBe(false)
    }
  })

  it('rejects bad schemes, credentials, local suffixes, single-label hosts, and DNS failures/rebinding', async () => {
    expect(outboundUrlProblem('not a url')?.reason).toBe('invalid')
    expect(outboundUrlProblem('ftp://example.com/file')?.reason).toBe('scheme')
    expect(outboundUrlProblem('http://example.com')?.reason).toBe('scheme')
    expect(outboundUrlProblem('http://example.com', { allowHttp: true })).toBeNull()
    expect(outboundUrlProblem('https://user:pass@example.com')?.reason).toBe('credentials')
    expect(outboundUrlProblem('https://redis:6379')?.reason).toBe('private')
    expect(outboundUrlProblem('https://localhost.')?.reason).toBe('private')
    expect(outboundUrlProblem('https://app.home.arpa')?.reason).toBe('private')
    expect(outboundUrlProblem('https://svc.internal')?.reason).toBe('private')

    // Empty DNS result -> unresolvable
    await expect(assertPublicOutboundUrl('https://empty.example.com', {
      resolve: async () => [],
    })).rejects.toMatchObject({ name: 'OutboundUrlError', reason: 'unresolvable' })

    // Resolver throws -> unresolvable
    await expect(assertPublicOutboundUrl('https://err.example.com', {
      resolve: async () => { throw new Error('ENOTFOUND') },
    })).rejects.toMatchObject({ name: 'OutboundUrlError', reason: 'unresolvable' })

    // Multi-record DNS with even ONE private IP -> private
    await expect(assertPublicOutboundUrl('https://mixed.example.com', {
      resolve: async () => ['93.184.216.34', '169.254.169.254'],
    })).rejects.toMatchObject({ name: 'OutboundUrlError', reason: 'private' })

    // Clean public resolution succeeds
    const okUrl = await assertPublicOutboundUrl('https://good.example.com/hook', {
      resolve: async () => ['93.184.216.34'],
    })
    expect(okUrl.hostname).toBe('good.example.com')
  })

  it('fetchPublicUrl enforces maxBytes (declared & streamed), maxRedirects, unreplayable streams, and cross-origin header stripping', async () => {
    const receivedAuth: Array<string | null> = []
    const secondary = Bun.serve({
      port: 0,
      fetch(req) {
        receivedAuth.push(req.headers.get('authorization'))
        return new Response('landed')
      },
    })

    const primary = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/declared-big') {
          return new Response('x'.repeat(200), { headers: { 'Content-Length': '200' } })
        }
        if (path === '/stream-big') {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(60))
              controller.enqueue(new Uint8Array(60))
              controller.close()
            },
          })
          return new Response(stream)
        }
        if (path === '/redir-loop') {
          return new Response(null, { status: 302, headers: { Location: '/redir-loop' } })
        }
        if (path === '/redir-307') {
          return new Response(null, {
            status: 307,
            headers: { Location: `http://127.0.0.1:${secondary.port}/target` },
          })
        }
        if (path === '/cross-origin') {
          return new Response(null, {
            status: 302,
            headers: { Location: `http://127.0.0.1:${secondary.port}/target` },
          })
        }
        return new Response('ok')
      },
    })

    const base = `http://127.0.0.1:${primary.port}`
    try {
      await expect(fetchPublicUrl(`${base}/declared-big`, {}, { allowHttp: true, allowPrivate: true, maxBytes: 100 }))
        .rejects.toMatchObject({ name: 'OutboundUrlError', reason: 'too-large' })

      await expect(fetchPublicUrl(`${base}/stream-big`, {}, { allowHttp: true, allowPrivate: true, maxBytes: 100 }))
        .rejects.toMatchObject({ name: 'OutboundUrlError', reason: 'too-large' })

      await expect(fetchPublicUrl(`${base}/redir-loop`, {}, { allowHttp: true, allowPrivate: true, maxRedirects: 1 }))
        .rejects.toMatchObject({ name: 'OutboundUrlError', reason: 'redirects' })

      // Streaming request body cannot be replayed on 307 redirect
      const bodyStream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('streamed'))
          c.close()
        },
      })
      await expect(fetchPublicUrl(`${base}/redir-307`, { method: 'POST', body: bodyStream }, {
        allowHttp: true,
        allowPrivate: true,
      })).rejects.toBeInstanceOf(OutboundUrlError)

      // Cross-origin redirect strips Authorization header
      const res = await fetchPublicUrl(`${base}/cross-origin`, {
        headers: { Authorization: 'Bearer top-secret' },
      }, { allowHttp: true, allowPrivate: true })
      expect(await res.text()).toBe('landed')
      expect(receivedAuth).toEqual([null])
    }
    finally {
      primary.stop(true)
      secondary.stop(true)
    }
  })
})

describe('Webhook HMAC replay, rotation, binary body, and tampering edge cases', () => {
  it('enforces symmetric replay tolerance window, key rotation, and raw Buffer integrity on signed/Stripe webhooks', () => {
    const nowSec = 1_750_000_000
    const nowMs = nowSec * 1000
    const rawBody = Buffer.from([0x7B, 0x22, 0x62, 0x69, 0x6E, 0x22, 0x3A, 0xFF, 0xFE, 0x7D])

    // Multi-secret rotation
    const signed = signWebhook(['old_sec', 'new_sec'], rawBody, { timestamp: nowSec })
    expect(verifySignedWebhook('old_sec', signed.header, rawBody, { now: nowMs })).toBe(true)
    expect(verifyStripe('new_sec', signed.header, rawBody, { now: nowMs })).toBe(true)

    // Exact tolerance boundary passes; +1s or -1s outside fails with 'expired'
    expect(verifyStripe('new_sec', signed.header, rawBody, { now: (nowSec + 300) * 1000, toleranceSeconds: 300 })).toBe(true)
    expect(verifyStripe('new_sec', signed.header, rawBody, { now: (nowSec - 300) * 1000, toleranceSeconds: 300 })).toBe(true)

    try {
      verifyStripe('new_sec', signed.header, rawBody, { now: (nowSec + 301) * 1000, toleranceSeconds: 300 })
      expect.unreachable()
    }
    catch (err) {
      expect(err).toBeInstanceOf(InvalidWebhookSignature)
      expect((err as InvalidWebhookSignature).reason).toBe('expired')
    }

    try {
      verifyStripe('new_sec', signed.header, rawBody, { now: (nowSec - 301) * 1000, toleranceSeconds: 300 })
      expect.unreachable()
    }
    catch (err) {
      expect(err).toBeInstanceOf(InvalidWebhookSignature)
      expect((err as InvalidWebhookSignature).reason).toBe('expired')
    }

    // Skips malformed v1 entry if a later valid v1 entry matches
    const withGarbage = `t=${nowSec},v1=not-hex!,v1=${signed.signatures[1]}`
    expect(verifySignedWebhook('new_sec', withGarbage, rawBody, { now: nowMs })).toBe(true)

    // Single-byte tampering in binary payload fails with 'mismatch'
    const tampered = Buffer.from(rawBody)
    tampered[7] ^= 0x01
    try {
      verifySignedWebhook('new_sec', signed.header, tampered, { now: nowMs })
      expect.unreachable()
    }
    catch (err) {
      expect((err as InvalidWebhookSignature).reason).toBe('mismatch')
    }
  })

  it('verifies and rejects tampered GitHub, generic HMAC, Shopify, Linear, Slack, and Svix webhooks', () => {
    const secret = 'wh_test_secret_12345'
    const body = '{"event":"order.paid","amount":4200}'
    const nowSec = 1_750_000_000
    const nowMs = nowSec * 1000

    // GitHub: requires sha256= prefix and rejects odd/non-hex
    const ghSig = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
    expect(verifyGithub(secret, ghSig, body)).toBe(true)
    expect(() => verifyGithub(secret, ghSig.replace('sha256=', 'sha1='), body)).toThrow(InvalidWebhookSignature)
    expect(() => verifyGithub(secret, `${ghSig} `, body)).toThrow(InvalidWebhookSignature)

    // Generic HMAC with optional prefix & sha512
    const hmac512 = createHmac('sha512', secret).update(body).digest('hex')
    expect(verifyHmac(secret, body, `sha512=${hmac512}`, 'sha512')).toBe(true)
    expect(() => verifyHmac(secret, `${body} `, hmac512, 'sha512')).toThrow(InvalidWebhookSignature)

    // Shopify base64 HMAC
    const shopSig = createHmac('sha256', secret).update(body).digest('base64')
    expect(verifyShopify(body, shopSig, secret)).toBe(true)
    expect(() => verifyShopify(body, '!!!invalid-base64!!!', secret)).toThrow(InvalidWebhookSignature)

    // Linear payload-embedded webhookTimestamp replay check (ms)
    const linearBody = JSON.stringify({ action: 'create', webhookTimestamp: nowMs - 400_000 })
    const linearSig = createHmac('sha256', secret).update(linearBody).digest('hex')
    expect(() => verifyLinear(linearBody, linearSig, secret, { now: nowMs, toleranceSeconds: 300 })).toThrow(/tolerance/i)
    expect(verifyLinear(linearBody, linearSig, secret, { now: nowMs, toleranceSeconds: 500 })).toBe(true)

    // Slack timestamp + v0= scheme
    const slackSig = `v0=${createHmac('sha256', secret).update(`v0:${nowSec}:${body}`).digest('hex')}`
    expect(verifySlack(body, slackSig, nowSec, secret, { now: nowMs })).toBe(true)
    expect(() => verifySlack(body, slackSig, nowSec + 1, secret, { now: nowMs })).toThrow(InvalidWebhookSignature)

    // Svix / Standard Webhooks with whsec_ base64 secret, message id binding, and multi-entry header
    const svixRawKey = randomBytes(32)
    const svixSecret = `whsec_${svixRawKey.toString('base64')}`
    const msgId = 'msg_abc123'
    const svixSig = createHmac('sha256', svixRawKey).update(`${msgId}.${nowSec}.${body}`).digest('base64')
    expect(verifySvix(body, { id: msgId, timestamp: nowSec, signature: `v1,invalid== v1,${svixSig}` }, svixSecret, { now: nowMs })).toBe(true)
    // Swapping message ID invalidates signature
    expect(() => verifySvix(body, { id: 'msg_other', timestamp: nowSec, signature: `v1,${svixSig}` }, svixSecret, { now: nowMs })).toThrow(InvalidWebhookSignature)

    // Unknown provider in dispatcher throws malformed
    expect(() => verifyWebhook('unknown' as any, secret, 'sig', body)).toThrow(/Unknown webhook provider/)
  })
})

describe('Sealed tokens, AES-GCM encryption, and cookie AAD/signing edge cases', () => {
  it('detects tampering, truncation, wrong key, and preserves plaintext passthrough on sealed values', async () => {
    const sealed = await seal('top-secret-token', TEST_KEY_1)
    expect(isSealed(sealed)).toBe(true)
    expect(sealed.startsWith(SEALED_PREFIX)).toBe(true)
    expect(await openSealed(sealed, TEST_KEY_1)).toBe('top-secret-token')

    // Unsealed legacy plaintext passes straight through
    expect(isSealed('legacy-plaintext')).toBe(false)
    expect(await openSealed('legacy-plaintext', TEST_KEY_1)).toBe('legacy-plaintext')

    // Empty string round-trip works
    const emptySealed = await seal('', TEST_KEY_1)
    expect(await openSealed(emptySealed, TEST_KEY_1)).toBe('')

    // Wrong key throws
    await expect(openSealed(sealed, TEST_KEY_2)).rejects.toThrow()

    // Empty payload after prefix throws
    await expect(openSealed(SEALED_PREFIX, TEST_KEY_1)).rejects.toThrow()

    // Truncated ciphertext throws
    const b64 = sealed.slice(SEALED_PREFIX.length)
    const raw = Buffer.from(b64, 'base64')
    const truncated = SEALED_PREFIX + raw.subarray(0, raw.length - 5).toString('base64')
    await expect(openSealed(truncated, TEST_KEY_1)).rejects.toThrow()

    // Flipping a bit in salt, IV, ciphertext, or auth tag all fail authentication
    for (const offset of [2, 20, raw.length - 1]) {
      const mutated = Buffer.from(raw)
      mutated[offset]! ^= 0x80
      await expect(openSealed(SEALED_PREFIX + mutated.toString('base64'), TEST_KEY_1)).rejects.toThrow()
    }

    // Key rotation via encrypt/decrypt + needsReencryption
    const oldCipher = await encrypt('rotate-me', TEST_KEY_1)
    expect(await needsReencryption(oldCipher, { key: TEST_KEY_2, previousKeys: [TEST_KEY_1] })).toBe(true)
    expect(await decrypt(oldCipher, { key: TEST_KEY_2, previousKeys: [TEST_KEY_1] })).toBe('rotate-me')
    expect(await needsReencryption(oldCipher, { key: TEST_KEY_1, previousKeys: [TEST_KEY_2] })).toBe(false)
  })

  it('prevents cross-cookie swap attacks (AAD & name binding), detects tampering, and supports rotation in cookies', async () => {
    const signed = await signCookie('session_id', 'user-42', { key: TEST_KEY_1 })
    expect(await verifySignedCookie('session_id', signed, { key: TEST_KEY_1 })).toBe('user-42')
    // Cross-cookie swap MUST fail
    expect(await verifySignedCookie('admin_id', signed, { key: TEST_KEY_1 })).toBeNull()
    // Wrong key fails; previousKeys succeeds
    expect(await verifySignedCookie('session_id', signed, { key: TEST_KEY_2 })).toBeNull()
    expect(await verifySignedCookie('session_id', signed, { key: TEST_KEY_2, previousKeys: [TEST_KEY_1] })).toBe('user-42')
    // Tampered payload or MAC or extra dot fails
    expect(await verifySignedCookie('session_id', `${signed}x`, { key: TEST_KEY_1 })).toBeNull()
    expect(await verifySignedCookie('session_id', `${signed}.extra`, { key: TEST_KEY_1 })).toBeNull()

    const encrypted = await encryptCookie('prefs', '{"theme":"dark"}', { key: TEST_KEY_1 })
    expect(await decryptCookie('prefs', encrypted, { key: TEST_KEY_1 })).toBe('{"theme":"dark"}')
    // AES-GCM AAD mismatch when decrypted under another cookie name
    expect(await decryptCookie('other_cookie', encrypted, { key: TEST_KEY_1 })).toBeNull()
    // Rotation via previousKeys succeeds
    expect(await decryptCookie('prefs', encrypted, { key: TEST_KEY_2, previousKeys: [TEST_KEY_1] })).toBe('{"theme":"dark"}')
    // Truncated encrypted cookie returns null
    expect(await decryptCookie('prefs', encrypted.slice(0, 20), { key: TEST_KEY_1 })).toBeNull()
    // Signed token cannot be passed to decryptCookie and vice versa
    expect(await decryptCookie('session_id', signed, { key: TEST_KEY_1 })).toBeNull()
    expect(await verifySignedCookie('prefs', encrypted, { key: TEST_KEY_1 })).toBeNull()

    // Middleware drops forged cookies, preserves `except`, and does not encrypt deletions
    const mw = createEncryptCookiesMiddleware({ key: TEST_KEY_1, except: ['theme'] })
    const req = new Request('https://app.test/', {
      headers: { Cookie: `prefs=${encrypted}; forged=e1.AAAA; theme=light` },
    })
    let seenCookie = ''
    const res = await mw(req, (innerReq) => {
      seenCookie = innerReq.headers.get('cookie') ?? ''
      const headers = new Headers()
      headers.append('Set-Cookie', 'prefs=updated; Path=/; HttpOnly')
      headers.append('Set-Cookie', 'theme=dark; Path=/')
      headers.append('Set-Cookie', 'old=; Max-Age=0; Path=/')
      return new Response('ok', { headers })
    })
    expect(seenCookie).toBe('prefs={"theme":"dark"}; theme=light')
    const outCookies = res.headers.getSetCookie()
    expect(outCookies.find(c => c.startsWith('prefs=e1.'))).toBeTruthy()
    expect(outCookies.find(c => c.startsWith('theme=dark;'))).toBeTruthy()
    expect(outCookies.find(c => c.startsWith('old=; Max-Age=0'))).toBeTruthy()
  })
})

describe('RateLimiter burst, window expiry, key isolation, and cache adapter edge cases', () => {
  it('enforces burst cap, exact window expiry, key isolation, decrement clamping, and resetAttempts vs clear', async () => {
    let now = 500_000
    const limiter = createRateLimiter({ now: () => now })

    // Burst up to maxAttempts=3
    expect(await limiter.attempt('ip:1.1.1.1', 3, () => 'r1', 10)).toBe('r1')
    expect(await limiter.attempt('ip:1.1.1.1', 3, () => undefined, 10)).toBe(true)
    expect(await limiter.attempt('ip:1.1.1.1', 3, () => 'r3', 10)).toBe('r3')
    expect(await limiter.remaining('ip:1.1.1.1', 3)).toBe(0)
    expect(await limiter.retriesLeft('ip:1.1.1.1', 3)).toBe(0)
    expect(await limiter.tooManyAttempts('ip:1.1.1.1', 3)).toBe(true)

    // 4th attempt is throttled and callback does NOT run
    let ran = false
    expect(await limiter.attempt('ip:1.1.1.1', 3, () => { ran = true; return 'nope' }, 10)).toBe(false)
    expect(ran).toBe(false)

    // Key isolation: another key is unaffected
    expect(await limiter.remaining('ip:2.2.2.2', 3)).toBe(3)
    expect(await limiter.attempt('ip:2.2.2.2', 3, () => 'isolated', 10)).toBe('isolated')

    // Just before window expiry (9,999ms elapsed): still throttled, availableIn === 1
    now += 9_999
    expect(await limiter.tooManyAttempts('ip:1.1.1.1', 3)).toBe(true)
    expect(await limiter.availableIn('ip:1.1.1.1')).toBe(1)

    // At exact expiry (10,000ms elapsed): bucket resets
    now += 1
    expect(await limiter.tooManyAttempts('ip:1.1.1.1', 3)).toBe(false)
    expect(await limiter.attempts('ip:1.1.1.1')).toBe(0)
    expect(await limiter.availableIn('ip:1.1.1.1')).toBe(0)

    // Decrement clamps at 0; resetAttempts keeps timer; clear removes timer
    await limiter.increment('k', 30, 2)
    expect(await limiter.decrement('k', 30, 5)).toBe(0)
    expect(await limiter.availableIn('k')).toBe(30)
    await limiter.hit('k', 30)
    await limiter.resetAttempts('k')
    expect(await limiter.attempts('k')).toBe(0)
    expect(await limiter.availableIn('k')).toBe(30)
    await limiter.clear('k')
    expect(await limiter.availableIn('k')).toBe(0)

    // Limit.none() is unlimited
    const unlimited = Limit.none()
    expect(unlimited.isUnlimited).toBe(true)
    expect(await limiter.tooManyAttempts('any', unlimited.maxAttempts)).toBe(false)
    expect(await limiter.remaining('any', unlimited.maxAttempts)).toBe(Number.POSITIVE_INFINITY)
  })

  it('works with createCacheRateLimitStore async backend and expires stale cache entries', async () => {
    let now = 100_000
    const backing = new Map<string, unknown>()
    const store = createCacheRateLimitStore({
      get: async <T>(k: string) => backing.get(k) as T | undefined,
      set: async (k: string, v: unknown) => { backing.set(k, v) },
      forget: async (k: string) => { backing.delete(k) },
    }, { prefix: 'rl:', now: () => now })

    const limiter = createRateLimiter({ store, now: () => now })
    expect(await limiter.hit('user:7', 5)).toBe(1)
    expect(await limiter.hit('user:7', 5)).toBe(2)
    expect(backing.has('rl:user:7')).toBe(true)

    now += 5_000
    expect(await limiter.attempts('user:7')).toBe(0)
    expect(backing.has('rl:user:7')).toBe(false)
  })
})

describe('Bounded regex ReDoS protection edge cases', () => {
  const budget = { timeoutMs: 1000 }

  it('terminates catastrophic backtracking patterns with RegexTimeoutError and validates all bounds', () => {
    // Classic nested-quantifier ReDoS patterns
    expect(() => matchBoundedRegex('(a+)+$', `${'a'.repeat(1000)}!`, { timeoutMs: 25 })).toThrow(RegexTimeoutError)
    expect(() => matchBoundedRegex('([a-z]+)*$', `${'a'.repeat(1000)}!`, { timeoutMs: 25 })).toThrow(RegexTimeoutError)

    // Healthy matching still works after killing a runaway process
    expect(matchBoundedRegex('\\d{4}-\\d{2}-\\d{2}', 'date: 2026-12-04', budget)).toEqual({ value: '2026-12-04', index: 6 })
    expect(matchBoundedRegex('missing', 'hello', budget)).toBeNull()

    // Parameter bounds
    expect(() => matchBoundedRegex('a', 'a', { timeoutMs: 0 })).toThrow(RangeError)
    expect(() => matchBoundedRegex('a', 'a', { timeoutMs: 1001 })).toThrow(RangeError)
    expect(() => matchBoundedRegex('a', 'a', { timeoutMs: 10.5 })).toThrow(RangeError)
    expect(() => matchBoundedRegex('a'.repeat(8193), 'a')).toThrow(RangeError)
    expect(() => matchBoundedRegex('a', 'a'.repeat(65537))).toThrow(RangeError)
    expect(() => matchBoundedRegex('a', 'a', { flags: 123 as any })).toThrow(TypeError)
    expect(() => matchBoundedRegex('a', 'a', { flags: 'gimsuydvv' })).toThrow(SyntaxError)
    expect(() => matchBoundedRegex('[unclosed', 'a', budget)).toThrow(SyntaxError)
  })
})
