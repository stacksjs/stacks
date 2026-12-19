import { describe, expect, setSystemTime, test } from 'bun:test'
import {
  calculateQuietHoursEnd,
  Communication,
  isWithinQuietHours,
  PushSDK,
  SmsSDK,
} from '../src/index'

describe('@stacksjs/communication deep edge cases', () => {
  test('SmsSDK.renderTemplate prevents double-interpolation template injection and prototype lookups', async () => {
    const sentBodies: string[] = []
    const sms = new SmsSDK({
      sender: async (msg) => {
        sentBodies.push(msg.body)
        return { success: true, to: String(msg.to), provider: 'twilio', messageId: 'ok' }
      },
    })

    await sms.sendTemplate({
      to: '+14155550100',
      template: 'Hi {{ name }}, your OTP is {{ otp }}. Unknown: {{ missing }}, Proto: {{ toString }} {{ constructor }}',
      data: {
        name: '{{ otp }}',
        otp: '987654',
      },
    })

    expect(sentBodies[0]).toBe('Hi {{ otp }}, your OTP is 987654. Unknown: {{ missing }}, Proto: {{ toString }} {{ constructor }}')
  })

  test('SmsSDK.renderTemplate handles regex metacharacters in keys and $ replacement tokens in values', async () => {
    const sentBodies: string[] = []
    const sms = new SmsSDK({
      sender: async (msg) => {
        sentBodies.push(msg.body)
        return { success: true, to: String(msg.to), provider: 'twilio', messageId: 'ok' }
      },
    })

    await sms.sendTemplate({
      to: '+14155550100',
      template: 'Price for {{ user.name }} is {{ total$amount }}',
      data: {
        'user.name': 'Alice $& $1',
        'total$amount': '$$100.00',
      },
    })

    expect(sentBodies[0]).toBe('Price for Alice $& $1 is $$100.00')
  })

  test('SmsSDK.sendBulk and Communication.notifyBulk handle NaN, 0, negative, and Infinity concurrency and empty inputs', async () => {
    const seen: string[] = []
    const sms = new SmsSDK({
      concurrency: Number.NaN,
      sender: async (msg) => {
        seen.push(msg.body)
        return { success: true, to: String(msg.to), provider: 'twilio', messageId: msg.body }
      },
    })

    expect(await sms.sendBulk([])).toEqual([])

    const msgs = [
      { to: '+10000000001', body: 'a' },
      { to: '+10000000002', body: 'b' },
      { to: '+10000000003', body: 'c' },
    ]

    const nanRes = await sms.sendBulk(msgs, { concurrency: Number.NaN })
    expect(nanRes.map(r => r.messageId)).toEqual(['a', 'b', 'c'])

    const zeroRes = await sms.sendBulk(msgs, { concurrency: 0 })
    expect(zeroRes.map(r => r.messageId)).toEqual(['a', 'b', 'c'])

    const negRes = await sms.sendBulk(msgs, { concurrency: -5 })
    expect(negRes.map(r => r.messageId)).toEqual(['a', 'b', 'c'])

    const infRes = await sms.sendBulk(msgs, { concurrency: Number.POSITIVE_INFINITY })
    expect(infRes.map(r => r.messageId)).toEqual(['a', 'b', 'c'])
    expect(seen).toHaveLength(12)

    const comm = new Communication({ sms })
    const bulkRes = await comm.notifyBulk(
      [{ user: { phone: '+10000000001' }, options: { message: 'hello', channels: ['sms'] } }],
      { concurrency: Number.NaN },
    )
    expect(bulkRes).toHaveLength(1)
    expect(bulkRes[0]?.success).toBe(true)
  })

  test('quiet hours validation rejects malformed and out-of-range times', () => {
    expect(() => isWithinQuietHours({ start: '24:00', end: '07:00', timezone: 'UTC' })).toThrow(RangeError)
    expect(() => isWithinQuietHours({ start: '22:60', end: '07:00', timezone: 'UTC' })).toThrow(RangeError)
    expect(() => isWithinQuietHours({ start: 'invalid', end: '07:00', timezone: 'UTC' })).toThrow(TypeError)
    expect(() => isWithinQuietHours({ start: '-1:00', end: '07:00', timezone: 'UTC' })).toThrow(TypeError)
    expect(() => isWithinQuietHours({ start: '22:00', end: '7:0', timezone: 'UTC' })).toThrow(TypeError)
  })

  test('quiet hours handles same-day windows, overnight windows, exact boundaries, and DST transitions', () => {
    // Same-day quiet window: half-open [09:00, 17:00) UTC so 17:00 is outside quiet hours
    const sameDay = { start: '09:00', end: '17:00', timezone: 'UTC' }
    expect(isWithinQuietHours(sameDay, new Date('2026-06-01T08:59:00Z'))).toBe(false)
    expect(isWithinQuietHours(sameDay, new Date('2026-06-01T09:00:00Z'))).toBe(true)
    expect(isWithinQuietHours(sameDay, new Date('2026-06-01T16:59:00Z'))).toBe(true)
    expect(isWithinQuietHours(sameDay, new Date('2026-06-01T17:00:00Z'))).toBe(false)
    expect(isWithinQuietHours(sameDay, new Date('2026-06-01T17:01:00Z'))).toBe(false)

    // Spring-forward DST in America/New_York: 2026-03-08 02:00 EST -> 03:00 EDT
    // 2026-03-08T04:30:00Z is 23:30 EST on Mar 7. End at 07:00 EDT is 2026-03-08T11:00:00Z (not 12:00Z!)
    const nyDst = { start: '22:00', end: '07:00', timezone: 'America/New_York' }
    const beforeSpringForward = new Date('2026-03-08T04:30:00Z')
    expect(isWithinQuietHours(nyDst, beforeSpringForward)).toBe(true)
    const endAfterDst = calculateQuietHoursEnd(nyDst, beforeSpringForward)
    expect(endAfterDst.toISOString()).toBe('2026-03-08T11:00:00.000Z')
    expect(endAfterDst.getTime()).toBeGreaterThan(beforeSpringForward.getTime())
  })

  test('Communication.notify escapes HTML in email body and bypasses quiet hours for high priority', async () => {
    const emailCalls: Array<{ html?: string, text?: string, subject?: string }> = []
    const mockEmail = {
      send: async (msg: { html?: string, text?: string, subject?: string }) => {
        emailCalls.push(msg)
        return { success: true, messageId: 'em-1' }
      },
    }
    const comm = new Communication({ email: mockEmail as any })

    const res = await comm.notify(
      {
        email: 'alice@example.com',
        preferences: {
          quietHours: { start: '00:00', end: '23:59', timezone: 'UTC' },
        },
      },
      {
        message: `<script>alert("xss'&")</script>`,
        channels: ['email'],
        priority: 'high',
      },
    )

    expect(res.success).toBe(true)
    expect(emailCalls).toHaveLength(1)
    expect(emailCalls[0]?.html).toBe('<p>&lt;script&gt;alert(&quot;xss&#39;&amp;&quot;)&lt;/script&gt;</p>')
    expect(emailCalls[0]?.text).toBe(`<script>alert("xss'&")</script>`)
    expect(emailCalls[0]?.subject).toBe('Notification')
  })

  test('Communication.sendBestChannel treats empty pushToken array as no contact method and falls back on channel failure', async () => {
    const comm = new Communication()
    const emptyPush = await comm.sendBestChannel({ pushToken: [] }, 'hello')
    expect(emptyPush.success).toBe(false)
    expect(emptyPush.results[0]?.error).toContain('No contact method')

    const mockEmail = {
      send: async () => ({ success: false, error: 'SMTP down' }),
    }
    const sms = new SmsSDK({
      sender: async msg => ({ success: true, to: String(msg.to), provider: 'twilio', messageId: 'sms-fallback' }),
    })
    const push = new PushSDK({
      sender: async () => {
        throw new Error('push exploded')
      },
    })
    const fallbackComm = new Communication({ email: mockEmail as any, sms, push })

    const res = await fallbackComm.sendBestChannel(
      { email: 'a@b.com', pushToken: 'tok-1', phone: '+14155550199' },
      'Fallback works',
    )
    expect(res.success).toBe(true)
    expect(res.results[0]?.channel).toBe('sms')
    expect(res.results[0]?.messageId).toBe('sms-fallback')
  })
})

test('high priority still requires an explicit SMS compliance bypass for both SMS and phone', async () => {
  const bypasses: boolean[] = []
  const sms = new SmsSDK({
    sender: async (msg) => {
      bypasses.push(Boolean(msg.bypassCompliance))
      return { success: true, provider: 'twilio', to: String(msg.to) }
    },
  })
  const comm = new Communication({ sms })
  for (const channel of ['sms', 'phone'] as const) {
    for (const bypassSmsCompliance of [undefined, false, true])
      await comm.notify({ phone: '+14155550100' }, { message: 'Alert', priority: 'high', channels: [channel], bypassSmsCompliance })
  }
  expect(bypasses).toEqual([false, false, true, false, false, true])
})

const night = new Date('2026-01-01T23:00:00Z')
const preferences = { quietHours: { start: '22:00', end: '07:00', timezone: 'UTC' } }

test('queued notifications keep their original recipient, payload and delivery time', async () => {
  const comm = new Communication()
  const user = { pushTokens: ['original'], preferences }
  const data = { order: { id: 1 } }
  const result = await comm.notify(user, { message: 'Ready', channels: ['push'], data, now: night, onQuietHours: 'defer' })
  user.pushTokens[0] = 'different'
  data.order.id = 2
  result.deliverAt?.setTime(0)

  const [saved] = comm.getDeferredNotifications()
  expect(saved?.user.pushTokens).toEqual(['original'])
  expect(saved?.options.data).toEqual({ order: { id: 1 } })
  expect(saved?.deliverAt.toISOString()).toBe('2026-01-02T07:00:00.000Z')
})

test('notifyBulk returns a failure in place and continues after a scheduler rejects an item', async () => {
  const comm = new Communication()
  const user = { phone: '+14155550100', preferences }
  const options = { message: 'Digest', channels: ['sms' as const], now: night, onQuietHours: 'defer' as const }
  const results = await comm.notifyBulk([
    { user, options: { ...options, onDefer: async () => { throw new Error('Queue unavailable') } } },
    { user, options },
  ], { concurrency: 1 })

  expect(results.map(result => result.success)).toEqual([false, true])
  expect(results[0]?.results[0]?.error).toBe('Queue unavailable')
  expect(comm.getDeferredNotifications()).toHaveLength(1)
})

test('replaying a deferred notification uses the delivery clock instead of the original quiet hour', async () => {
  const sms = new SmsSDK({
    sender: async msg => ({ success: true, provider: 'twilio', to: String(msg.to), messageId: 'delivered' }),
  })
  const comm = new Communication({ sms })
  await comm.notify({ phone: '+14155550100', preferences }, { message: 'Ready', channels: ['sms'], now: night, onQuietHours: 'defer' })
  const [item] = comm.getDeferredNotifications()
  try {
    setSystemTime(item!.deliverAt)
    const result = await comm.notify(item!.user, item!.options)
    expect(result.results[0]?.messageId).toBe('delivered')
  }
  finally {
    setSystemTime()
  }
})

test('quiet hours end at the first valid minute when the clock skips the end time', () => {
  const hours = { start: '22:00', end: '02:30', timezone: 'America/New_York' }
  const delivery = calculateQuietHoursEnd(hours, new Date('2026-03-08T06:55:15Z'))
  expect(delivery.toISOString()).toBe('2026-03-08T07:00:00.000Z')
  expect(isWithinQuietHours(hours, delivery)).toBe(false)
})

test('quiet hours without a timezone use UTC regardless of server location', () => {
  const original = process.env.TZ
  try {
    process.env.TZ = 'America/Los_Angeles'
    const hours = { start: '22:00', end: '07:00' }
    expect(isWithinQuietHours(hours, night)).toBe(true)
    expect(calculateQuietHoursEnd(hours, night).toISOString()).toBe('2026-01-02T07:00:00.000Z')
  }
  finally {
    if (original === undefined)
      delete process.env.TZ
    else
      process.env.TZ = original
  }
})

test('notify defers only reachable channels permitted by recipient preferences', async () => {
  const comm = new Communication()
  const user = { phone: '+14155550100', preferences: { ...preferences, channels: ['push' as const] } }
  const result = await comm.notify(user, { channels: ['sms', 'push'], message: 'News', now: night, onQuietHours: 'defer' })
  expect(result.success).toBe(false)
  expect(comm.getDeferredNotifications()).toHaveLength(0)
})

test('merging channel lists cannot send the same SMS twice', async () => {
  const sent: string[] = []
  const sms = new SmsSDK({
    sender: async (msg) => {
      sent.push(msg.body)
      return { success: true, provider: 'twilio', to: String(msg.to) }
    },
  })
  await new Communication({ sms }).notify({ phone: '+14155550100' }, { channels: ['sms', 'sms'], message: 'News' })
  expect(sent).toEqual(['News'])
})

test('reading and clearing the deferred queue leaves independent snapshots', async () => {
  const comm = new Communication()
  await comm.notify({ phone: '+14155550100', preferences }, { channels: ['sms'], message: 'Digest', now: night, onQuietHours: 'defer' })
  const pending = comm.getDeferredNotifications()
  pending[0]!.options.channels.length = 0
  expect(comm.getDeferredNotifications()[0]?.options.channels).toEqual(['sms'])
  comm.clearDeferredNotifications()
  expect(pending).toHaveLength(1)
})

test('unset per-call driver keeps the recipient push provider ahead of the SDK default', async () => {
  const push = new PushSDK({
    driver: 'expo',
    sender: async (to, notification, options) => ({
      success: true, provider: options?.driver ?? 'expo', message: String(notification.body), messageId: options?.driver + '-' + String(to),
    }),
  })
  const result = await new Communication({ push }).notify(
    { pushToken: 'token', pushDriver: 'fcm' },
    { channels: ['push'], message: 'Digest', push: { driver: undefined } },
  )
  expect(result.results[0]?.messageId).toBe('fcm-token')
})

test('phone fallback reports the SMS result without a spurious error on success', async () => {
  const sms = new SmsSDK({
    sender: async msg => ({ success: true, provider: 'twilio', to: String(msg.to), status: 'queued' }),
  })
  const result = await new Communication({ sms }).notify({ phone: '+14155550100' }, { message: 'Alert', channels: ['phone'] })
  expect(result.results[0]?.status).toBe('queued')
  expect(result.results[0]?.error).toBeUndefined()
})
