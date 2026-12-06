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
  socialHandoffCodeRedirect: () => new Response(null, { status: 303, headers: { location: '/#code' } }),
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
  createSessionHandoff: async () => ({ code: 'c' }),
}))
mock.module('@stacksjs/orm', () => ({ ...realOrm, logActivity: async (entry: { type: string }) => { logged.push(entry.type) } }))

const redirectAction = (await import('./SocialRedirectAction')).default as unknown as { handle: (r: unknown) => Promise<Response> }
const callbackAction = (await import('./SocialCallbackAction')).default as unknown as { handle: (r: unknown) => Promise<Response> }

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
    expect(response.headers.get('location')).toBe('/#code')
    expect(signedIn).toHaveLength(1)
    expect(linked).toEqual([])
  })
})
