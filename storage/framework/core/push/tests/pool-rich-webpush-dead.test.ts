import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { createECDH, generateKeyPairSync, randomBytes } from 'node:crypto'
import http2 from 'node:http2'
import process from 'node:process'
import {
  apns,
  apnsPoolSize,
  closeApnsPool,
  configureAPNS,
  configureApnsPool,
  generateVapidKeys,
  isDeadPushToken,
  resetWebPushConfiguration,
  send,
} from '../src'

const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

afterEach(async () => {
  apns.resetConfiguration()
  resetWebPushConfiguration()
  configureApnsPool({ idleTtlMs: 60_000 })
  await closeApnsPool()
})

describe('APNs HTTP/2 session pool & rich/silent push fields', () => {
  it('reuses a single pooled HTTP/2 session across sends and closes cleanly with closeApnsPool()', async () => {
    const server = http2.createServer()
    server.on('stream', (stream) => {
      stream.respond({ ':status': 200, 'apns-id': 'pooled-1' })
      stream.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const realConnect = http2.connect
    const connectSpy = spyOn(http2, 'connect').mockImplementation(() => realConnect(`http://127.0.0.1:${port}`))

    configureAPNS({ teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey, topic: 'com.stacks.app' })
    try {
      const r1 = await send('a'.repeat(64), { title: 'One', body: 'First' }, { driver: 'apns' })
      const r2 = await send('b'.repeat(64), { title: 'Two', body: 'Second' }, { driver: 'apns' })
      expect(r1.success).toBe(true)
      expect(r2.success).toBe(true)
      // Both sends reused the exact same pooled HTTP/2 connection!
      expect(connectSpy).toHaveBeenCalledTimes(1)
      expect(apnsPoolSize()).toBe(1)

      await closeApnsPool()
      expect(apnsPoolSize()).toBe(0)
    }
    finally {
      connectSpy.mockRestore()
      await closeApnsPool()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('evicts idle pooled sessions after idleTtlMs', async () => {
    const server = http2.createServer()
    server.on('stream', (stream) => {
      stream.respond({ ':status': 200 })
      stream.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const realConnect = http2.connect
    const connectSpy = spyOn(http2, 'connect').mockImplementation(() => realConnect(`http://127.0.0.1:${port}`))

    configureApnsPool({ idleTtlMs: 40 })
    configureAPNS({ teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey, topic: 'com.stacks.app' })
    try {
      await send('a'.repeat(64), { body: 'Ping' }, { driver: 'apns' })
      expect(apnsPoolSize()).toBe(1)
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(apnsPoolSize()).toBe(0)
    }
    finally {
      connectSpy.mockRestore()
      await closeApnsPool()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('reconnects automatically after server GOAWAY', async () => {
    const server = http2.createServer()
    let streamCount = 0
    server.on('stream', (stream) => {
      streamCount++
      stream.respond({ ':status': 200, 'apns-id': `msg-${streamCount}` })
      stream.end()
      if (streamCount === 1)
        stream.session.goaway(0)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const realConnect = http2.connect
    const connectSpy = spyOn(http2, 'connect').mockImplementation(() => realConnect(`http://127.0.0.1:${port}`))

    configureAPNS({ teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey, topic: 'com.stacks.app' })
    try {
      const r1 = await send('a'.repeat(64), { body: 'First' }, { driver: 'apns' })
      expect(r1.success).toBe(true)
      // Wait briefly for GOAWAY frame to arrive and evict the old session
      await new Promise(resolve => setTimeout(resolve, 30))
      const r2 = await send('b'.repeat(64), { body: 'After GOAWAY' }, { driver: 'apns' })
      expect(r2.success).toBe(true)
      expect(connectSpy).toHaveBeenCalledTimes(2)
    }
    finally {
      connectSpy.mockRestore()
      await closeApnsPool()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('builds rich and silent APNs payloads and headers properly', async () => {
    // Rich alert payload
    const rich = JSON.parse(apns.buildPayload({
      title: 'Breaking',
      body: 'Message received',
      badge: 3,
      mutableContent: true,
      contentAvailable: true,
      interruptionLevel: 'time-sensitive',
      threadId: 'conv-42',
      category: 'REPLY_ACTION',
      data: { messageId: 'm1' },
    }))
    expect(rich).toEqual({
      messageId: 'm1',
      aps: {
        'alert': { title: 'Breaking', body: 'Message received' },
        'sound': 'default',
        'badge': 3,
        'content-available': 1,
        'mutable-content': 1,
        'interruption-level': 'time-sensitive',
        'thread-id': 'conv-42',
        'category': 'REPLY_ACTION',
      },
    })

    // Silent background payload (omits alert/sound, forces content-available: 1 & priority 5)
    const silent = JSON.parse(apns.buildPayload({
      contentAvailable: true,
      data: { sync: 'inbox' },
    }))
    expect(silent).toEqual({
      sync: 'inbox',
      aps: { 'content-available': 1 },
    })

    // Verify HTTP/2 headers for background push + apns-expiration
    const seenHeaders: Record<string, unknown>[] = []
    const server = http2.createServer()
    server.on('stream', (stream, headers) => {
      seenHeaders.push(headers)
      stream.respond({ ':status': 200 })
      stream.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const realConnect = http2.connect
    const connectSpy = spyOn(http2, 'connect').mockImplementation(() => realConnect(`http://127.0.0.1:${port}`))

    configureAPNS({ teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey, topic: 'com.stacks.app' })
    try {
      await send('a'.repeat(64), {
        contentAvailable: true,
        pushType: 'background',
        expiration: 1_800_000_000,
        data: { refresh: true },
      }, { driver: 'apns' })
      expect(seenHeaders[0]).toMatchObject({
        'apns-push-type': 'background',
        'apns-priority': '5',
        'apns-expiration': '1800000000',
      })
    }
    finally {
      connectSpy.mockRestore()
      await closeApnsPool()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

describe('web-push driver integration & unified dead-token detection', () => {
  it('wires web-push into push.send(), auto-reading VAPID from env and invoking onDeadToken on 410', async () => {
    const vapid = generateVapidKeys()
    const clientEcdh = createECDH('prime256v1')
    clientEcdh.generateKeys()
    const subscriptionBase = {
      keys: {
        p256dh: clientEcdh.getPublicKey().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      },
    }

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        if (new URL(req.url).pathname === '/gone')
          return new Response('Gone', { status: 410 })
        expect(req.headers.get('authorization')).toStartWith('vapid t=')
        expect(req.headers.get('content-encoding')).toBe('aes128gcm')
        return new Response(null, { status: 201 })
      },
    })

    const prevPub = process.env.VAPID_PUBLIC_KEY
    const prevPriv = process.env.VAPID_PRIVATE_KEY
    const prevSub = process.env.VAPID_SUBJECT
    process.env.VAPID_PUBLIC_KEY = vapid.publicKey
    process.env.VAPID_PRIVATE_KEY = vapid.privateKey
    process.env.VAPID_SUBJECT = 'mailto:ops@stacks.test'

    try {
      const okSub = { endpoint: `http://127.0.0.1:${server.port}/ok`, ...subscriptionBase }
      const goneSub = { endpoint: `http://127.0.0.1:${server.port}/gone`, ...subscriptionBase }
      const deadEvents: unknown[] = []

      const res = await send(
        [JSON.stringify(okSub), goneSub] as unknown as string[],
        { title: 'Hello', body: 'Web Push works!' },
        {
          driver: 'web-push',
          webPush: { allowUnsafeEndpoint: true },
          onDeadToken: (event) => { deadEvents.push(event) },
        },
      )

      expect(res.provider).toBe('web-push')
      expect(res.success).toBe(false)
      expect(res.data?.results).toHaveLength(2)
      expect(res.data?.results[0]?.success).toBe(true)
      expect(res.data?.results[1]?.expired).toBe(true)
      expect(deadEvents).toHaveLength(1)
      expect(deadEvents[0]).toMatchObject({ driver: 'web-push', token: goneSub })
    }
    finally {
      server.stop(true)
      if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY
      else process.env.VAPID_PUBLIC_KEY = prevPub
      if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY
      else process.env.VAPID_PRIVATE_KEY = prevPriv
      if (prevSub === undefined) delete process.env.VAPID_SUBJECT
      else process.env.VAPID_SUBJECT = prevSub
    }
  })

  it('isDeadPushToken classifies dead tokens uniformly across APNs, FCM, Expo, and Web Push', () => {
    // APNs
    expect(isDeadPushToken({ success: false, status: 400, reason: 'BadDeviceToken' })).toBe(true)
    expect(isDeadPushToken({ success: false, status: 410, reason: 'Unregistered' })).toBe(true)
    expect(isDeadPushToken({ success: false, status: 429, reason: 'TooManyRequests' })).toBe(false)
    expect(isDeadPushToken({ success: true, status: 200 })).toBe(false)

    // FCM
    expect(isDeadPushToken({ success: false, provider: 'fcm', message: 'HTTP 404: {"error":{"details":[{"errorCode":"UNREGISTERED"}]}}' })).toBe(true)
    const fcmError = (error: Record<string, unknown>) => ({ success: false, provider: 'fcm', message: `HTTP 400: ${JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', ...error } }, null, 2)}` })
    expect(isDeadPushToken(fcmError({ message: 'The registration token is not a valid FCM registration token' }))).toBe(true)
    expect(isDeadPushToken(fcmError({ message: 'Invalid value', details: [{ fieldViolations: [{ field: 'message.token' }] }] }))).toBe(true)
    // The payload's fault, not the device's: the token still works.
    expect(isDeadPushToken(fcmError({ message: 'Android message is too big' }))).toBe(false)
    expect(isDeadPushToken(fcmError({ message: 'Invalid data payload key: from', details: [{ fieldViolations: [{ field: 'message.data' }] }] }))).toBe(false)
    expect(isDeadPushToken({ success: false, provider: 'fcm', message: 'HTTP 503: UNAVAILABLE' })).toBe(false)

    // Expo
    expect(isDeadPushToken({ status: 'error', details: { error: 'DeviceNotRegistered' } })).toBe(true)
    expect(isDeadPushToken({ status: 'error', details: { error: 'MessageRateExceeded' } })).toBe(false)
    expect(isDeadPushToken({ status: 'ok', id: 'ticket-1' })).toBe(false)

    // Web Push
    expect(isDeadPushToken({ success: false, status: 404, expired: true })).toBe(true)
    expect(isDeadPushToken({ success: false, status: 410, expired: true })).toBe(true)
    expect(isDeadPushToken({ success: false, status: 500, expired: false })).toBe(false)
  })
})
