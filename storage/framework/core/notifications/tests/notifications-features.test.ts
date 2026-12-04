import { afterEach, describe, expect, it } from 'bun:test'
import {
  assertCount,
  assertNothingSent,
  assertNotSentTo,
  assertSentOnDemand,
  assertSentTo,
  assertSentToTimes,
  fakeNotifications,
  Notification,
  notify,
  notifyLater,
  notifyQueue,
  type QueuedNotificationDispatch,
  resolveRecipientLocale,
  restoreNotifications,
  sentNotifications,
  setNotificationQueueDispatcher,
} from '../src'

describe('Notifications: Queued Notifications (queue, later, shouldQueue, viaQueues)', () => {
  afterEach(() => {
    setNotificationQueueDispatcher(undefined)
    restoreNotifications()
  })

  it('notifyQueue and notify.queue route channels using viaQueues', async () => {
    const dispatched: QueuedNotificationDispatch[] = []
    setNotificationQueueDispatcher(async (d) => { dispatched.push(d) })

    const results = await notify.queue(
      { userId: 42, email: 'ada@example.com', phone: '+15550001234' },
      { subject: 'Order Shipped', body: 'Your order is on the way' },
      ['email', 'sms', 'database'],
      {
        queue: 'default-notif',
        connection: 'redis',
        viaQueues: { email: 'emails', sms: 'sms-high' },
      },
    )

    expect(results).toHaveLength(3)
    expect(results.every(r => r.success)).toBe(true)
    expect(dispatched).toHaveLength(3)

    const byQueue = new Map(dispatched.map(d => [d.queue, d]))
    expect(byQueue.get('emails')?.channels).toEqual(['email'])
    expect(byQueue.get('sms-high')?.channels).toEqual(['sms'])
    expect(byQueue.get('default-notif')?.channels).toEqual(['database'])
    expect(byQueue.get('emails')?.connection).toBe('redis')
  })

  it('notifyLater and notify.later pass delaySeconds to queue dispatcher', async () => {
    const dispatched: QueuedNotificationDispatch[] = []
    setNotificationQueueDispatcher(async (d) => { dispatched.push(d) })

    await notify.later(
      300,
      { email: 'ada@example.com' },
      { subject: 'Reminder', body: 'Complete your profile' },
      ['email'],
      { queue: 'reminders' },
    )

    expect(dispatched).toHaveLength(1)
    expect(dispatched[0].delay).toBe(300)
    expect(dispatched[0].queue).toBe('reminders')

    await notifyLater(60, { email: 'bob@example.com' }, { body: 'Ping' }, ['email'])
    expect(dispatched).toHaveLength(2)
    expect(dispatched[1].delay).toBe(60)
  })

  it('automatically queues when payload.shouldQueue is true and respects payload.viaQueues method', async () => {
    const dispatched: QueuedNotificationDispatch[] = []
    setNotificationQueueDispatcher(async (d) => { dispatched.push(d) })

    const notificationObj = {
      shouldQueue: true,
      subject: 'Invoice Ready',
      body: 'Download your invoice',
      viaQueues: () => ({ email: 'billing-emails' }),
    }

    const res = await notify(
      { userId: 7, email: 'billing@example.com' },
      notificationObj,
      ['email', 'database'],
    )

    expect(res.every(r => r.success)).toBe(true)
    expect(dispatched).toHaveLength(2)
    expect(dispatched.find(d => d.channels.includes('email'))?.queue).toBe('billing-emails')
    expect(dispatched.find(d => d.channels.includes('database'))?.queue).toBe('notifications')
  })
})

describe('Notifications: HasLocalePreference auto-resolution', () => {
  afterEach(() => {
    restoreNotifications()
  })

  it('resolves locale from preferredLocale() method first, then locale property', async () => {
    const withMethod = await resolveRecipientLocale(
      { email: 'fr@example.com', locale: 'en', preferredLocale: () => 'fr' },
      { body: 'Bonjour' },
    )
    expect(withMethod.locale).toBe('fr')

    const withAsyncMethod = await resolveRecipientLocale(
      { email: 'es@example.com', preferredLocale: async () => 'es' },
      { body: 'Hola' },
    )
    expect(withAsyncMethod.locale).toBe('es')

    const withProperty = await resolveRecipientLocale(
      { email: 'de@example.com', locale: 'de' },
      { body: 'Hallo' },
    )
    expect(withProperty.locale).toBe('de')
  })

  it('does not override an explicit payload.locale', async () => {
    const explicit = await resolveRecipientLocale(
      { email: 'fr@example.com', locale: 'fr', preferredLocale: () => 'fr' },
      { body: 'Hello', locale: 'en-GB' },
    )
    expect(explicit.locale).toBe('en-GB')
  })

  it('applies auto-resolved locale during notify() and notifyQueue()', async () => {
    const fake = Notification.fake()

    await notify(
      { userId: 10, email: 'marie@example.com', preferredLocale: () => 'fr' },
      { subject: 'Bienvenue', body: 'Merci' },
      ['email'],
    )

    await notify.queue(
      { userId: 11, email: 'hans@example.com', locale: 'de' },
      { subject: 'Willkommen', body: 'Danke' },
      ['email'],
    )

    const all = fake.sentNotifications()
    expect(all).toHaveLength(2)
    expect(all[0].payload.locale).toBe('fr')
    expect(all[1].payload.locale).toBe('de')
  })
})

describe('Notifications: Notification.fake() & assertions', () => {
  afterEach(() => {
    restoreNotifications()
  })

  it('intercepts notify() and notifyQueue() without invoking real drivers', async () => {
    const fake = fakeNotifications()
    fake.assertNothingSent()
    assertNothingSent()

    const user = { userId: 101, email: 'alice@example.com' }
    const otherUser = { userId: 202, email: 'bob@example.com' }

    await notify(user, { subject: 'Welcome', body: 'Hello Alice' }, ['email', 'database'])
    await notify.queue(user, { subject: 'Digest', body: 'Weekly summary' }, ['email'], {
      viaQueues: { email: 'emails' },
    })
    // On-demand notification (no userId / id)
    await notify({ email: 'guest@example.com' }, { subject: 'Receipt', body: 'Thanks!' }, ['email'])

    assertCount(3)
    assertSentTo(user)
    assertSentTo(101)
    assertSentTo('alice@example.com')
    assertSentTo(user, n => n.payload.subject === 'Welcome' && n.channels.includes('database'))
    assertSentTo(user, n => n.queued === true && n.queuesByChannel?.email === 'emails')
    assertSentToTimes(user, 2)
    assertSentToTimes(user, 1, n => n.queued)
    assertNotSentTo(otherUser)
    assertNotSentTo(user, n => n.payload.subject === 'NonExistent')
    assertSentOnDemand()
    assertSentOnDemand(n => n.recipient.email === 'guest@example.com')

    expect(sentNotifications()).toHaveLength(3)
    expect(sentNotifications(n => n.queued)).toHaveLength(1)

    // Verify assertions throw descriptive errors on mismatch
    expect(() => assertNothingSent()).toThrow(/Expected no notifications/)
    expect(() => assertCount(2)).toThrow(/Expected 2 notification/)
    expect(() => assertSentTo(otherUser)).toThrow(/Expected notification to be sent/)
    expect(() => assertNotSentTo(user)).toThrow(/Expected no notification to be sent/)
    expect(() => assertSentToTimes(user, 5)).toThrow(/Expected 5 notification/)
    expect(() => assertSentOnDemand(n => n.recipient.email === 'nobody@example.com')).toThrow(/Expected an on-demand/)

    fake.restore()
    expect(sentNotifications()).toHaveLength(0)
  })

  it('Notification facade exposes fake/assertions cleanly', async () => {
    Notification.fake()
    await Notification.send({ userId: 5, email: 'eve@example.com' }, { body: 'Alert' }, ['email'])
    Notification.assertCount(1)
    Notification.assertSentTo(5, n => n.payload.body === 'Alert')
    Notification.restore()
  })
})
