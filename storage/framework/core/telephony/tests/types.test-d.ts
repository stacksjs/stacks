import type {
  Call,
  CallDirection,
  DialStatusCallbackEvent,
  GatherInputMode,
  PhoneNumber,
  RecordTrimMode,
  RejectReason,
  Telephony,
  TelephonyCurrency,
  TerminalCallStatus,
  VoiceStep,
  WebhookHttpMethod,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _Method = Expect<Equal<WebhookHttpMethod, 'GET' | 'POST'>>
type _Term = Expect<Equal<TerminalCallStatus, 'completed' | 'canceled'>>
type _Gather = Expect<Equal<GatherInputMode, 'dtmf' | 'speech'>>
type _Trim = Expect<Equal<RecordTrimMode, 'trim-silence' | 'do-not-trim'>>
type _DialEvent = Expect<Equal<DialStatusCallbackEvent, 'initiated' | 'ringing' | 'answered' | 'completed'>>
type _Reject = Expect<Equal<RejectReason, 'busy' | 'rejected'>>
type _PhoneMethod = Expect<Equal<PhoneNumber['voiceMethod'], WebhookHttpMethod | null | undefined>>
type _CallDir = Expect<Equal<Call['direction'], CallDirection>>
type _CallCurrency = Expect<Equal<Call['priceCurrency'], TelephonyCurrency | null | undefined>>
type _EndStatus = Expect<Equal<Parameters<Telephony['endCall']>[1], TerminalCallStatus>>

const _dir: CallDirection = 'inbound'
const _cur: TelephonyCurrency = 'USD'
const _step: VoiceStep = { type: 'reject', reason: 'busy' }
void _dir
void _cur
void _step

type _All = [_Method, _Term, _Gather, _Trim, _DialEvent, _Reject, _PhoneMethod, _CallDir, _CallCurrency, _EndStatus]
export type { _All }
