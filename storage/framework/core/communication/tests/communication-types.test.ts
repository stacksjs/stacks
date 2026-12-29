import type {
  ChannelNotifyResult,
  ChannelNotifyStatus,
  ChannelNotifyTarget,
  CommunicationChannel,
  CommunicationTimezone,
  NotificationOptions,
  NotificationPriority,
  NotifyResult,
  QuietHoursPolicy,
  SmsBlockedReason,
  SmsMessageType,
} from '../src/index'
import { describe, expect, test } from 'bun:test'
import { Communication } from '../src/index'

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
function assertType<T extends true>(_value?: T): void {}

describe('@stacksjs/communication type contracts', () => {
  test('discriminates NotifyResult on deferred and narrows channel/policy enums', async () => {
    const check = (result: NotifyResult): void => {
      if (result.deferred) {
        assertType<Same<typeof result.success, true>>(true)
        assertType<Same<typeof result.deliverAt, Date>>(true)
      }
      else {
        assertType<Same<typeof result.deliverAt, undefined>>(true)
      }
    }
    void check

    assertType<Same<CommunicationChannel, 'email' | 'sms' | 'phone' | 'push'>>(true)
    assertType<Same<ChannelNotifyTarget, 'email' | 'sms' | 'phone' | 'push' | 'all' | 'none'>>(true)
    assertType<Same<NotificationPriority, 'low' | 'normal' | 'high'>>(true)
    assertType<Same<QuietHoursPolicy, 'drop' | 'defer'>>(true)
    assertType<Same<SmsMessageType, 'TRANSACTIONAL' | 'PROMOTIONAL'>>(true)
    assertType<Same<SmsBlockedReason, 'opted-out' | 'quiet-hours'>>(true)

    const tz: CommunicationTimezone = 'America/New_York'
    const status: ChannelNotifyStatus = 'deferred'
    const opts: NotificationOptions = {
      message: 'Maintenance window',
      channels: ['email', 'sms'] as const,
      priority: 'normal',
      onQuietHours: 'defer',
    }
    void [tz, status, opts]

    // @ts-expect-error deferred NotifyResult requires deliverAt and success: true
    const badDeferred: NotifyResult = { success: false, deferred: true, results: [] }
    // @ts-expect-error invalid channel notify target
    const badChannel: ChannelNotifyResult = { channel: 'fax', success: false }
    // @ts-expect-error invalid quiet hours policy
    const badPolicy: QuietHoursPolicy = 'queue'
    void [badDeferred, badChannel, badPolicy]

    const sdk = new Communication()
    const deferred = await sdk.notify(
      {
        email: 'ada@example.test',
        preferences: {
          quietHours: { start: '22:00', end: '07:00', timezone: 'UTC' },
        },
      },
      {
        message: 'Quiet hours notice',
        channels: ['email'] as const,
        onQuietHours: 'defer',
        now: new Date('2026-12-29T23:30:00Z'),
      },
    )

    expect(deferred.deferred).toBe(true)

    if (deferred.deferred) {
      assertType<Same<typeof deferred.deliverAt, Date>>(true)
      expect(deferred.deliverAt.toISOString()).toBe('2026-12-30T07:00:00.000Z')
    }
  })
})
