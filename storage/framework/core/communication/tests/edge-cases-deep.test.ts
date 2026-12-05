import { describe, expect, test } from 'bun:test'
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
