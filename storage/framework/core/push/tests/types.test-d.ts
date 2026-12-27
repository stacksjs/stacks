import type {
  APNSDeliveryResult,
  PushPriority,
  PushSound,
  PushTarget,
  WebPushConfig,
  WebPushSubscription,
  WebPushUrgency,
} from '../src/index'
import { send, sendLiveActivity } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Named option unions stay narrow
type _Priority = Expect<Equal<PushPriority, 'high' | 'normal' | 'default'>>
type _Urgency = Expect<Equal<WebPushUrgency, 'very-low' | 'low' | 'normal' | 'high'>>

const _soundDefault: PushSound = 'default'
const _soundCustom: PushSound = 'chime.wav'
const _soundSilent: PushSound = null
const _cfg: WebPushConfig = { urgency: 'high' }
void _soundDefault
void _soundCustom
void _soundSilent
void _cfg

// send() accepts readonly token tuples and readonly WebPushSubscription tuples
const _tokens = ['ExponentPushToken[abc]', 'ExponentPushToken[def]'] as const
const _target: PushTarget = _tokens
void _target

const _sendReadonly = () => send(_tokens, { title: 'Hi', priority: 'high', sound: 'default' }, { driver: 'expo' })
void _sendReadonly

declare const subs: readonly WebPushSubscription[]
const _sendWebPush = () => send(subs, { title: 'Hi' }, { driver: 'web-push' })
void _sendWebPush

// sendLiveActivity preserves APNSDeliveryResult[] payload type and accepts readonly tokens
const _liveTokens = ['live-token-1'] as const
type _LiveResult = Awaited<ReturnType<typeof sendLiveActivity>>
type _LiveData = Expect<Equal<_LiveResult['data'], { results: APNSDeliveryResult[] } | undefined>>
const _sendLive = () => sendLiveActivity(_liveTokens, { event: 'update', contentState: { eta: 3 } })
void _sendLive

type _All = [_Priority, _Urgency, _LiveData]
export type { _All }
