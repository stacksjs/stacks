import { describe, expect, test } from 'bun:test'

describe('communication module exports', () => {
  test('Communication class is exported', async () => {
    const mod = await import('../src/index')
    expect(mod.Communication).toBeDefined()
    expect(typeof mod.Communication).toBe('function')
  })

  test('SmsSDK class is exported', async () => {
    const mod = await import('../src/index')
    expect(mod.SmsSDK).toBeDefined()
    expect(typeof mod.SmsSDK).toBe('function')
  })

  test('communication singleton is exported', async () => {
    const mod = await import('../src/index')
    expect(mod.communication).toBeDefined()
    expect(mod.communication).toBeInstanceOf(mod.Communication)
  })

  test('notify convenience function is exported', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.notify).toBe('function')
  })

  test('sendEmail convenience function is exported', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.sendEmail).toBe('function')
  })

  test('sendSms convenience function is exported', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.sendSms).toBe('function')
  })

  test('default export is Communication class', async () => {
    const mod = await import('../src/index')
    expect(mod.default).toBe(mod.Communication)
  })
})

describe('Communication class', () => {
  test('constructor creates email and sms instances', async () => {
    const { Communication } = await import('../src/index')
    const comm = new Communication()
    expect(comm.email).toBeDefined()
    expect(comm.sms).toBeDefined()
  })

  test('constructor accepts region option', async () => {
    const { Communication } = await import('../src/index')
    const comm = new Communication({ region: 'eu-west-1' })
    expect(comm.email).toBeDefined()
    expect(comm.sms).toBeDefined()
  })
})

describe('SmsSDK', () => {
  test('can be instantiated', async () => {
    const { SmsSDK } = await import('../src/index')
    const sms = new SmsSDK()
    expect(sms).toBeDefined()
  })

  test('can be instantiated with options', async () => {
    const { SmsSDK } = await import('../src/index')
    const sms = new SmsSDK({ region: 'us-west-2', appId: 'test-app' })
    expect(sms).toBeDefined()
  })

  test('send returns error when PinpointClient unavailable', async () => {
    const { SmsSDK } = await import('../src/index')
    const sms = new SmsSDK()
    const result = await sms.send({ to: '+1234567890', body: 'test' })
    expect(result.success).toBe(false)
  })

  test('sendBulk processes multiple messages', async () => {
    const { SmsSDK } = await import('../src/index')
    const sms = new SmsSDK()
    const results = await sms.sendBulk([
      { to: '+1111111111', body: 'msg1' },
      { to: '+2222222222', body: 'msg2' },
    ])
    expect(Array.isArray(results)).toBe(true)
    expect(results.length).toBe(2)
  })

  test('sendTemplate delegates to send', async () => {
    const { SmsSDK } = await import('../src/index')
    const sms = new SmsSDK()
    const result = await sms.sendTemplate({
      to: '+1234567890',
      template: 'Hello {{name}}',
      data: { name: 'World' },
    })
    expect(result).toBeDefined()
    expect(typeof result.success).toBe('boolean')
  })
})

describe('Communication notify', () => {
  test('returns failure when user has no contact methods', async () => {
    const { Communication } = await import('../src/index')
    const comm = new Communication()
    const result = await comm.sendBestChannel({}, 'test message')
    expect(result.success).toBe(false)
    expect(result.results[0]!.error).toContain('No contact method')
  })

  test('notify respects quiet hours for non-high priority', async () => {
    const { Communication } = await import('../src/index')
    const comm = new Communication()

    // Set quiet hours that cover all day
    const user = {
      email: 'test@test.com',
      preferences: {
        channels: ['email' as const],
        quietHours: { start: '00:00', end: '23:59' },
      },
    }

    const result = await comm.notify(user, {
      message: 'test',
      channels: ['email'],
      priority: 'normal',
    })
    expect(result.success).toBe(false)
    expect(result.results[0]!.error).toContain('quiet hours')
  })

  test('supports IANA timezone quiet hours and onQuietHours: defer with exact deliverAt', async () => {
    const { Communication, calculateQuietHoursEnd, isWithinQuietHours } = await import('../src/index')
    const comm = new Communication()

    // 2026-06-01T03:30:00Z is 23:30 in America/New_York (EDT, UTC-4) -> inside 22:00-07:00 quiet hours
    const nyNight = new Date('2026-06-01T03:30:00Z')
    // 2026-06-01T15:30:00Z is 11:30 in America/New_York -> outside 22:00-07:00 quiet hours
    const nyDay = new Date('2026-06-01T15:30:00Z')

    const quietHours = { start: '22:00', end: '07:00', timezone: 'America/New_York' }
    expect(isWithinQuietHours(quietHours, nyNight)).toBe(true)
    expect(isWithinQuietHours(quietHours, nyDay)).toBe(false)

    // Expected end is 07:00 EDT = 11:00 UTC on 2026-06-01
    const end = calculateQuietHoursEnd(quietHours, nyNight)
    expect(end.toISOString()).toBe('2026-06-01T11:00:00.000Z')

    const deferredEvents: unknown[] = []
    const user = {
      email: 'ny@example.com',
      preferences: { channels: ['email' as const], quietHours },
    }

    const deferred = await comm.notify(user, {
      message: 'Morning digest',
      channels: ['email'],
      onQuietHours: 'defer',
      now: nyNight,
      onDefer: d => { deferredEvents.push(d) },
    })

    expect(deferred.success).toBe(true)
    expect(deferred.deferred).toBe(true)
    expect(deferred.deliverAt?.toISOString()).toBe('2026-06-01T11:00:00.000Z')
    expect(deferredEvents).toHaveLength(1)
    // When onDefer is provided, deferredQueue does not also retain a copy
    expect(comm.getDeferredNotifications()).toHaveLength(0)

    // Without onDefer, notifications are retained in bounded deferredQueue
    await comm.notify(user, {
      message: 'Queued locally',
      channels: ['email'],
      onQuietHours: 'defer',
      now: nyNight,
    })
    expect(comm.getDeferredNotifications()).toHaveLength(1)
    comm.clearDeferredNotifications()
    expect(comm.getDeferredNotifications()).toHaveLength(0)
  })

  test('routes SMS through @stacksjs/sms and Push through @stacksjs/push', async () => {
    const { Communication, PushSDK, SmsSDK } = await import('../src/index')
    const smsCalls: unknown[] = []
    const pushCalls: unknown[] = []

    const sms = new SmsSDK({
      sender: async (msg) => {
        smsCalls.push(msg)
        return { success: true, to: String(msg.to), provider: 'twilio', messageId: 'SM123', status: 'queued' }
      },
    })
    const push = new PushSDK({
      sender: async (to, notification, opts) => {
        pushCalls.push({ to, notification, opts })
        return { success: true, provider: opts?.driver ?? 'apns', messageId: 'apns-1', message: 'ok' }
      },
    })

    const comm = new Communication({ sms, push })
    const result = await comm.notify(
      { phone: '+14155550199', pushToken: 'a'.repeat(64), pushDriver: 'apns' },
      { subject: 'Alert', message: 'Order shipped', channels: ['sms', 'push'] },
    )

    expect(result.success).toBe(true)
    expect(result.results).toEqual([
      { channel: 'sms', success: true, messageId: 'SM123', status: 'queued', error: undefined },
      { channel: 'push', success: true, messageId: 'apns-1', error: undefined },
    ])
    expect(smsCalls).toHaveLength(1)
    expect(pushCalls).toHaveLength(1)
  })

  test('SmsSDK.sendBulk enforces bounded concurrency and preserves result ordering', async () => {
    const { SmsSDK } = await import('../src/index')
    let active = 0
    let maxActive = 0

    const sms = new SmsSDK({
      concurrency: 3,
      sender: async (msg) => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, 10))
        active--
        return { success: true, to: String(msg.to), provider: 'twilio', messageId: `id-${msg.body}` }
      },
    })

    const messages = Array.from({ length: 12 }, (_, i) => ({ to: `+14155550${String(i).padStart(3, '0')}`, body: String(i) }))
    const results = await sms.sendBulk(messages)

    expect(maxActive).toBeLessThanOrEqual(3)
    expect(maxActive).toBeGreaterThan(1)
    expect(results.map(r => r.messageId)).toEqual(messages.map(m => `id-${m.body}`))
  })
})
