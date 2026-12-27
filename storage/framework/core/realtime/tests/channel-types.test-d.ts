import type { Channel } from '../src/channel'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _PrivateData = Expect<Equal<Parameters<Channel['private']>[1], unknown>>
type _PublicData = Expect<Equal<Parameters<Channel['public']>[1], unknown>>
type _PresenceData = Expect<Equal<Parameters<Channel['presence']>[1], unknown>>
type _BroadcastData = Expect<Equal<Parameters<Channel['broadcast']>[1], unknown>>

type _All = [_PrivateData, _PublicData, _PresenceData, _BroadcastData]
export type { _All }
