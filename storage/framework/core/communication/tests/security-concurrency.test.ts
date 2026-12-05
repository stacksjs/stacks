import { describe, expect, test } from 'bun:test'
import { calculateQuietHoursEnd, Communication, isWithinQuietHours } from '../src/index'

describe('communication security & concurrency: quiet-hours deferral loop & bounded deferredQueue', () => {
  test('half-open [start, end) quiet hours prevents infinite deferral loop at deliverAt', async () => {
    const quietHours = { start: '22:00', end: '07:00', timezone: 'UTC' }
    const midnight = new Date('2026-06-01T00:30:00Z')
    expect(isWithinQuietHours(quietHours, midnight)).toBe(true)

    const end = calculateQuietHoursEnd(quietHours, midnight)
    expect(end.toISOString()).toBe('2026-06-01T07:00:00.000Z')
    // Re-evaluating at exact deliverAt MUST be outside quiet hours (no infinite loop!)
    expect(isWithinQuietHours(quietHours, end)).toBe(false)

    // Same-day window: end boundary is also excluded
    const daytime = { start: '12:00', end: '14:00', timezone: 'UTC' }
    expect(isWithinQuietHours(daytime, new Date('2026-06-01T12:00:00Z'))).toBe(true)
    expect(isWithinQuietHours(daytime, new Date('2026-06-01T13:59:00Z'))).toBe(true)
    expect(isWithinQuietHours(daytime, new Date('2026-06-01T14:00:00Z'))).toBe(false)

    // Re-attempting notify() at deliverAt actually delivers instead of deferring again
    const sent: string[] = []
    const comm = new Communication({
      email: {
        send: async (msg: { text?: string }) => {
          sent.push(msg.text ?? '')
          return { success: true, messageId: 'm1' }
        },
      } as any,
    })

    const user = {
      email: 'alice@example.com',
      preferences: { channels: ['email' as const], quietHours },
    }
    const first = await comm.notify(user, {
      message: 'Hello morning',
      channels: ['email'],
      onQuietHours: 'defer',
      now: midnight,
    })
    expect(first.deferred).toBe(true)
    expect(sent).toHaveLength(0)

    const second = await comm.notify(user, {
      message: 'Hello morning',
      channels: ['email'],
      onQuietHours: 'defer',
      now: first.deliverAt!,
    })
    expect(second.deferred).toBeUndefined()
    expect(second.success).toBe(true)
    expect(sent).toEqual(['Hello morning'])
  })

  test('deferredQueue is bounded (default 1,000, configurable) and skipped when onDefer is provided', async () => {
    const comm = new Communication({ maxDeferredQueueSize: 3 })
    const user = {
      email: 'bob@example.com',
      preferences: {
        channels: ['email' as const],
        quietHours: { start: '22:00', end: '07:00', timezone: 'UTC' },
      },
    }
    const night = new Date('2026-06-01T23:00:00Z')

    // With onDefer, nothing accumulates in deferredQueue
    let hookCalls = 0
    for (let i = 0; i < 5; i++) {
      await comm.notify(user, {
        message: `hook-${i}`,
        channels: ['email'],
        onQuietHours: 'defer',
        now: night,
        onDefer: () => { hookCalls++ },
      })
    }
    expect(hookCalls).toBe(5)
    expect(comm.getDeferredNotifications()).toHaveLength(0)

    // Without onDefer, queue is capped at maxDeferredQueueSize (3)
    for (let i = 0; i < 6; i++) {
      await comm.notify(user, {
        message: `msg-${i}`,
        channels: ['email'],
        onQuietHours: 'defer',
        now: night,
      })
    }
    expect(comm.getDeferredNotifications()).toHaveLength(3)
    expect(comm.getDeferredNotifications().map(d => d.options.message)).toEqual(['msg-3', 'msg-4', 'msg-5'])
  })
})
