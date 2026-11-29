import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import http2 from 'node:http2'
import { buildLiveActivityPayload, configure, craftActivityState, isUnregistered, resetConfiguration, sendLiveActivity } from '../src/drivers/apns'
import { isUnregisteredApplePush, sendLiveActivity as sendFromIndex } from '../src/index'

const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const activityToken = 'ab'.repeat(80)

/** A stand-in for Apple: answers each request and keeps what it was sent. */
async function apple(answer: (path: string) => { status: number, reason?: string }) {
  const requests: Array<{ headers: Record<string, unknown>, body: any }> = []
  const server = http2.createServer()
  server.on('stream', (stream, headers) => {
    let body = ''
    stream.setEncoding('utf8')
    stream.on('data', chunk => { body += chunk })
    stream.on('end', () => {
      requests.push({ headers, body: JSON.parse(body) })
      const { status, reason } = answer(String(headers[':path']))
      stream.respond({ ':status': status, ...(status === 200 ? { 'apns-id': 'accepted-activity-id' } : {}) })
      stream.end(reason ? JSON.stringify({ reason }) : undefined)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const connect = http2.connect
  const origins: string[] = []
  const mock = spyOn(http2, 'connect').mockImplementation(((origin: string) => { origins.push(origin); return connect(`http://127.0.0.1:${port}`) }) as never)
  return { requests, origins, close: async () => { mock.mockRestore(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}

afterEach(() => resetConfiguration())

describe('Live Activity updates through APNs', () => {
  it('builds the ActivityKit envelope: whole seconds outside, the state untouched inside', () => {
    const state = { status: 'Heading your way', timerEndsAt: 1764446400123, steps: 5, step: 4 }
    const payload = JSON.parse(buildLiveActivityPayload({
      event: 'update',
      contentState: state,
      timestamp: new Date('2026-11-29T20:00:00.900Z'),
      staleDate: new Date('2026-11-29T21:00:00Z'),
      relevanceScore: 100,
      alert: { title: 'Lupes Burritos', body: 'Your courier is here.', sound: 'default' },
    }))
    expect(payload).toEqual({ aps: {
      'timestamp': 1795982400,
      'event': 'update',
      'content-state': state,
      'stale-date': 1795986000,
      'relevance-score': 100,
      'alert': { title: 'Lupes Burritos', body: 'Your courier is here.' },
      'sound': 'default',
    } })
  })

  it('stamps an update with now, and ends an activity with a time to leave the Lock Screen', () => {
    const update = JSON.parse(buildLiveActivityPayload({ event: 'update', contentState: { status: 'x' } }, 1795982400))
    expect(update.aps).toEqual({ 'timestamp': 1795982400, 'event': 'update', 'content-state': { status: 'x' } })
    const end = JSON.parse(buildLiveActivityPayload({ event: 'end', contentState: { status: 'Delivered' }, timestamp: 1795982500, dismissalDate: 1795982800 }))
    expect(end.aps).toMatchObject({ 'event': 'end', 'timestamp': 1795982500, 'dismissal-date': 1795982800 })
  })

  it('refuses what ActivityKit would silently drop', () => {
    expect(() => buildLiveActivityPayload({ event: 'pause' as never, contentState: {} })).toThrow('an update or an end')
    expect(() => buildLiveActivityPayload({ event: 'update', contentState: null as never })).toThrow('whole content state')
    expect(() => buildLiveActivityPayload({ event: 'update', contentState: [] as never })).toThrow('whole content state')
    expect(() => buildLiveActivityPayload({ event: 'update', contentState: {}, staleDate: new Date('nope') })).toThrow('valid Date')
    expect(() => buildLiveActivityPayload({ event: 'update', contentState: { status: '😀'.repeat(1100) } })).toThrow('4096 bytes')
  })

  it('completes a Craft state: required fields filled, nothing null, two actions at most', () => {
    expect(craftActivityState({
      status: 'Preparing your order',
      detail: 'Arrives 12:09-12:36 PM',
      steps: 5,
      step: 2,
      stepProgress: 0.5,
      trailingText: '49-76 min',
      staleStatus: undefined,
      heartRate: null as never,
      actions: [{ label: 'View order', deepLink: 'app://o/1' }, { label: 'Instructions', deepLink: 'app://o/1?edit' }, { label: 'Third', deepLink: 'app://x' }],
    })).toEqual({
      status: 'Preparing your order',
      detail: 'Arrives 12:09-12:36 PM',
      distanceMeters: 0,
      durationSeconds: 0,
      progress: 0,
      showsDistance: false,
      steps: 5,
      step: 2,
      stepProgress: 0.5,
      trailingText: '49-76 min',
      actions: [{ label: 'View order', deepLink: 'app://o/1' }, { label: 'Instructions', deepLink: 'app://o/1?edit' }],
    })
    // A session with a real distance keeps it, and keeps showing it.
    expect(craftActivityState({ status: 'Recording', distanceMeters: 1609, durationSeconds: 480, progress: 0.4 })).toEqual({ status: 'Recording', distanceMeters: 1609, durationSeconds: 480, progress: 0.4 })
    expect(() => craftActivityState({ status: ' ' })).toThrow('needs a status')
  })

  it('carries an arriving accent and a delivered rating prompt through as Craft reads them', () => {
    expect(craftActivityState({ status: 'Almost here!', detailAccent: 'On-time', detailAccentTone: 'positive', detail: 'Arriving now', steps: 5, step: 5 }))
      .toMatchObject({ status: 'Almost here!', detailAccent: 'On-time', detailAccentTone: 'positive', detail: 'Arriving now', steps: 5, step: 5 })
    expect(craftActivityState({ status: 'Order delivered at 12:27 PM', detail: 'Tap to rate', rating: { max: 5 } }))
      .toMatchObject({ status: 'Order delivered at 12:27 PM', rating: { max: 5 }, distanceMeters: 0, durationSeconds: 0, progress: 0 })
  })

  it('needs an activity token and credentials before it opens a connection', async () => {
    const connect = spyOn(http2, 'connect')
    try {
      expect(await sendLiveActivity('firebase-token', { event: 'update', contentState: { status: 'x' } })).toMatchObject({ success: false, message: 'A valid Live Activity push token is required' })
      expect(await sendLiveActivity([], { event: 'update', contentState: { status: 'x' } })).toMatchObject({ success: false })
      expect(await sendLiveActivity(`${'a'.repeat(64)}f`, { event: 'update', contentState: { status: 'x' } })).toMatchObject({ success: false })
      expect(await sendLiveActivity(activityToken, { event: 'update', contentState: { status: 'x' } }, { teamId: 'TEAM123456' })).toMatchObject({ success: false, message: 'APNs requires teamId, keyId, privateKey and topic' })
      expect(connect).not.toHaveBeenCalled()
    }
    finally { connect.mockRestore() }
  })

  it('sends the liveactivity push type to the bundle\'s Live Activity topic, with the alert key and environment', async () => {
    const fake = await apple(() => ({ status: 200 }))
    configure({ teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey, topic: 'org.example.app' })
    try {
      const result = await sendFromIndex(activityToken, { event: 'update', contentState: craftActivityState({ status: 'Heading your way', steps: 5, step: 4 }), timestamp: 1795982400 })
      expect(result).toMatchObject({ success: true, provider: 'apns', message: 'Apple accepted 1/1 Live Activity updates', messageId: 'accepted-activity-id' })
      expect(fake.origins).toEqual(['https://api.push.apple.com'])
      expect(fake.requests[0]!.headers).toMatchObject({
        ':method': 'POST',
        ':path': `/3/device/${activityToken}`,
        'apns-topic': 'org.example.app.push-type.liveactivity',
        'apns-push-type': 'liveactivity',
        'apns-priority': '10',
      })
      expect(String(fake.requests[0]!.headers.authorization)).toStartWith('bearer ')
      expect(fake.requests[0]!.body.aps).toEqual({ 'timestamp': 1795982400, 'event': 'update', 'content-state': { status: 'Heading your way', distanceMeters: 0, durationSeconds: 0, progress: 0, showsDistance: false, steps: 5, step: 4 } })

      // A quiet update is priority 5, a full topic is not suffixed twice, and sandbox is per send.
      await sendLiveActivity(activityToken, { event: 'update', contentState: { status: 'x' }, priority: 'normal' }, { topic: 'org.other.app.push-type.liveactivity', sandbox: true })
      expect(fake.requests[1]!.headers).toMatchObject({ 'apns-topic': 'org.other.app.push-type.liveactivity', 'apns-priority': '5' })
      expect(fake.origins[1]).toBe('https://api.sandbox.push.apple.com')
    }
    finally { await fake.close() }
  })

  it('answers per token, and names the ones whose activity is gone', async () => {
    const gone = 'cd'.repeat(80)
    const bad = 'ef'.repeat(80)
    const fake = await apple(path => path.includes(gone) ? { status: 410, reason: 'Unregistered' } : path.includes(bad) ? { status: 400, reason: 'BadDeviceToken' } : { status: 200 })
    configure({ teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey, topic: 'org.example.app' })
    try {
      const result = await sendLiveActivity([activityToken, gone, bad], { event: 'end', contentState: { status: 'Delivered' }, dismissalDate: 1795982800 })
      const results = result.data!.results as Array<{ success: boolean, status: number, reason?: string }>
      expect(result.success).toBe(false)
      expect(result.message).toBe('Apple accepted 1/3 Live Activity updates')
      expect(results.map(isUnregistered)).toEqual([false, true, true])
      expect(isUnregisteredApplePush({ status: 429, reason: 'TooManyRequests' })).toBe(false)
      expect(isUnregisteredApplePush({ status: 403, reason: 'ExpiredProviderToken' })).toBe(false)
      expect(fake.requests.every(request => request.body.aps.event === 'end')).toBe(true)
    }
    finally { await fake.close() }
  })
})
