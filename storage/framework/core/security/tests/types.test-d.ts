import type {
  AeadTokenFailureReason,
  AeadTokenString,
  CapabilityClaims,
  CookieCryptoOptions,
  DecryptOptions,
  DpopVerifyFailureReason,
  EncryptCookiesMiddlewareOptions,
  InboundWebhookVerifyFailureReason,
  InboundWebhookVerifyResult,
  OpenAeadTokenResult,
  OutboundSsrfBlockReason,
  OutboundSsrfUrlResult,
  SameOriginCheckResult,
  SameOriginFailureReason,
  SsrfIpBlockReason,
  SsrfIpCheckResult,
  StoredScopedApiKey,
  VerifiedScopedApiKey,
  VerifyCapabilityTokenResult,
  VerifyDpopProofResult,
  VerifyEnvelopeResult,
} from '../src'
import {
  decrypt,
  getPreviousAppKeys,
  isBlockedSsrfIp,
  needsReencryption,
  openAeadToken,
  sealAeadToken,
  validateOutboundSsrfUrl,
  verifyCapabilityToken,
  verifyInboundWebhookSignature,
  verifySameOriginRequest,
} from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const keys = ['old-key-1', 'old-key-2'] as const
const decryptOpts: DecryptOptions = { key: 'primary', previousKeys: keys }
const cookieOpts: CookieCryptoOptions = { key: 'primary', previousKeys: keys }
const mwOpts: EncryptCookiesMiddlewareOptions = { except: ['theme', 'locale'] as const, mode: 'encrypt', previousKeys: keys }

// AEAD token discrimination
const sealed: AeadTokenString = sealAeadToken({ sub: 'u1' } as const, 'secret-key')
const opened: OpenAeadTokenResult<{ sub: string }> = openAeadToken<{ sub: string }>(sealed, 'secret-key')

if (opened.valid) {
  type _Claims = Expect<Equal<typeof opened.claims, { sub: string }>>
  const _sub: string = opened.claims.sub
  void _sub
}
else {
  type _Reason = Expect<Equal<typeof opened.reason, AeadTokenFailureReason>>
  const _r: AeadTokenFailureReason = opened.reason
  void _r
}

// Signed envelope & capability token discrimination
declare const envRes: VerifyEnvelopeResult<{ missionId: number }>

if (envRes.valid) {
  const _id: number = envRes.payload.missionId
  void _id
}
else {
  const _r: string = envRes.reason
  void _r
}

const capRes: VerifyCapabilityTokenResult<{ role: 'guest' }> = verifyCapabilityToken<{ role: 'guest' }>('tok', 'secret-1234567890')

if (capRes.valid) {
  type _Cap = Expect<Equal<typeof capRes.claims, CapabilityClaims<{ role: 'guest' }>>>
  const _scope: string = capRes.claims.scope
  void _scope
}

// Scoped API key discrimination (including missing_scope retaining record)
declare const keyRes: VerifiedScopedApiKey

if (keyRes.valid) {
  const _rec: StoredScopedApiKey = keyRes.record
  const _prev: boolean = keyRes.usedPreviousKey
  void [_rec, _prev]
}
else if (keyRes.reason === 'missing_scope') {
  const _rec: StoredScopedApiKey = keyRes.record
  void _rec
}

// SSRF & CSRF & Inbound webhook & DPoP discriminations
const ipCheck: SsrfIpCheckResult = isBlockedSsrfIp('127.0.0.1')

if (ipCheck.blocked) {
  type _IpReason = Expect<Equal<typeof ipCheck.reason, SsrfIpBlockReason>>
  const _r: SsrfIpBlockReason = ipCheck.reason
  void _r
}

const urlCheck: OutboundSsrfUrlResult = validateOutboundSsrfUrl('https://example.com', ['93.184.216.34'] as const)

if (!urlCheck.allowed) {
  type _UrlReason = Expect<Equal<typeof urlCheck.reason, OutboundSsrfBlockReason>>
  const _r: OutboundSsrfBlockReason = urlCheck.reason
  void _r
}

const originCheck: SameOriginCheckResult = verifySameOriginRequest({ headers: { origin: 'https://app.test' } as const }, { allowedOrigins: ['https://app.test'] as const })

if (!originCheck.allowed) {
  type _OriginReason = Expect<Equal<typeof originCheck.reason, SameOriginFailureReason>>
  const _r: SameOriginFailureReason = originCheck.reason
  void _r
}

const whCheck: InboundWebhookVerifyResult = verifyInboundWebhookSignature({
  rawBody: '{}',
  signatureHeader: 'v1=abc',
  timestampHeader: '1700000000',
  secrets: ['s1'] as const,
})

if (whCheck.valid) {
  const _idx: number = whCheck.matchedSecretIndex
  void _idx
}
else {
  type _WhReason = Expect<Equal<typeof whCheck.reason, InboundWebhookVerifyFailureReason>>
  const _r: InboundWebhookVerifyFailureReason = whCheck.reason
  void _r
}

declare const dpopRes: VerifyDpopProofResult

if (dpopRes.valid) {
  const _jkt: string = dpopRes.jkt
  const _jti: string = dpopRes.jti
  void [_jkt, _jti]
}
else {
  type _DpopReason = Expect<Equal<typeof dpopRes.reason, DpopVerifyFailureReason>>
  const _r: DpopVerifyFailureReason = dpopRes.reason
  void _r
}

void getPreviousAppKeys(keys)
void decrypt('cipher', decryptOpts)
void decrypt('cipher', 'primary', { previousKeys: keys })
void needsReencryption('cipher', { previousKeys: keys })
void [cookieOpts, mwOpts]
