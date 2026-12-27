import type {
  AuthCredentials,
  AuthDriver,
  AuthenticatedUser,
  Authenticatable,
  AuthInstance,
  BroadcastInstance,
  ChatResult,
  DeepPartial,
  RateLimiterRequest,
  RealtimeDriver,
  RealtimeInstance,
  SearchEngineDriver,
  SecurityRateLimiterConfig,
  StorageDriver,
  StorageListOptions,
  Synonyms,
  TableStore,
} from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Realtime contracts use unknown instead of any
type _RealtimeHandle = Expect<Equal<Parameters<NonNullable<RealtimeInstance['handle']>>[0], unknown>>
type _RealtimePublish = Expect<Equal<Parameters<RealtimeDriver['publish']>[1], unknown>>
type _RealtimeBroadcast = Expect<Equal<Parameters<RealtimeDriver['broadcast']>[2], unknown>>
type _BroadcastHandle = Expect<Equal<Parameters<NonNullable<BroadcastInstance['handle']>>[0], unknown>>

// Auth contracts use AuthenticatedUser, AuthCredentials, and string | number
type _AuthUser = Expect<Equal<AuthInstance['user'], AuthenticatedUser | undefined>>
type _AuthAttempt = Expect<Equal<Parameters<AuthDriver['attempt']>[0], AuthCredentials>>
type _AuthLogin = Expect<Equal<Parameters<AuthDriver['login']>[0], AuthCredentials>>
type _AuthDriverUser = Expect<Equal<ReturnType<AuthDriver['user']>, Promise<AuthenticatedUser | null>>>
type _AuthIdentifier = Expect<Equal<ReturnType<Authenticatable['getAuthIdentifier']>, string | number>>

// Security rate limiter callbacks receive typed RateLimiterRequest
type _LimiterKeyReq = Expect<Equal<Parameters<NonNullable<SecurityRateLimiterConfig['key']>>[0], RateLimiterRequest>>
type _LimiterRefusalReq = Expect<Equal<Parameters<NonNullable<SecurityRateLimiterConfig['refusal']>>[1], RateLimiterRequest>>

// Search, storage, tables, chat, and utils avoid any
type _Synonyms = Expect<Equal<ReturnType<SearchEngineDriver['getSynonyms']>, Promise<Synonyms>>>
type _StorageListOpts = Expect<Equal<Parameters<StorageDriver['list']>[1], StorageListOptions | undefined>>
type _TableFilter = Expect<Equal<TableStore['filterValue'], unknown[] | undefined>>
type _ChatExtra = Expect<Equal<ChatResult[string], unknown>>
type _DeepPartialFn = Expect<Equal<DeepPartial<{ onRun: (n: number) => string }>, { onRun?: (n: number) => string }>>

type _All = [
  _RealtimeHandle,
  _RealtimePublish,
  _RealtimeBroadcast,
  _BroadcastHandle,
  _AuthUser,
  _AuthAttempt,
  _AuthLogin,
  _AuthDriverUser,
  _AuthIdentifier,
  _LimiterKeyReq,
  _LimiterRefusalReq,
  _Synonyms,
  _StorageListOpts,
  _TableFilter,
  _ChatExtra,
  _DeepPartialFn,
]
export type { _All }
