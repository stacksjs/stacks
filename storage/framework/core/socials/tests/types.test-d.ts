import type {
  PostExternalEmbed,
  PostMediaItem,
  PostReplyRef,
  PublishPostInput,
  SocialMediaMimeType,
  SocialProviderName,
  SocialUser,
} from '../src/index'
import { isSocialProviderConfigured, isVerifiedSocialEmail, socialProvider } from '../src/index'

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

export type { PostExternalEmbed, PostMediaItem, PostReplyRef }
