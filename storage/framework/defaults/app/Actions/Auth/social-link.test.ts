import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * Connecting a provider account from account settings (`?intent=link`): the
 * redirect records who asked, and the callback links for that same signed-in
 * user instead of signing anyone in.
 */

const realAuth = { ...await import('@stacksjs/auth') }
const realOrm = { ...await import('@stacksjs/orm') }
const realSocials = { ...await import('@stacksjs/socials') }
afterAll(() => {
  mock.module('@stacksjs/auth', () => realAuth)
  mock.module('@stacksjs/orm', () => realOrm)
  mock.module('@stacksjs/socials', () => realSocials)
})

class SocialAccountError extends Error {
  constructor(message: string, readonly reason: string) { super(message) }
}

let visitor: { id: number } | undefined
let flowData: Record<string, unknown> = {}
let issued: Record<string, unknown> | undefined
let linkRefusal: SocialAccountError | null = null
const linked: unknown[] = []
const signedIn: unknown[] = []
const logged: string[] = []
const handoffCalls: unknown[] = []
const codeRedirectCalls: unknown[] = []

const driver = {
  withState: () => driver,
  withCodeVerifier: () => driver,
  with: () => driver,
  getAuthUrl: async () => 'https://github.com/login/oauth/authorize?state=s',
  getAccessToken: async () => 'provider-token',
  getUserByToken: async () => ({ id: 'gh-42', email: 'ada@users.github.example', name: 'Ada', raw: {} }),
}

mock.module('@stacksjs/socials', () => ({
  ...realSocials,
  isSocialProviderConfigured: (name: string) => name === 'github',
  socialProvider: () => driver,
  SOCIAL_PROVIDERS: { github: { pkce: false, nonce: false, postCallback: false } },
  issueOAuthFlow: async (options: { data: Record<string, unknown> }) => { issued = options.data; return { state: 's', cookie: 'flow=1' } },
  consumeOAuthFlow: async () => ({ data: flowData }),
  readOAuthFlowCookie: () => 'secret',
  clearOAuthFlowCookie: async () => 'flow=; Max-Age=0',
  socialHandoffFailureRedirect: (reason: string) => new Response(null, { status: 303, headers: { location: `/login?social_error=${encodeURIComponent(reason)}` } }),
  socialHandoffCodeRedirect: (code: string, options?: Record<string, unknown>) => {
    codeRedirectCalls.push({ code, options })
    return new Response(null, { status: 303, headers: { location: `${options?.redirectTo ?? '/'}#code` } })
  },
}))
mock.module('@stacksjs/auth', () => ({
  ...realAuth,
  SocialAccountError,
  optionalRequestUser: async () => visitor,
  linkSocialAccount: async (...args: unknown[]) => {
    if (linkRefusal)
      throw linkRefusal
    linked.push(args)
  },
  resolveSocialSignIn: async (...args: unknown[]) => { signedIn.push(args); return { userId: 99 } },
  createSessionHandoff: async (...args: unknown[]) => {
    handoffCalls.push(args)
    return { code: 'c', cookie: null }
  },
}))
mock.module('@stacksjs/orm', () => ({ ...realOrm, logActivity: async (entry: { type: string }) => { logged.push(entry.type) } }))

const redirectAction = (await import('./SocialRedirectAction')).default as unknown as { handle: (r: unknown) => Promise<Response> }
const callbackAction = (await import('./SocialCallbackAction')).default as unknown as { handle: (r: unknown) => Promise<Response> }
const { configuredSocialReturnSchemes, safeHandoffChallenge, safeSocialReturnPath } = await import('./social-flow')

const request = (query: Record<string, string>, headers: Record<string, string> = {}) => ({
  method: 'GET',
  get: (key: string) => query[key],
  getParam: (key: string) => (key === 'provider' ? 'github' : undefined),
  headers: new Headers(headers),
})

beforeEach(() => {
  visitor = { id: 7 }
  flowData = {}
  issued = undefined
  linkRefusal = null
  linked.length = 0
  signedIn.length = 0
  logged.length = 0
  handoffCalls.length = 0
  codeRedirectCalls.length = 0
})

describe('starting a connect', () => {
  it('records the signed-in user in the flow', async () => {
    const response = await redirectAction.handle(request({ intent: 'link', redirect_to: '/settings/security' }, { 'sec-fetch-site': 'same-origin' }))
    expect(response.status).toBe(302)
    expect(issued).toEqual({ redirectTo: '/settings/security', linkUserId: 7 })
  })

  it('refuses a visitor who is not signed in, and a connect started by another site', async () => {
    visitor = undefined
    expect((await redirectAction.handle(request({ intent: 'link' }))).status).toBe(401)
    visitor = { id: 7 }
    expect((await redirectAction.handle(request({ intent: 'link' }, { 'sec-fetch-site': 'cross-site' }))).status).toBe(403)
    expect(issued).toBeUndefined()
  })

  it('leaves an ordinary sign-in alone', async () => {
    await redirectAction.handle(request({}))
    expect(issued).toEqual({})
  })
})

describe('finishing a connect', () => {
  const callback = () => callbackAction.handle(request({ state: 's', code: 'code' }))

  it('links the provider account to the user who started it and lands back on settings', async () => {
    flowData = { linkUserId: 7, redirectTo: '/settings/security' }
    const response = await callback()
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/settings/security?social_linked=github')
    expect(linked).toEqual([[7, 'github', expect.objectContaining({ id: 'gh-42' })]])
    expect(signedIn).toEqual([])
    expect(logged).toEqual(['account.social_linked'])
  })

  it('refuses when someone else is signed in by the time the provider returns', async () => {
    flowData = { linkUserId: 7, redirectTo: '/settings/security' }
    visitor = { id: 8 }
    const response = await callback()
    expect(response.headers.get('location')).toStartWith('/settings/security?social_error=')
    expect(linked).toEqual([])
  })

  it('reports an account linked elsewhere on the settings page', async () => {
    flowData = { linkUserId: 7 }
    linkRefusal = new SocialAccountError('That github account is already connected to a different account here.', 'linked-elsewhere')
    const location = new URL((await callback()).headers.get('location')!, 'https://app.example')
    expect(location.pathname).toBe('/')
    expect(location.searchParams.get('social_error')).toBe('That github account is already connected to a different account here.')
    expect(logged).toEqual([])
  })

  it('signs in as before when the flow is not a connect', async () => {
    const response = await callback()
    // A web hand-off lands on the login page, which redeems the code; '/'
    // has nothing that would (see `handoffLanding`).
    expect(response.headers.get('location')).toBe('/login#code')
    expect(signedIn).toHaveLength(1)
    expect(linked).toEqual([])
    expect(handoffCalls).toEqual([[99, { bindTo: 'cookie' }]])
  })
})

describe('native custom-scheme return path and PKCE handoff_challenge', () => {
  const validChallenge = '0123456789abcdef'.repeat(4)

  it('collects configured schemes from mobile, desktop, and auth config while blocking dangerous schemes', () => {
    const schemes = configuredSocialReturnSchemes({
      auth: { socials: { allowedReturnSchemes: ['myapp', 'javascript', 'https'] } },
      mobile: {
        ios: { scheme: 'tipami-ios', urlSchemes: ['tipami'] },
        android: { scheme: 'tipami-android', urlSchemes: ['tipami', 'data'] },
      },
      desktop: { macos: { urlSchemes: ['tipami-mac'] } },
    })

    expect(schemes).toEqual(['myapp', 'tipami-ios', 'tipami', 'tipami-android', 'tipami-mac'])
  })

  it('accepts configured custom schemes and rejects unconfigured or unsafe schemes in safeSocialReturnPath', () => {
    expect(safeSocialReturnPath('tipami://auth/callback', { allowedSchemes: ['tipami'] })).toBe('tipami://auth/callback')
    expect(safeSocialReturnPath('tipami://auth/callback', { allowedSchemes: [] })).toBeNull()
    expect(safeSocialReturnPath('https://evil.example/cb', { allowedSchemes: ['https'] })).toBeNull()
    expect(safeSocialReturnPath('javascript:alert(1)', { allowedSchemes: ['javascript'] })).toBeNull()
    expect(safeSocialReturnPath('tipami://user:pass@auth/cb', { allowedSchemes: ['tipami'] })).toBeNull()
  })

  it('validates handoff_challenge as 64 lowercase hex characters', () => {
    expect(safeHandoffChallenge(validChallenge)).toBe(validChallenge)
    expect(safeHandoffChallenge('not-hex')).toBeNull()
    expect(safeHandoffChallenge('A'.repeat(64))).toBeNull()
  })

  it('stores handoff_challenge in OAuth state and rejects malformed challenges on redirect', async () => {
    const ok = await redirectAction.handle(request({ handoff_challenge: validChallenge }))
    expect(ok.status).toBe(302)
    expect(issued).toEqual({ handoffChallenge: validChallenge })

    issued = undefined
    const bad = await redirectAction.handle(request({ handoff_challenge: 'too-short' }))
    expect(bad.status).toBe(400)
    expect(issued).toBeUndefined()
  })

  it('mints a challenge-bound session handoff when handoffChallenge is present in flow state', async () => {
    flowData = { handoffChallenge: validChallenge }
    await callbackAction.handle(request({ state: 's', code: 'code' }))
    expect(handoffCalls).toEqual([[99, { bindTo: { challenge: validChallenge } }]])
  })
})
