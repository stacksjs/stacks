import type {
  APNSDeliveryResult,
  DeadPushTokenEvent,
  PushPriority,
  PushSound,
  PushTarget,
  WebPushConfig,
  WebPushDeliveryResult,
  WebPushSubject,
  WebPushSubscription,
  WebPushUrgency,
} from '../src/index'
import { expo, fcm, send, sendLiveActivity } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Named option unions stay narrow
type _Priority = Expect<Equal<PushPriority, 'high' | 'normal' | 'default'>>
type _Urgency = Expect<Equal<WebPushUrgency, 'very-low' | 'low' | 'normal' | 'high'>>

const _soundDefault: PushSound = 'default'
const _soundCustom: PushSound = 'chime.wav'
const _soundSilent: PushSound = null
const _subject: WebPushSubject = 'mailto:ops@example.com'
const _cfg: WebPushConfig = { urgency: 'high', subject: _subject }
void _soundDefault
void _soundCustom
void _soundSilent
void _cfg

// send() accepts readonly token tuples and readonly WebPushSubscription tuples
const _tokens = ['ExponentPushToken[abc]', 'ExponentPushToken[def]'] as const
const _target: PushTarget = _tokens
void _target

const _sendExpo = () => send(_tokens, { title: 'Hi', priority: 'high', sound: 'default', data: { id: 1 } as const }, {
  driver: 'expo',
  onDeadToken: (ev) => {
    const _tok: string = ev.token
    void _tok
  },
})
type _ExpoData = Expect<Equal<Awaited<ReturnType<typeof _sendExpo>>['data'], { tickets: expo.ExpoPushTicket[] } | undefined>>

const _sendApns = () => send(_tokens, { title: 'Hi' }, {
  driver: 'apns',
  onDeadToken: (ev) => {
    const _tok: string = ev.token
    void _tok
  },
})
type _ApnsData = Expect<Equal<Awaited<ReturnType<typeof _sendApns>>['data'], { results: APNSDeliveryResult[] } | undefined>>

declare const subs: readonly WebPushSubscription[]
const _sendWebPush = () => send(subs, { title: 'Hi' }, {
  driver: 'web-push',
  onDeadToken: (ev) => {
    const _ep: string = ev.token.endpoint
    void _ep
  },
})
type _WebPushData = Expect<Equal<Awaited<ReturnType<typeof _sendWebPush>>['data'], { results: WebPushDeliveryResult[] } | undefined>>

// Shared DeadPushTokenEvent handler remains assignable to driver-specific send()
const _sharedDeadHandler = (_ev: DeadPushTokenEvent) => {}
const _sendWithShared = () => send(_tokens, { title: 'Hi' }, { driver: 'apns', onDeadToken: _sharedDeadHandler })

// Discriminated ExpoPushReceipt
declare const receipt: expo.ExpoPushReceipt

if (receipt.status === 'ok') {
  const _noErr: undefined = receipt.details
  void _noErr
}
else {
  const _errCode: expo.ExpoPushReceiptErrorCode | undefined = receipt.details?.error
  void _errCode
}

// Readonly arrays in driver helpers
const _receipts = () => expo.getReceipts(['id-1'] as const)
const _fcmTopic = () => fcm.subscribeToTopic(['tok-1'] as const, 'news')
void [_sendExpo, _sendApns, _sendWebPush, _sendWithShared, _receipts, _fcmTopic]

// sendLiveActivity preserves APNSDeliveryResult[] payload type and accepts readonly tokens
const _liveTokens = ['live-token-1'] as const
type _LiveResult = Awaited<ReturnType<typeof sendLiveActivity>>
type _LiveData = Expect<Equal<_LiveResult['data'], { results: APNSDeliveryResult[] } | undefined>>
const _sendLive = () => sendLiveActivity(_liveTokens, { event: 'update', contentState: { eta: 3 } })
void _sendLive

type _All = [_Priority, _Urgency, _LiveData, _ExpoData, _ApnsData, _WebPushData]
export type { _All }
