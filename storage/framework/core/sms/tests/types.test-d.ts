import type {
  SmsBlockedReason,
  SmsComplianceSendResult,
  SmsQuietHoursConfig,
  SmsSendInput,
  SmsTimezone,
} from '../src/index'
import { sendBulk, sms } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// SmsBlockedReason is the exact union of compliance block reasons
type _BlockedReason = Expect<Equal<SmsBlockedReason, 'opted-out' | 'quiet-hours'>>
type _ResultReason = Expect<Equal<SmsComplianceSendResult['blockedReason'], SmsBlockedReason | undefined>>

// SmsTimezone accepts standard IANA literals and custom IANA strings
const _tzKnown: SmsTimezone = 'America/Los_Angeles'
const _tzCustom: SmsTimezone = 'Pacific/Auckland'
const _quiet: SmsQuietHoursConfig = { enabled: true, startHour: 21, endHour: 8, timezone: 'UTC' }
void _tzKnown
void _tzCustom
void _quiet

// sendBulk and SmsBuilder accept readonly arrays
const _batch: readonly SmsSendInput[] = [
  { to: '+15551234567', body: 'Hello' },
] as const
const _sendBatch = () => sendBulk(_batch)
void _sendBatch

const _phones = ['+15551234567', '+15557654321'] as const
const _media = ['https://example.com/a.png'] as const
const _builder = sms().to(_phones).media(_media).body('Alert')
void _builder

type _All = [_BlockedReason, _ResultReason]
export type { _All }
