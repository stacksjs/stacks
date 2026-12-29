import type {
  ChannelNotifyTarget,
  NotificationOptions,
  NotificationPriority,
  NotifyResult,
  QuietHoursPolicy,
  SmsBlockedReason,
  SmsMessageType,
  SmsSendOptions,
} from '../src/index'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// NotificationOptions.data and SmsSendOptions.templateData are Record<string, unknown>, never any
export type _NotificationDataNotAny = AssertTrue<IsAny<NonNullable<NotificationOptions['data']>[string]> extends false ? true : false>
export type _SmsTemplateDataNotAny = AssertTrue<IsAny<NonNullable<SmsSendOptions['templateData']>[string]> extends false ? true : false>

export type _ChannelTarget = AssertTrue<Equal<ChannelNotifyTarget, 'email' | 'sms' | 'phone' | 'push' | 'all' | 'none'>>
export type _Priority = AssertTrue<Equal<NotificationPriority, 'low' | 'normal' | 'high'>>
export type _QuietPolicy = AssertTrue<Equal<QuietHoursPolicy, 'drop' | 'defer'>>
export type _SmsType = AssertTrue<Equal<SmsMessageType, 'TRANSACTIONAL' | 'PROMOTIONAL'>>
export type _BlockedReason = AssertTrue<Equal<SmsBlockedReason, 'opted-out' | 'quiet-hours'>>

export function checkNotifyResultDiscrimination(res: NotifyResult): void {
  if (res.deferred) {
    type _Ok = AssertTrue<Equal<typeof res.success, true>>
    type _At = AssertTrue<Equal<typeof res.deliverAt, Date>>
    const _deferred: [_Ok, _At] = [true, true]
    void _deferred
  }
  else {
    type _NoAt = AssertTrue<Equal<typeof res.deliverAt, undefined>>
    const _immediate: _NoAt = true
    void _immediate
  }
}
