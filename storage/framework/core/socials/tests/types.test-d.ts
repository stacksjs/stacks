import type {
  BlueskyPublishingDriver,
  LinkedInPublishingDriver,
  PostExternalEmbed,
  PostMediaItem,
  PostReplyRef,
  PublishPostInput,
  SocialHandoffOptions,
  SocialMediaMimeType,
  SocialProviderName,
  SocialUser,
  TwitterPublishingDriver,
  VerifyIdTokenOptions,
} from '../src/index'
import {
  driverOptions,
  isSafeHandoffTarget,
  isSocialProviderConfigured,
  isVerifiedSocialEmail,
  publishingDriver,
  socialProvider,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// isVerifiedSocialEmail acts as a type guard narrowing emailVerified to literal `true`
declare const user: SocialUser | null

if (isVerifiedSocialEmail(user)) {
  type _Verified = Expect<Equal<typeof user.emailVerified, true>>
  const _ok: _Verified = true
  void _ok
}

// isSocialProviderConfigured acts as a type guard narrowing unknown to SocialProviderName
declare const rawProvider: unknown

if (isSocialProviderConfigured(rawProvider)) {
  type _Narrowed = Expect<Equal<typeof rawProvider, SocialProviderName>>
  const _ok: _Narrowed = true
  void _ok
}

// publishingDriver narrows return type to the concrete platform driver
const _bsky = () => publishingDriver('bluesky')
const _li = () => publishingDriver('linkedin')
const _tw = () => publishingDriver('twitter')
type _BskyDriver = Expect<Equal<ReturnType<typeof _bsky>, BlueskyPublishingDriver>>
type _LiDriver = Expect<Equal<ReturnType<typeof _li>, LinkedInPublishingDriver>>
type _TwDriver = Expect<Equal<ReturnType<typeof _tw>, TwitterPublishingDriver>>

// Readonly tuples/records in handoff, id-token, and driverOptions
const _handoffOpts: SocialHandoffOptions = { allowedHosts: ['app.example.com'] as const, allowedSchemes: ['myapp'] as const }
const _safeHandoff: boolean = isSafeHandoffTarget('/home', ['app.example.com'] as const, ['myapp'] as const)
const _idOpts: VerifyIdTokenOptions = {
  jwksUrl: 'https://accounts.google.com/.well-known/jwks.json',
  issuer: ['accounts.google.com', 'https://accounts.google.com'] as const,
  audience: ['client-1'] as const,
}
const _drvOpts = driverOptions('bluesky', { service: 'https://pds.example.com' } as const)
void [_bsky, _li, _tw, _handoffOpts, _safeHandoff, _idOpts, _drvOpts]

// socialProvider provides literal autocomplete while accepting unknown inputs
const _p1 = () => socialProvider('github')
const _p2 = () => socialProvider(rawProvider)
void _p1
void _p2

// Named media/embed/reply types and readonly arrays on PublishPostInput
const _mime: SocialMediaMimeType = 'image/webp'
const _media: PostMediaItem = { url: 'https://example.com/a.webp', mimeType: _mime, altText: 'Banner' }
const _embed: PostExternalEmbed = { uri: 'https://stacksjs.com', title: 'Stacks' }
const _reply: PostReplyRef = { root: { uri: 'at://1', cid: 'c1' }, parent: { uri: 'at://1', cid: 'c1' } }

const _post: PublishPostInput = {
  text: 'Hello',
  langs: ['en'] as const,
  media: [_media] as const,
  external: _embed,
  reply: _reply,
  facets: [] as const,
}
void _post

type _All = [_BskyDriver, _LiDriver, _TwDriver]
export type { _All, PostExternalEmbed, PostMediaItem, PostReplyRef }
