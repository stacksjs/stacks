import type {
  AudioQueueOptions,
  Call,
  CallDirection,
  DialStatusCallbackEvent,
  DtmfDigit,
  DtmfFinishKey,
  GatherInputMode,
  GatherSpeechTimeout,
  GatherStep,
  MediaEvent,
  MediaTrack,
  OperationClaimResult,
  PhoneNumber,
  RecordTrimMode,
  RejectedTelephonyErrorCode,
  RejectReason,
  Telephony,
  TelephonyCurrency,
  TelephonyErrorDetails,
  TerminalCallStatus,
  VoiceStep,
  VoiceWebhook,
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
type _WebhookDir = Expect<Equal<VoiceWebhook['direction'], CallDirection | undefined>>
type _CallCurrency = Expect<Equal<Call['priceCurrency'], TelephonyCurrency | null | undefined>>
type _EndStatus = Expect<Equal<Parameters<Telephony['endCall']>[1], TerminalCallStatus>>
type _MediaTrack = Expect<Equal<MediaTrack, 'inbound' | 'outbound'>>
type _DtmfDigit = Expect<Equal<Extract<MediaEvent, { event: 'dtmf' }>['digit'], DtmfDigit>>
type _GatherFinish = Expect<Equal<GatherStep['finishOnKey'], DtmfFinishKey | undefined>>
type _GatherSpeech = Expect<Equal<GatherStep['speechTimeout'], GatherSpeechTimeout | undefined>>

// OperationClaimResult narrows acquired=true to pending record
declare const claim: OperationClaimResult

if (claim.acquired) {
  type _Pending = Expect<Equal<typeof claim.record.state, 'pending'>>
  const _state: 'pending' = claim.record.state
  void _state
}

const _dir: CallDirection = 'inbound'
const _cur: TelephonyCurrency = 'USD'
const _step: VoiceStep = { type: 'reject', reason: 'busy' }
const _streamStep: VoiceStep = { type: 'stream', url: 'wss://example.com', parameters: { call: '1' } as const }
const _errDetails: TelephonyErrorDetails = { status: 429, retryAfterSeconds: 5 }
const _rejCode: RejectedTelephonyErrorCode = 'rate_limited'
const _queueOpts: AudioQueueOptions = { maxBytes: 16000 }
void [_dir, _cur, _step, _streamStep, _errDetails, _rejCode, _queueOpts]

type _All = [
  _Method,
  _Term,
  _Gather,
  _Trim,
  _DialEvent,
  _Reject,
  _PhoneMethod,
  _CallDir,
  _WebhookDir,
  _CallCurrency,
  _EndStatus,
  _MediaTrack,
  _DtmfDigit,
  _GatherFinish,
  _GatherSpeech,
]
export type { _All }
