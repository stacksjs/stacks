import type { QueuedNotificationDispatch, QuietHours } from '../src/index'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  advanceSequence,
  ensureSuccessfulNotificationResults,
  isQuietTime,
  nextSendableTime,
  Notification,
  notify,
  notifyLater,
  notifyQueue,
  resolveRecipientLocale,
  restoreNotifications,
  sequenceTimeline,
  setNotificationQueueDispatcher,
} from '../src/index'

afterEach(() => {
  restoreNotifications()
  setNotificationQueueDispatcher(undefined)
})

describe('@stacksjs/notifications deep edge cases — sequence quiet hours & DST transitions', () => {
  test('isQuietTime & nextSendableTime handle overnight, same-day, zero-width, invalid clocks, and DST transitions', () => {
    expect(isQuietTime(new Date('2026-06-01T02:00:00Z'), null)).toBe(false)
    expect(isQuietTime(new Date('2026-06-01T02:00:00Z'), undefined)).toBe(false)
    expect(isQuietTime(new Date('2026-06-01T02:00:00Z'), { start: '21:00', end: '21:00', timeZone: 'UTC' })).toBe(false)

    // Invalid HH:mm formats rejected
    expect(() => isQuietTime(new Date(), { start: '24:00', end: '08:00', timeZone: 'UTC' })).toThrow(RangeError)
    expect(() => isQuietTime(new Date(), { start: '9:00', end: '08:00', timeZone: 'UTC' })).toThrow(RangeError)
    expect(() => isQuietTime(new Date(), { start: '21:00', end: '08:60', timeZone: 'UTC' })).toThrow(RangeError)

    // Overnight window exact boundaries in UTC (21:00 inclusive, 08:00 exclusive)
    const utcNight: QuietHours = { start: '21:00', end: '08:00', timeZone: 'UTC' }
    expect(isQuietTime(new Date('2026-06-01T20:59:59Z'), utcNight)).toBe(false)
    expect(isQuietTime(new Date('2026-06-01T21:00:00Z'), utcNight)).toBe(true)
    expect(isQuietTime(new Date('2026-06-02T07:59:59Z'), utcNight)).toBe(true)
    expect(isQuietTime(new Date('2026-06-02T08:00:00Z'), utcNight)).toBe(false)

    // Evening overnight advances to next morning; post-midnight advances to same morning
    expect(nextSendableTime(new Date('2026-06-01T22:30:00Z'), utcNight).toISOString()).toBe('2026-06-02T08:00:00.000Z')
    expect(nextSendableTime(new Date('2026-06-02T02:15:00Z'), utcNight).toISOString()).toBe('2026-06-02T08:00:00.000Z')

    // Non-quiet returns identical instant
    const daytime = new Date('2026-06-01T14:00:00Z')
    expect(nextSendableTime(daytime, utcNight)).toBe(daytime)

    // Same-day quiet window (12:00..14:00)
    const siesta: QuietHours = { start: '12:00', end: '14:00', timeZone: 'Europe/Berlin' }
    // 2026-07-01T10:30Z is 12:30 CEST (quiet) -> ends 14:00 CEST = 12:00Z
    expect(isQuietTime(new Date('2026-07-01T10:30:00Z'), siesta)).toBe(true)
    expect(nextSendableTime(new Date('2026-07-01T10:30:00Z'), siesta).toISOString()).toBe('2026-07-01T12:00:00.000Z')

    // DST spring-forward gap: America/New_York springs 02:00 -> 03:00 on 2026-03-08.
    // Quiet window 22:00..02:30 has a nonexistent end wall-clock; nextSendableTime resolves to first non-quiet minute (03:00 EDT = 07:00Z)
    const springGap: QuietHours = { start: '22:00', end: '02:30', timeZone: 'America/New_York' }
    const duringSpringNight = new Date('2026-03-08T06:30:00Z') // 01:30 EST
    expect(isQuietTime(duringSpringNight, springGap)).toBe(true)
    const afterSpring = nextSendableTime(duringSpringNight, springGap)
    expect(afterSpring.getTime()).toBeGreaterThan(duringSpringNight.getTime())
    expect(isQuietTime(afterSpring, springGap)).toBe(false)

    // DST fall-back fold: America/New_York repeats 01:00..02:00 on 2026-11-01.
    const fallFold: QuietHours = { start: '23:00', end: '01:30', timeZone: 'America/New_York' }
    const duringFallFold = new Date('2026-11-01T05:15:00Z') // 01:15 EDT (first 1am)
    expect(isQuietTime(duringFallFold, fallFold)).toBe(true)
    const afterFall = nextSendableTime(duringFallFold, fallFold)
    expect(afterFall.getTime()).toBeGreaterThan(duringFallFold.getTime())
    expect(isQuietTime(afterFall, fallFold)).toBe(false)
  })

  test('advanceSequence & sequenceTimeline handle zero waits, negative indices, respectsQuietHours bypass, and full journeys', () => {
    const steps = [
      { type: 'task', label: 'log crm' },
      { type: 'wait', minutes: 0 }, // zero-minute wait passes straight through
      { type: 'email', label: 'welcome' },
      { type: 'wait', minutes: 60 },
      { type: 'sms', label: 'follow-up' },
    ] as const

    expect(() => advanceSequence(steps, -1, new Date())).toThrow(RangeError)
    expect(() => advanceSequence(steps, 1.5, new Date())).toThrow(RangeError)
    expect(() => advanceSequence([{ type: 'wait', minutes: -5 }], 0, new Date())).toThrow(RangeError)
    expect(advanceSequence(steps, 99, new Date())).toEqual({ run: [], next: null })

    const quiet: QuietHours = { start: '21:00', end: '08:00', timeZone: 'UTC' }
    const startAt23 = new Date('2026-06-01T23:00:00Z')

    // Staff task ignores quiet hours and runs immediately at 23:00, while email holds until 08:00 next morning
    const firstTick = advanceSequence(steps, 0, startAt23, {
      quietHours: quiet,
      respectsQuietHours: step => step.type !== 'task' && step.type !== 'wait',
    })
    expect(firstTick.run.map(r => r.step.type)).toEqual(['task'])
    expect(firstTick.next).toEqual({ index: 2, at: new Date('2026-06-02T08:00:00Z') })

    // Full timeline: task @ 23:00, email @ 08:00, sms @ 09:00
    const timeline = sequenceTimeline(steps, startAt23, {
      quietHours: quiet,
      respectsQuietHours: step => step.type !== 'task' && step.type !== 'wait',
    })
    expect(timeline.map(t => ({ type: t.step.type, at: t.at.toISOString() }))).toEqual([
      { type: 'task', at: '2026-06-01T23:00:00.000Z' },
      { type: 'email', at: '2026-06-02T08:00:00.000Z' },
      { type: 'sms', at: '2026-06-02T09:00:00.000Z' },
    ])
  })
})

describe('@stacksjs/notifications deep edge cases — channel deduplication, queueing, locale & assertions', () => {
  test('notify & notifyQueue deduplicate duplicate channels and resolve recipient locale precedence', async () => {
    Notification.fake()

    // Duplicate channels collapse while preserving first-seen order
    const res = await notify(
      { id: 7, email: 'u@example.com', phone: '+14155551234', locale: 'de', preferredLocale: async () => 'fr' },
      { subject: 'Order', body: 'Shipped' },
      ['email', 'sms', 'email', 'database', 'sms'],
    )
    expect(res).toEqual([
      { channel: 'email', success: true },
      { channel: 'sms', success: true },
      { channel: 'database', success: true },
    ])
    Notification.assertSentToTimes({ id: 7 }, 1)
    const recorded = Notification.sentNotifications()
    expect(recorded[0]!.channels).toEqual(['email', 'sms', 'database'])
    expect(recorded[0]!.payload.locale).toBe('fr') // preferredLocale beats recipient.locale

    // Explicit payload.locale takes precedence over preferredLocale
    const explicit = await resolveRecipientLocale(
      { locale: 'de', preferredLocale: () => 'fr' },
      { body: 'hi', locale: 'es' },
    )
    expect(explicit.locale).toBe('es')

    // Whitespace-only preferredLocale falls back to recipient.locale
    const fallback = await resolveRecipientLocale(
      { locale: '  ja  ', preferredLocale: () => '   ' },
      { body: 'hi', locale: '  ' },
    )
    expect(fallback.locale).toBe('ja')
  })

  test('notifyQueue & notifyLater group deduplicated channels per viaQueues and honor immediate override', async () => {
    const dispatched: QueuedNotificationDispatch[] = []
    setNotificationQueueDispatcher(async (entry) => {
      dispatched.push(entry)
    })

    const results = await notifyLater(
      120,
      { email: 'a@x.com', phone: '+14155551234', userId: 4 },
      {
        body: 'Queued body',
        viaQueues: () => ({ email: 'mail-q', sms: 'sms-q' }),
      },
      ['email', 'email', 'sms', 'database', 'sms'],
      { queue: 'default-q', connection: 'redis' },
    )

    expect(results).toHaveLength(3)
    expect(results.every(r => r.success)).toBe(true)
    expect(dispatched).toHaveLength(3)
    expect(dispatched.map(d => [d.queue, d.channels, d.delay, d.connection])).toEqual([
      ['mail-q', ['email'], 120, 'redis'],
      ['sms-q', ['sms'], 120, 'redis'],
      ['default-q', ['database'], 120, 'redis'],
    ])

    // shouldQueue: true dispatches to queue unless options.immediate: true
    dispatched.length = 0
    await notify({ email: 'a@x.com' }, { body: 'auto-queue', shouldQueue: true }, ['email', 'email'])
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]!.channels).toEqual(['email'])

    // options.immediate bypasses queue and hits Notification.fake() sync path
    Notification.fake()
    await notify({ email: 'a@x.com' }, { body: 'sync-now', shouldQueue: true }, ['email'], { immediate: true })
    expect(Notification.sentNotifications()[0]!.queued).toBe(false)
  })

  test('notifyQueue falls back to synchronous delivery if queue dispatcher throws, and ensureSuccessfulNotificationResults aggregates errors', async () => {
    setNotificationQueueDispatcher(async () => {
      throw new Error('Redis offline')
    })

    // Fallback to sync fails loudly on missing recipient.email instead of crashing unhandled
    const fallbackResults = await notifyQueue({}, { body: 'test' }, ['email', 'sms'])
    expect(fallbackResults).toHaveLength(2)
    expect(fallbackResults[0]).toMatchObject({ channel: 'email', success: false })
    expect(fallbackResults[1]).toMatchObject({ channel: 'sms', success: false })

    // ensureSuccessfulNotificationResults edge cases
    expect(() => ensureSuccessfulNotificationResults([])).toThrow('No notification channels were delivered')
    const singleErr = new Error('SMTP refused')
    expect(() => ensureSuccessfulNotificationResults([
      { channel: 'email', success: false, error: singleErr },
      { channel: 'database', success: true },
    ])).toThrow('SMTP refused')

    try {
      ensureSuccessfulNotificationResults(fallbackResults)
      expect.unreachable('should have thrown AggregateError')
    }
    catch (err) {
      expect(err).toBeInstanceOf(AggregateError)
      expect((err as AggregateError).errors).toHaveLength(2)
    }
  })
})
