import { describe, expect, test } from 'bun:test'
import { buildSignedCapabilityUrl, signCapabilityToken, verifyCapabilityToken } from '../src/capability-url'
import { computeWeakEtag, matchesIfNoneMatch, respondJsonWithEtag } from '../src/etag'
import { extractIdempotencyKey, MemoryIdempotencyStore, withIdempotencyKey } from '../src/idempotency'
import { safeWebhookDispatch } from '../src/safe-webhook'

describe('withIdempotencyKey()', () => {
  test('replays identical retries and rejects payload conflicts with 409', async () => {
    const store = new MemoryIdempotencyStore()
    let calls = 0
    const now = new Date('2026-12-17T12:00:00.000Z')

    const r1 = await withIdempotencyKey({
      scope: 'farm:1:pass',
      idempotencyKey: 'req-abc-12345',
      payload: { label: 'Milk tanker' },
      store,
      now,
      execute: async () => {
        calls++
        return Response.json({ id: 77 }, { status: 201 })
      },
    })
    expect(r1.status).toBe(201)
    expect(calls).toBe(1)

    const r2 = await withIdempotencyKey({
      scope: 'farm:1:pass',
      idempotencyKey: 'req-abc-12345',
      payload: { label: 'Milk tanker' },
      store,
      now,
      execute: async () => {
        calls++
        return Response.json({ id: 78 }, { status: 201 })
      },
    })
    expect(r2.status).toBe(201)
    expect(r2.headers.get('x-idempotent-replayed')).toBe('true')
    expect(await r2.json()).toEqual({ id: 77 })
    expect(calls).toBe(1)

    const conflict = await withIdempotencyKey({
      scope: 'farm:1:pass',
      idempotencyKey: 'req-abc-12345',
      payload: { label: 'Different payload' },
      store,
      now,
      execute: async () => Response.json({ ok: true }),
    })
    expect(conflict.status).toBe(409)
    expect(extractIdempotencyKey(new Request('https://x.test', { headers: { 'Idempotency-Key': 'valid_key_01' } }))).toBe('valid_key_01')
    expect(extractIdempotencyKey(new Request('https://x.test', { headers: { 'Idempotency-Key': 'bad' } }))).toBeNull()
  })
})

describe('signedCapabilityUrl()', () => {
  test('signs, verifies, and rejects expired or wrong-scope capability tokens', () => {
    const secret = '0123456789abcdef-capability-secret'
    const now = new Date('2026-12-17T06:00:00.000Z')

    const { url, token } = buildSignedCapabilityUrl(
      'https://openfarm.ing',
      '/rescue',
      { scope: 'kitzrettung:rescue', resourceId: 'mission:12', ttlSeconds: 3600, data: { field: 'North meadow' }, now },
      secret,
    )
    expect(url).toStartWith('https://openfarm.ing/rescue/')

    const ok = verifyCapabilityToken(token, secret, {
      expectedScope: 'kitzrettung:rescue',
      expectedResourceId: 'mission:12',
      now: new Date('2026-12-17T06:30:00.000Z'),
    })
    expect(ok.valid).toBe(true)
    expect(ok.claims?.data).toEqual({ field: 'North meadow' })

    const expired = verifyCapabilityToken(token, secret, { now: new Date('2026-12-17T08:00:00.000Z') })
    expect(expired.valid).toBe(false)

    const wrongScope = verifyCapabilityToken(signCapabilityToken({ scope: 'other', resourceId: '1', ttlSeconds: 60, now }, secret), secret, {
      expectedScope: 'kitzrettung:rescue',
      now,
    })
    expect(wrongScope.valid).toBe(false)
  })
})

describe('respondJsonWithEtag() & safeWebhookDispatch()', () => {
  test('computes weak ETag and returns 304 Not Modified on matching If-None-Match', () => {
    const data = { count: 21 }
    const etag = computeWeakEtag(JSON.stringify(data))
    expect(matchesIfNoneMatch(etag, etag)).toBe(true)

    const res200 = respondJsonWithEtag(new Request('https://openfarm.ing/api/features'), data)
    expect(res200.status).toBe(200)
    expect(res200.headers.get('etag')).toBe(etag)

    const res304 = respondJsonWithEtag(new Request('https://openfarm.ing/api/features', { headers: { 'if-none-match': etag } }), data)
    expect(res304.status).toBe(304)
  })

  test('blocks private-network SSRF targets in safeWebhookDispatch', async () => {
    const receipt = await safeWebhookDispatch({
      url: 'http://169.254.169.254/latest/meta-data',
      secret: 'hook-secret',
      payload: { event: 'test' },
    })
    expect(receipt.ok).toBe(false)
    expect(receipt.status).toBe(0)
    expect(receipt.error).toBeTruthy()
  })
})
