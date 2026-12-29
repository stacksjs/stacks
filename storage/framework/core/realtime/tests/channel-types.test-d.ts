import type { BroadcastInstance } from '../src/broadcast'
import type { Channel, StripChannelPrefix } from '../src/channel'
import type { DurableReplayCursor, DurableReplayError, DurableReplayErrorCode, DurableReplayPage } from '../src/durable-replay-contract'
import type { EmitOptions, RealtimeDriverName } from '../src/emit'
import type { InvalidationError, InvalidationErrorCode } from '../src/invalidation-bus'
import type { BufferedMessage, ReplayBufferConfig } from '../src/replay-buffer'
import { stripPrefix } from '../src/channel'
import { emit, emitToUsers } from '../src/emit'
import { replaySince, setReplayBuffer } from '../src/replay-buffer'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _PrivateData = Expect<Equal<Parameters<Channel['private']>[1], unknown>>
type _PublicData = Expect<Equal<Parameters<Channel['public']>[1], unknown>>
type _PresenceData = Expect<Equal<Parameters<Channel['presence']>[1], unknown>>
type _BroadcastData = Expect<Equal<Parameters<Channel['broadcast']>[1], unknown>>

type _StripPrivate = Expect<Equal<StripChannelPrefix<'private-orders.1'>, 'orders.1'>>
type _StripPresence = Expect<Equal<StripChannelPrefix<'presence-chat.room'>, 'chat.room'>>
type _StripPublic = Expect<Equal<StripChannelPrefix<'announcements'>, 'announcements'>>

function _checkRealtimeNarrowing(ch: Channel, page: DurableReplayPage) {
  const s1 = stripPrefix('private-orders.1')
  const s2 = stripPrefix('presence-room.2')
  const s3 = stripPrefix('public-feed')
  type _S1 = Expect<Equal<typeof s1, 'orders.1'>>
  type _S2 = Expect<Equal<typeof s2, 'room.2'>>
  type _S3 = Expect<Equal<typeof s3, 'public-feed'>>

  void ch.private<{ orderId: number }>('updated', { orderId: 1 })
  void ch.public<{ ok: boolean }>('ping', { ok: true })
  void ch.presence<{ userId: string }>('joined', { userId: 'u1' })
  void ch.broadcast<{ count: number }>('tick', { count: 42 }, 'private')

  const excludes = ['sock-1', 'sock-2'] as const
  const driver: RealtimeDriverName = 'bun'
  const opts: EmitOptions = { exclude: excludes, driver }
  emit('orders', 'created', { id: 1 }, opts)
  emitToUsers(['u1', 2] as const, 'notify', { text: 'hi' }, { exclude: excludes })

  const b: BroadcastInstance<{ id: number }> = {
    channel: () => ['orders', 'audit'] as const,
    broadcastOn: () => ['private-orders'] as const,
  }
  void b

  const replayCfg: ReplayBufferConfig = { channels: ['orders.*'] as const }
  setReplayBuffer(replayCfg)
  const msgs = replaySince<{ id: number }>('orders.1', 0)
  type _Msgs = Expect<Equal<typeof msgs, BufferedMessage<{ id: number }>[]>>

  if (page.gap === null) {
    type _NonNullCursor = Expect<Equal<typeof page.cursor, DurableReplayCursor>>
    const _c: _NonNullCursor = true
    void _c
  }
  else {
    type _NullCursor = Expect<Equal<typeof page.cursor, null>>
    type _NoMore = Expect<Equal<typeof page.hasMore, false>>
    const _n: [_NullCursor, _NoMore] = [true, true]
    void _n
  }

  type _ReplayCode = Expect<Equal<DurableReplayError['code'], DurableReplayErrorCode>>
  type _InvCode = Expect<Equal<InvalidationError['code'], InvalidationErrorCode>>
  const _check: [_S1, _S2, _S3, _Msgs, _ReplayCode, _InvCode] = [true, true, true, true, true, true]
  return _check
}

type _All = [
  _PrivateData,
  _PublicData,
  _PresenceData,
  _BroadcastData,
  _StripPrivate,
  _StripPresence,
  _StripPublic,
  typeof _checkRealtimeNarrowing,
]
export type { _All }
