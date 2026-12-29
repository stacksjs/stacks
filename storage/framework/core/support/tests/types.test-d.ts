import type {
  SupportBrowserUpdateOptions,
  SupportNativeErrorCode,
} from '../src/browser'
import type {
  AuthenticatedSupportSessionOptions,
  CanonicalOriginOptions,
  ReplyInput,
  SupportAttributes,
  SupportAttributeValue,
  SupportClient,
  SupportClientOptions,
  SupportConversationResponse,
  SupportErrorCode,
  SupportErrorSource,
  SupportExposedField,
  SupportMessageResponse,
  SupportTrackResult,
  SupportVisibility,
} from '../src/index'
import { DEFAULT_ALLOWED_LOADER_ORIGINS } from '../src/browser'
import { canonicalOrigin, createSupportClient, SupportError } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _error = new SupportError('validation', 422, 'upstream')
type _ErrorCode = Expect<Equal<typeof _error.code, SupportErrorCode>>
type _ErrorSource = Expect<Equal<typeof _error.source, SupportErrorSource>>

const _readonlyAttrs = { plan: 'pro', seats: 5, trial: false, note: null } as const
const _attrs: SupportAttributes = _readonlyAttrs
const _val: SupportAttributeValue = 'pro'
const _vis: SupportVisibility = 'internal'
const _exposed: readonly SupportExposedField[] = ['email', 'name'] as const
const _sessionOpts: AuthenticatedSupportSessionOptions = { expose: _exposed }
const _originOpts: CanonicalOriginOptions = { allowLoopbackHttp: true }
const _origin = canonicalOrigin('https://hq.support', _originOpts)

type _OriginReturn = Expect<Equal<typeof _origin, string | null>>
type _DefaultOrigins = Expect<Equal<typeof DEFAULT_ALLOWED_LOADER_ORIGINS, readonly ['https://hq.support', 'https://cdn.hq.support']>>

const _clientOpts: SupportClientOptions = {
  key: 'sk_test',
  project: 'demo',
  resolve: async () => ['93.184.216.34'] as const,
}
const _client: SupportClient = createSupportClient(_clientOpts)
const _track = () => _client.track({ externalId: 'u-1', event: 'login', attributes: _attrs, idempotencyKey: 'k-1' })
const _get = () => _client.conversations.get('c-1')
const _reply = () => _client.conversations.reply('c-1', { body: 'hi', visibility: _vis, idempotencyKey: 'k-2' })

type _TrackReturn = Expect<Equal<Awaited<ReturnType<typeof _track>>, SupportTrackResult>>
type _GetReturn = Expect<Equal<Awaited<ReturnType<typeof _get>>, SupportConversationResponse>>
type _ReplyReturn = Expect<Equal<Awaited<ReturnType<typeof _reply>>, SupportMessageResponse>>

const _browserUpdate: SupportBrowserUpdateOptions = { locale: 'en' }
const _nativeErr: SupportNativeErrorCode = 'unavailable'

export function checkSupportRejections(): void {
  // @ts-expect-error invalid SupportErrorSource
  const _badSource: SupportErrorSource = 'proxy'
  // @ts-expect-error invalid SupportVisibility
  const _badReply: ReplyInput = { body: 'hi', visibility: 'private', idempotencyKey: 'k-3' }
  // @ts-expect-error attributes cannot hold nested objects
  const _badAttrs: SupportAttributes = { nested: { a: 1 } }
  // @ts-expect-error invalid SupportExposedField
  const _badExpose: AuthenticatedSupportSessionOptions = { expose: ['password'] }
  // @ts-expect-error invalid SupportNativeErrorCode
  const _badNative: SupportNativeErrorCode = 'timeout'
  void [_badSource, _badReply, _badAttrs, _badExpose, _badNative]
}

void [_val, _sessionOpts, _browserUpdate, _nativeErr]

type _Checks = [
  _ErrorCode,
  _ErrorSource,
  _OriginReturn,
  _DefaultOrigins,
  _TrackReturn,
  _GetReturn,
  _ReplyReturn,
]

export type { _Checks }
