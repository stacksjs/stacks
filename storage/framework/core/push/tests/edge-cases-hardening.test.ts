import { createECDH, generateKeyPairSync, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'bun:test'
import {
  buildLiveActivityPayload,
  buildPayload,
  buildProviderToken,
  craftActivityState,
  isUnregistered,
  resolvePushType,
} from '../src/drivers/apns'
import { isExpoPushToken, send as sendExpo, sendBatch as sendExpoBatch } from '../src/drivers/expo'
import { fcmData, normalizePrivateKey } from '../src/drivers/fcm'
import {
  buildVapidHeaders,
  encryptPayload,
  generateVapidKeys,
  sendWebPush,
} from '../src/drivers/web-push'

function makeSubscription(endpoint = 'https://push.example.com/sub/123') {
  const client = createECDH('prime256v1')
  client.generateKeys()
  return {
    endpoint,
    keys: {
      p256dh: client.getPublicKey().toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  }
}

describe('@stacksjs/push Round 2 hardening', () => {
  it('enforces Web Push VAPID subject/expiry bounds, 4078-byte payload limit, TTL/urgency/topic, and SSRF endpoint blocking', async () => {
    const vapid = generateVapidKeys()
    const sub = makeSubscription()

    // VAPID JWT caps expiry at 24h and rejects invalid subject or non-positive/NaN expiry
    const headers = buildVapidHeaders({
      endpoint: sub.endpoint,
      vapid,
      subject: 'mailto:ops@example.com',
      expiresInSeconds: 100_000,
      nowSeconds: 1_700_000_000,
    })
    const token = headers.Authorization!.match(/vapid t=([^,]+),/)![1]!
    const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'))
    expect(claims.aud).toBe('https://push.example.com')
    expect(claims.exp).toBe(1_700_000_000 + 86_400)
    expect(claims.sub).toBe('mailto:ops@example.com')

    expect(() => buildVapidHeaders({ endpoint: sub.endpoint, vapid, subject: 'javascript:alert(1)' })).toThrow(RangeError)
    expect(() => buildVapidHeaders({ endpoint: sub.endpoint, vapid, subject: '' })).toThrow(RangeError)
    expect(() => buildVapidHeaders({ endpoint: sub.endpoint, vapid, subject: 'https://example.com', expiresInSeconds: 0 })).toThrow(RangeError)
    expect(() => buildVapidHeaders({ endpoint: sub.endpoint, vapid, subject: 'https://example.com', expiresInSeconds: Number.NaN })).toThrow(RangeError)

    // RFC 8291 single-record payload boundary: 4078 UTF-8 bytes allowed, 4079 rejected
    expect(encryptPayload(sub, 'a'.repeat(4078)).byteLength).toBeGreaterThan(4078)
    expect(() => encryptPayload(sub, 'a'.repeat(4079))).toThrow(RangeError)
    // 1020 4-byte emoji = 4080 UTF-8 bytes > 4078 -> rejected
    expect(() => encryptPayload(sub, '🚀'.repeat(1020))).toThrow(RangeError)

    // TTL, Urgency, Topic validation in sendWebPush
    expect(await sendWebPush({ subscription: sub, vapid, subject: 'mailto:ops@example.com', ttl: -1 }))
      .toMatchObject({ success: false, expired: false })
    expect(await sendWebPush({ subscription: sub, vapid, subject: 'mailto:ops@example.com', ttl: Number.NaN }))
      .toMatchObject({ success: false, expired: false })
    expect(await sendWebPush({ subscription: sub, vapid, subject: 'mailto:ops@example.com', urgency: 'urgent' as 'high' }))
      .toMatchObject({ success: false, expired: false })
    expect(await sendWebPush({ subscription: sub, vapid, subject: 'mailto:ops@example.com', topic: 'a'.repeat(33) }))
      .toMatchObject({ success: false, expired: false })
    expect(await sendWebPush({ subscription: sub, vapid, subject: 'mailto:ops@example.com', topic: 'bad topic!' }))
      .toMatchObject({ success: false, expired: false })

    // SSRF endpoints rejected before any outbound request
    for (const ssrfEndpoint of [
      'http://127.0.0.1/push',
      'https://127.0.0.1/push',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/internal',
      'https://localhost/push',
    ]) {
      const res = await sendWebPush({
        subscription: makeSubscription(ssrfEndpoint),
        payload: '{"hi":1}',
        vapid,
        subject: 'mailto:ops@example.com',
      })
      expect(res.success).toBe(false)
      expect(res.status).toBe(0)
      expect(res.expired).toBe(false)
    }
  })

  it('enforces APNs 4KB payload & Live Activity bounds, key curve validation, and Craft state normalization', () => {
    // Silent background push detection
    expect(resolvePushType({ contentAvailable: true })).toBe('background')
    expect(resolvePushType({ contentAvailable: true, title: 'Alert' })).toBe('alert')
    const bgPayload = JSON.parse(buildPayload({ contentAvailable: true, data: { sync: true } }))
    expect(bgPayload).toEqual({ sync: true, aps: { 'content-available': 1 } })

    // APNs 4096-byte UTF-8 ceiling
    expect(() => buildPayload({ title: 'Big', body: 'x'.repeat(4100) })).toThrow(/4096 bytes/)
    expect(() => buildLiveActivityPayload({ event: 'update', contentState: { blob: 'x'.repeat(4100) } })).toThrow(/4096 bytes/)
    expect(() => buildLiveActivityPayload({ event: 'invalid' as 'update', contentState: {} })).toThrow()
    expect(() => buildLiveActivityPayload({ event: 'update', contentState: [] as unknown as Record<string, unknown> })).toThrow()
    expect(() => buildLiveActivityPayload({ event: 'update', contentState: { a: 1 }, staleDate: new Date('invalid') })).toThrow()

    // Craft activity state caps actions at 2 and rejects blank status
    expect(() => craftActivityState({ status: '   ' })).toThrow()
    const craft = craftActivityState({
      status: 'Delivering',
      actions: [
        { label: 'One', deepLink: 'app://1' },
        { label: 'Two', deepLink: 'app://2' },
        { label: 'Three', deepLink: 'app://3' },
      ],
    })
    expect((craft.actions as unknown[]).length).toBe(2)

    // APNs provider token rejects non-P-256 (RSA) private keys
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const rsaPem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect(() => buildProviderToken('TEAM123', 'KEY123', rsaPem)).toThrow(/P-256/)

    expect(isUnregistered({ status: 410 })).toBe(true)
    expect(isUnregistered({ status: 400, reason: 'BadDeviceToken' })).toBe(true)
    expect(isUnregistered({ status: 429, reason: 'TooManyRequests' })).toBe(false)
  })

  it('guards Expo 4 KiB per-message limit, sendBatch zero/negative/NaN chunkSize, and FCM data stringification', async () => {
    expect(isExpoPushToken('ExponentPushToken[abc123]')).toBe(true)
    expect(isExpoPushToken('ExpoPushToken[xyz]')).toBe(true)
    expect(isExpoPushToken('invalid token with spaces!')).toBe(false)

    // Oversized Expo payload (> 4 KiB) rejected before network
    const oversized = await sendExpo({
      to: 'ExponentPushToken[abc123]',
      body: 'x'.repeat(4100),
    })
    expect(oversized.success).toBe(false)
    expect(oversized.message).toContain('4 KiB')

    // sendBatch with chunkSize <= 0 or NaN must not infinite-loop (using invalid tokens so zero network)
    const batch0 = await sendExpoBatch([{ to: 'bad token!', body: 'hi' }], 0)
    expect(batch0).toHaveLength(1)
    expect(batch0[0]?.success).toBe(false)

    const batchNeg = await sendExpoBatch([{ to: 'bad token!', body: 'hi' }], -5)
    expect(batchNeg).toHaveLength(1)

    const batchNaN = await sendExpoBatch([{ to: 'bad token!', body: 'hi' }], Number.NaN)
    expect(batchNaN).toHaveLength(1)

    // FCM data stringification & PEM normalization
    expect(fcmData(undefined)).toBeUndefined()
    expect(fcmData({ count: 42, flag: true, text: 'hi', nested: { a: 1 }, omitted: undefined })).toEqual({
      count: '42',
      flag: 'true',
      text: 'hi',
      nested: '{"a":1}',
    })
    expect(normalizePrivateKey('line1\\nline2')).toBe('line1\nline2')
  })
})
