import type {
  InboundSmsResult,
  SmsAccountBalance,
  SmsBlockedReason,
  SmsComplianceSendResult,
  SmsKeywordMatch,
  SmsNumberVerification,
  SmsQuietHoursConfig,
  SmsSendInput,
  SmsTimezone,
  WhatsAppCloudResult,
  WhatsAppTemplateParameter,
  WhatsAppWebhookChallengeResult,
} from '../src/index'
import {
  classifySmsIntent,
  formatE164,
  inboundSmsReply,
  sendBulk,
  sendTemplate,
  sms,
  smsComplianceReply,
} from '../src/index'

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

// sendBulk, SmsSendInput, sendTemplate, and SmsBuilder accept readonly arrays
const _phones = ['+15551234567', '+15557654321'] as const
const _media = ['https://example.com/a.png'] as const
const _batch: readonly SmsSendInput[] = [
  { to: _phones, mediaUrls: _media, body: 'Hello' },
] as const
const _sendBatch = () => sendBulk(_batch)
const _sendTpl = () => sendTemplate(_phones, 'welcome', { name: 'Ada' } as const)
type _SendTplReturn = Expect<Equal<Awaited<ReturnType<typeof _sendTpl>>, SmsComplianceSendResult>>
void _sendBatch
void _sendTpl

const _builder = sms().to(_phones).media(_media).body('Alert')
void _builder

// formatE164 returns a '+'-prefixed template literal
const _formatted = formatE164('5551234567')
type _Formatted = Expect<Equal<typeof _formatted, `+${string}`>>

// inboundSmsReply and smsComplianceReply narrow on literal intent/kind
const _stopReply = inboundSmsReply('stop', { locale: 'de' })
const _msgReply = inboundSmsReply('message')
const _optOutReply = smsComplianceReply('opt-out')
const _normalReply = smsComplianceReply('message')
type _StopReply = Expect<Equal<typeof _stopReply, string>>
type _MsgReply = Expect<Equal<typeof _msgReply, undefined>>
type _OptOutReply = Expect<Equal<typeof _optOutReply, string>>
type _NormalReply = Expect<Equal<typeof _normalReply, null>>

// classifySmsIntent narrows keyword when intent !== 'message' and accepts readonly lists
const _classified = classifySmsIntent('STOP', { optOut: ['STOP'] as const })

if (_classified.intent !== 'message') {
  type _Kw = Expect<Equal<typeof _classified.keyword, string>>
  const _kwCheck: _Kw = true
  void _kwCheck
}

// Discriminated WhatsAppCloudResult, WhatsAppWebhookChallengeResult, InboundSmsResult, SmsKeywordMatch
export function checkSmsDiscriminants(
  wa: WhatsAppCloudResult,
  challenge: WhatsAppWebhookChallengeResult,
  inbound: InboundSmsResult,
  kw: SmsKeywordMatch,
): void {
  if (wa.outcome === 'accepted') {
    const _id: string = wa.messageId
    const _status: number = wa.httpStatus
    const _noErr: undefined = wa.error
    void [_id, _status, _noErr]
  }
  else {
    const _err: string = wa.error
    const _noId: undefined = wa.messageId
    void [_err, _noId]
  }

  if (challenge.verified) {
    const _ch: string = challenge.challenge
    void _ch
  }
  else {
    const _noCh: undefined = challenge.challenge
    void _noCh
  }

  if (inbound.kind !== 'message') {
    const _reply: string = inbound.reply
    void _reply
  }
  else {
    const _noReply: undefined = inbound.reply
    void _noReply
  }

  if (kw.kind === 'message') {
    const _noLocale: undefined = kw.locale
    const _noKw: undefined = kw.keyword
    void [_noLocale, _noKw]
  }
}

const _waTextParam: WhatsAppTemplateParameter = { type: 'text', text: '123456' }
declare const _numVerify: SmsNumberVerification
declare const _balance: SmsAccountBalance
void [_waTextParam, _numVerify, _balance]

type _All = [
  _BlockedReason,
  _ResultReason,
  _SendTplReturn,
  _Formatted,
  _StopReply,
  _MsgReply,
  _OptOutReply,
  _NormalReply,
]
export type { _All }
