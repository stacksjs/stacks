import { Buffer } from 'node:buffer'
import { generateKeyPairSync, sign } from 'node:crypto'
import { afterEach, describe, expect, it } from 'bun:test'
import {
  AppleProvider,
  assertSafePublicHttpsUrl,
  BlueskyPublishingDriver,
  clearSigningKeyCache,
  ConfigException,
  countText,
  exceedsLimit,
  FacebookProvider,
  GitHubProvider,
  GoogleProvider,
  graphemes,
  InstagramPublishingDriver,
  LINK_LENGTH,
  StacksIssuerProvider,
  Token,
  TwitterProvider,
  verifyIdToken,
} from '../src/index'

describe('socials text counting, graphemes & Token deep edge cases', () => {
  it('counts ZWJ emoji sequences, flags, and combining marks as single graphemes', () => {
    expect(graphemes('')).toBe(0)
    expect(graphemes('👨‍👩‍👧‍👦')).toBe(1) // family ZWJ sequence
    expect(graphemes('🇺🇸')).toBe(1) // regional indicator pair
    expect(graphemes('e\u0301')).toBe(1) // e + combining acute
    expect(countText('bluesky', '👨‍👩‍👧‍👦'.repeat(200))).toBe(200)
    expect(exceedsLimit('bluesky', '👨‍👩‍👧‍👦'.repeat(200), 300)).toBe(false)
    expect(exceedsLimit('bluesky', 'a'.repeat(301), 300)).toBe(true)
    // limit === 0 means unlimited
    expect(exceedsLimit('bluesky', 'a'.repeat(5000), 0)).toBe(false)
  })

  it('weights X (Twitter) CJK/emoji as 2, normalizes NFD to NFC, and counts URLs as LINK_LENGTH excluding trailing punctuation', () => {
    expect(countText('twitter', 'hello')).toBe(5)
    expect(countText('twitter', '日本語')).toBe(6) // 3 CJK chars * 2
    expect(countText('twitter', '👨‍👩‍👧‍👦')).toBe(2) // single emoji grapheme -> 2
    // NFD 'e\u0301' normalizes to NFC 'é' (codePoint <= 0x10FF -> weight 1)
    expect(countText('twitter', 'e\u0301')).toBe(1)
    // URL counts as LINK_LENGTH (23) regardless of actual length, trailing period stays outside link (+1)
    expect(countText('twitter', 'Visit https://example.com/very/long/path/that/exceeds/twenty/three.')).toBe('Visit '.length + LINK_LENGTH + 1)
    // Bare domain with common TLD also counts as link, while @mention domain does not
    expect(countText('twitter', 'stacksjs.com')).toBe(LINK_LENGTH)
    expect(countText('twitter', '@alice@example.com')).toBe('@alice@example.com'.length)
  })

  it('counts Mastodon remote mentions without server domain and respects custom instance linkLength', () => {
    expect(countText('mastodon', 'Hello @alice@mastodon.social!')).toBe('Hello @alice!'.length)
    expect(countText('mastodon', 'See https://stacksjs.com/docs', { linkLength: 10 })).toBe('See '.length + 10)
    // LinkedIn / default falls back to UTF-16 length
    expect(countText('linkedin', '😀')).toBe(2)
    expect(countText('threads', '😀')).toBe(1)
  })

  it('constructs Token with sensible defaults and explicit metadata', () => {
    const bare = new Token('acc_1')
    expect(bare.accessToken).toBe('acc_1')
    expect(bare.refreshToken).toBeNull()
    expect(bare.expiresIn).toBeNull()
    expect(bare.approvedScopes).toEqual([])

    const full = new Token('acc_2', 'ref_2', 3600, ['read', 'write'])
    expect(full.refreshToken).toBe('ref_2')
    expect(full.expiresIn).toBe(3600)
    expect(full.approvedScopes).toEqual(['read', 'write'])
  })
})

describe('socials OAuth, publishing, SSRF hardening & multi-alg id_token verification', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
    clearSigningKeyCache()
  })

  it('FacebookProvider and TwitterProvider honor configured instance scopes', async () => {
    const fb = new FacebookProvider({
      clientId: 'fb-client',
      clientSecret: 'fb-secret',
      redirectUrl: 'https://app.example.com/auth/facebook/cb',
    })
    fb.setScopes(['email', 'pages_show_list'])
    const fbUrl = new URL(await fb.withState('s1').getAuthUrl())
    expect(fbUrl.searchParams.get('scope')).toBe('email,pages_show_list')

    const tw = new TwitterProvider({
      clientId: 'tw-client',
      clientSecret: 'tw-secret',
      redirectUrl: 'https://app.example.com/auth/twitter/cb',
    })
    tw.setScopes(['tweet.read', 'tweet.write', 'offline.access'])
    const twUrl = new URL(await tw.withState('s2').getAuthUrl())
    expect(twUrl.searchParams.get('scope')).toBe('tweet.read tweet.write offline.access')
  })

  it('keeps secrets, access tokens, and comments out of query strings in Facebook, Google, and Instagram', async () => {
    const seen: Array<{ url: string, method: string, body: string, headers: Headers }> = []
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : null
      const url = req ? req.url : String(input)
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers ?? req?.headers)
      const body = typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : req && method !== 'GET'
            ? await req.clone().text()
            : ''
      seen.push({ url, method, body, headers })

      if (url.includes('/oauth/access_token'))
        return Response.json({ access_token: 'fb-tok', token_type: 'bearer', expires_in: 3600 })
      if (url.includes('/tokeninfo'))
        return Response.json({ aud: 'g-client', sub: 'g-1' })
      if (url.includes('/oauth2/v2/userinfo'))
        return Response.json({ id: 'g-1', email: 'g@example.com', verified_email: true, name: 'G', given_name: 'G', family_name: 'U', picture: '', locale: 'en' })
      if (url.includes('/comments'))
        return Response.json({ id: '12345' })
      return Response.json({})
    }) as unknown as typeof fetch

    // Facebook token exchange uses POST form body, never secret in URL
    const fb = new FacebookProvider({ clientId: 'fb-id', clientSecret: 'TOP-SECRET-FB', redirectUrl: 'https://app.example.com/cb' })
    expect(await fb.getAccessToken('auth-code-1')).toBe('fb-tok')
    expect(seen[0]!.method).toBe('POST')
    expect(seen[0]!.url).not.toContain('TOP-SECRET-FB')
    expect(seen[0]!.url).not.toContain('auth-code-1')
    expect(new URL(seen[0]!.url).search).toBe('')
    expect(seen[0]!.body).toContain('TOP-SECRET-FB')

    // Google tokeninfo uses POST + Authorization header, never access_token in URL
    seen.length = 0
    const google = new GoogleProvider({ clientId: 'g-client', clientSecret: 'g-sec', redirectUrl: 'https://app.example.com/cb' })
    await google.getUserByToken('ya29.SECRET-GOOGLE-TOKEN')
    expect(seen[0]!.method).toBe('POST')
    expect(seen[0]!.url).not.toContain('SECRET-GOOGLE-TOKEN')
    expect(new URL(seen[0]!.url).search).toBe('')
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer ya29.SECRET-GOOGLE-TOKEN')

    // Instagram createComment sends message in POST body, never in URL query string
    seen.length = 0
    const ig = new InstagramPublishingDriver()
    expect(await ig.createComment({ handle: 'h', did: '1', accessToken: 'IG-AT' }, '987654', 'Private comment text')).toBe('12345')
    expect(seen[0]!.method).toBe('POST')
    expect(seen[0]!.url).not.toContain('Private')
    expect(new URL(seen[0]!.url).search).toBe('')
    expect(new URLSearchParams(seen[0]!.body).get('message')).toBe('Private comment text')
  })

  it('GitHubProvider sends Accept: application/json and falls back to profile email on 403 from /user/emails', async () => {
    let tokenAcceptHeader: string | null = null
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : null
      const url = req ? req.url : String(input)
      const headers = new Headers(init?.headers ?? req?.headers)
      if (url.includes('/login/oauth/access_token')) {
        tokenAcceptHeader = headers.get('accept')
        return Response.json({ access_token: 'gho_token123', token_type: 'bearer', scope: 'read:user' })
      }
      if (url.endsWith('/user'))
        return Response.json({ id: 42, login: 'octocat', name: 'Octo Cat', email: 'public@example.com', avatar_url: 'https://avatars.example.com/42' })
      if (url.endsWith('/user/emails'))
        return Response.json({ message: 'Resource not accessible by integration' }, { status: 403 })
      throw new Error(`Unexpected GitHub URL: ${url}`)
    }) as unknown as typeof fetch

    const gh = new GitHubProvider({ clientId: 'gh-id', clientSecret: 'gh-secret', redirectUrl: 'https://app.example.com/cb' })
    expect(await gh.getAccessToken('gh-code')).toBe('gho_token123')
    expect(tokenAcceptHeader).toBe('application/json')

    const user = await gh.getUserByToken('gho_token123')
    expect(user.id).toBe('42')
    expect(user.email).toBe('public@example.com')
    expect(user.emailVerified).toBeNull()
  })

  it('BlueskyPublishingDriver honors remote media[].url via fetchImage', async () => {
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
      0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x08,
    ])
    const fetchedUrls: string[] = []
    let uploadedBlobCount = 0
    let createdRecord: Record<string, unknown> | null = null

    const driver = new BlueskyPublishingDriver({
      fetcher: (async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('com.atproto.repo.uploadBlob')) {
          uploadedBlobCount += 1
          return Response.json({ blob: { $type: 'blob', ref: { $link: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku' }, mimeType: 'image/png', size: pngBytes.length } })
        }
        if (url.includes('com.atproto.repo.createRecord')) {
          createdRecord = JSON.parse(String(init?.body))
          return Response.json({ uri: 'at://did:plc:abc123/app.bsky.feed.post/3test', cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku' })
        }
        throw new Error(`Unexpected Bluesky request: ${url}`)
      }) as typeof fetch,
    })
    driver.fetchImage = async (url) => {
      fetchedUrls.push(url)
      return { bytes: pngBytes, mimeType: 'image/png' }
    }

    await driver.publish(
      { did: 'did:plc:abc123', handle: 'alice.bsky.social', accessToken: 'bsky-jwt' },
      { text: 'Remote image test', media: [{ url: 'https://cdn.example.com/photo.png', altText: 'A photo' }] },
    )

    expect(fetchedUrls).toEqual(['https://cdn.example.com/photo.png'])
    expect(uploadedBlobCount).toBe(1)
    expect((createdRecord as any)?.record?.embed?.$type).toBe('app.bsky.embed.images')
    expect((createdRecord as any)?.record?.embed?.images?.[0]?.alt).toBe('A photo')
    expect((createdRecord as any)?.record?.embed?.images?.[0]?.aspectRatio).toEqual({ width: 16, height: 8 })
  })

  it('hardens Apple, StacksIssuer, and JWKS URLs with HTTPS/public-origin SSRF guards, timeouts, and redirect: error', async () => {
    expect(() => assertSafePublicHttpsUrl('https://issuer.example.com/keys')).not.toThrow()
    for (const bad of [
      'http://issuer.example.com/keys',
      'https://127.0.0.1/keys',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/keys',
      'https://[::1]/keys',
      'https://[::ffff:127.0.0.1]/keys',
      'https://localhost/keys',
      'https://user:pass@issuer.example.com/keys',
    ]) {
      expect(() => assertSafePublicHttpsUrl(bad)).toThrow()
    }

    // StacksIssuer rejects private/HTTP issuer and userInfoUrl in validateConfig
    const badIssuer = new StacksIssuerProvider({
      issuer: 'http://127.0.0.1:8080/oauth',
      clientId: 'id',
      clientSecret: 'sec',
      redirectUrl: 'https://app.example.com/cb',
      userInfoUrl: 'https://hq.example.com/me',
    })
    await expect(badIssuer.getAuthUrl()).rejects.toThrow(ConfigException)

    // StacksIssuer sends redirect: 'error' and AbortSignal timeout on fetch
    let seenInit: RequestInit | undefined
    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      seenInit = init
      return Response.json({ sub: 'u1', email: 'u@example.com' })
    }) as typeof fetch
    const goodIssuer = new StacksIssuerProvider({
      issuer: 'https://hq.example.com/oauth',
      clientId: 'id',
      clientSecret: 'sec',
      redirectUrl: 'https://app.example.com/cb',
      userInfoUrl: 'https://hq.example.com/me',
    })
    await goodIssuer.getClaims('at')
    expect(seenInit?.redirect).toBe('error')
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal)

    // AppleProvider sends redirect: 'error' and AbortSignal timeout on token exchange
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const apple = new AppleProvider({
      clientId: 'org.example.web',
      clientSecret: '',
      redirectUrl: 'https://app.example.com/cb',
      teamId: 'TEAM123456',
      keyId: 'KEY1234567',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    })
    let appleInit: RequestInit | undefined
    globalThis.fetch = (async (_input: any, init?: RequestInit) => {
      appleInit = init
      return Response.json({ id_token: 'tok.tok.tok' })
    }) as typeof fetch
    await apple.getAccessToken('code-1')
    expect(appleInit?.redirect).toBe('error')
    expect(appleInit?.signal).toBeInstanceOf(AbortSignal)
  })

  it('verifyIdToken supports ES256, RS384, and RS512 via Web Crypto and rejects algorithm/key confusion', async () => {
    const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
    const now = 1_760_000_000_000
    const claims = {
      iss: 'https://multi-alg.example',
      aud: 'app-client',
      sub: 'user-99',
      exp: Math.floor(now / 1000) + 600,
      iat: Math.floor(now / 1000) - 5,
    }

    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const rsaJwk = rsa.publicKey.export({ format: 'jwk' }) as { n: string, e: string }
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const ecJwk = ec.publicKey.export({ format: 'jwk' }) as { crv: string, x: string, y: string }

    globalThis.fetch = (async () => Response.json({
      keys: [
        { kty: 'RSA', kid: 'rsa-384', use: 'sig', alg: 'RS384', n: rsaJwk.n, e: rsaJwk.e },
        { kty: 'RSA', kid: 'rsa-512', use: 'sig', alg: 'RS512', n: rsaJwk.n, e: rsaJwk.e },
        { kty: 'EC', kid: 'ec-256', use: 'sig', alg: 'ES256', crv: ecJwk.crv, x: ecJwk.x, y: ecJwk.y },
      ],
    })) as unknown as typeof fetch

    const opts = { jwksUrl: 'https://multi-alg.example/jwks', issuer: 'https://multi-alg.example', audience: 'app-client', now }

    // RS384
    const h384 = b64url({ alg: 'RS384', kid: 'rsa-384', typ: 'JWT' })
    const p = b64url(claims)
    const sig384 = sign('sha384', Buffer.from(`${h384}.${p}`), rsa.privateKey).toString('base64url')
    expect((await verifyIdToken(`${h384}.${p}.${sig384}`, opts)).sub).toBe('user-99')

    // RS512
    const h512 = b64url({ alg: 'RS512', kid: 'rsa-512', typ: 'JWT' })
    const sig512 = sign('sha512', Buffer.from(`${h512}.${p}`), rsa.privateKey).toString('base64url')
    expect((await verifyIdToken(`${h512}.${p}.${sig512}`, opts)).sub).toBe('user-99')

    // ES256 (IEEE P1363 raw r||s signature)
    const hes256 = b64url({ alg: 'ES256', kid: 'ec-256', typ: 'JWT' })
    const sigEs256 = sign('sha256', Buffer.from(`${hes256}.${p}`), { key: ec.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    expect((await verifyIdToken(`${hes256}.${p}.${sigEs256}`, opts)).sub).toBe('user-99')

    // Reject alg mismatch against pinned JWK alg (e.g. RS256 token claiming rsa-384 key)
    const hMismatch = b64url({ alg: 'RS256', kid: 'rsa-384', typ: 'JWT' })
    const sigMismatch = sign('sha256', Buffer.from(`${hMismatch}.${p}`), rsa.privateKey).toString('base64url')
    await expect(verifyIdToken(`${hMismatch}.${p}.${sigMismatch}`, opts)).rejects.toThrow('pinned to RS384')

    // Reject kty mismatch (ES256 token referencing RSA key)
    const hKtyMismatch = b64url({ alg: 'ES256', kid: 'rsa-384', typ: 'JWT' })
    await expect(verifyIdToken(`${hKtyMismatch}.${p}.${sigEs256}`, opts)).rejects.toThrow('expected EC')

    // Reject private JWKS URL (SSRF)
    await expect(verifyIdToken(`${hes256}.${p}.${sigEs256}`, { ...opts, jwksUrl: 'https://127.0.0.1/jwks' })).rejects.toThrow('public host')
  })
})
