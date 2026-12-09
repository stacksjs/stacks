import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * The account-settings actions over their auth helpers: what each accepts,
 * refuses and files. The helpers themselves are tested against a database in
 * core/auth/tests/account-self-service.test.ts and the credential sweeps.
 */

// Captured and restored for the reason PasskeyDestroyAction.test.ts gives.
const realAuth = { ...await import('@stacksjs/auth') }
const realOrm = { ...await import('@stacksjs/orm') }
const realEvents = { ...await import('@stacksjs/events') }
const realDatabase = { ...await import('@stacksjs/database/runtime') }
const realTokenRequest = { ...await import('../Auth/token-request') }
afterAll(() => {
  mock.module('@stacksjs/auth', () => realAuth)
  mock.module('@stacksjs/orm', () => realOrm)
  mock.module('@stacksjs/events', () => realEvents)
  mock.module('@stacksjs/database/runtime', () => realDatabase)
  mock.module('../Auth/token-request', () => realTokenRequest)
})

class EmailChangeError extends Error {
  constructor(message: string, readonly reason: string) { super(message) }
}
class SocialAccountError extends Error {
  constructor(message: string, readonly reason: string) { super(message) }
}

let fullAccess = true
const logged: string[] = []
const dispatched: string[] = []
const calls: Record<string, unknown[]> = {}
const record = (name: string, ...args: unknown[]) => { (calls[name] ??= []).push(args) }
let passwordOk = true
let changeResult: unknown = { success: true, keptTokenId: null }
let emailChangeFailure: EmailChangeError | null = null
const sessions = [
  { id: 'bs1:aaa', current: true, userAgent: 'This browser' },
  { id: 'bs1:bbb', current: false, userAgent: 'Old phone' },
]

mock.module('../Auth/token-request', () => ({ ...realTokenRequest, hasFullAccountAccess: async () => fullAccess }))
mock.module('@stacksjs/orm', () => ({ ...realOrm, logActivity: async (entry: { type: string }) => { logged.push(entry.type) } }))
mock.module('@stacksjs/events', () => ({ ...realEvents, dispatch: (name: string) => { dispatched.push(name) } }))
mock.module('@stacksjs/database/runtime', () => ({
  ...realDatabase,
  db: { updateTable: () => ({ set: (values: unknown) => ({ where: () => ({ execute: async () => { record('update', values) } }) }) }) },
}))
mock.module('@stacksjs/auth', () => ({
  ...realAuth,
  EmailChangeError,
  SocialAccountError,
  Auth: {
    currentAccessToken: async () => undefined,
    withVerifiedCredentials: async (credentials: { password: unknown }, issue: (user: { id: number }) => Promise<unknown>) => (passwordOk && credentials.password === 'right' ? issue({ id: 7 }) : null),
  },
  authCookieToken: () => 'bs1_cookie',
  changePassword: async (...args: unknown[]) => { record('changePassword', ...args); return changeResult },
  requestEmailChange: async (userId: number, email: unknown) => {
    if (emailChangeFailure)
      throw emailChangeFailure
    record('requestEmailChange', userId, email)
    return { email: String(email).toLowerCase(), expiresAt: new Date('2030-01-01T00:00:00Z') }
  },
  confirmEmailChange: async (token: unknown) => {
    if (token !== 'good')
      throw new EmailChangeError('This link has expired.', 'expired')
    return { userId: 7, previousEmail: 'old@example.com', email: 'new@example.com' }
  },
  browserSessions: async (userId: number, credential: string) => { record('browserSessions', userId, credential); return sessions },
  revokeBrowserSession: async (...args: unknown[]) => { record('revokeBrowserSession', ...args) },
  socialAccounts: async () => [{ id: 3, provider: 'github', email: null, linkedAt: null }],
  unlinkSocialAccount: async (_user: number, id: number) => {
    if (id === 9)
      throw new SocialAccountError('Disconnecting github would leave no way to sign in.', 'last-sign-in-method')
    if (id !== 3)
      throw new SocialAccountError('No such connected account.', 'not-found')
    return { id: 3, provider: 'github' }
  },
}))

type Handler = { handle: (request: unknown) => Promise<Response> }
const load = async (name: string): Promise<Handler> => (await import(`./${name}`)).default as unknown as Handler
const request = (body: Record<string, unknown> = {}, params: Record<string, string> = {}, accept = 'application/json') => ({
  user: async () => ({ id: 7, email: 'ada@example.com', name: 'Ada' }),
  get: (key: string) => body[key],
  getParam: (key: string) => params[key],
  headers: new Headers({ accept }),
})
const json = async (response: Response) => ({ status: response.status, body: await response.json() })

beforeEach(() => {
  fullAccess = true
  passwordOk = true
  changeResult = { success: true, keptTokenId: null }
  emailChangeFailure = null
  logged.length = 0
  dispatched.length = 0
  for (const key of Object.keys(calls)) delete calls[key]
})

describe('every account action', () => {
  it('refuses a scoped token and a signed-out request', async () => {
    fullAccess = false
    for (const name of ['UpdateProfileAction', 'UpdatePasswordAction', 'RequestEmailChangeAction', 'ListSessionsAction', 'RevokeSessionAction', 'ListSocialAccountsAction', 'UnlinkSocialAccountAction'])
      expect((await (await load(name)).handle(request())).status).toBe(403)
    fullAccess = true
    const signedOut = { ...request(), user: async () => undefined }
    expect((await (await load('UpdateProfileAction')).handle(signedOut)).status).toBe(401)
  })
})

describe('profile', () => {
  it('changes the name under the registration rule and files it', async () => {
    expect(await json(await (await load('UpdateProfileAction')).handle(request({ name: '  Ada   Lovelace ' })))).toEqual({ status: 200, body: { id: 7, name: 'Ada Lovelace', email: 'ada@example.com' } })
    expect(logged).toEqual(['account.profile_updated'])
    expect((await (await load('UpdateProfileAction')).handle(request({ name: 'x' }))).status).toBe(422)
    expect((await (await load('UpdateProfileAction')).handle(request({ name: 'Visit https://spam.example' }))).status).toBe(422)
  })
})

describe('password', () => {
  const body = { current_password: 'old password', password: 'a new password', password_confirmation: 'a new password' }

  it('changes it, keeps this browser signed in, files it and announces it', async () => {
    const response = await (await load('UpdatePasswordAction')).handle(request(body))
    expect(response.status).toBe(200)
    expect(calls.changePassword![0]).toEqual([7, 'old password', 'a new password', { keepSessionId: 'bs1_cookie' }])
    expect(logged).toEqual(['account.password_changed'])
    expect(dispatched).toEqual(['user:password-changed'])
  })

  it('refuses a mismatch, a reuse, a short password and a wrong current password as field errors', async () => {
    const action = await load('UpdatePasswordAction')
    expect((await json(await action.handle(request({ ...body, password_confirmation: 'other' })))).body.errors).toHaveProperty('password_confirmation')
    expect((await json(await action.handle(request({ ...body, password: 'old password', password_confirmation: 'old password' })))).body.errors).toHaveProperty('password')
    expect((await action.handle(request({ ...body, password: 'short', password_confirmation: 'short' }))).status).toBe(422)
    changeResult = { success: false, reason: 'invalid-current-password' }
    expect((await json(await action.handle(request(body)))).body.errors).toHaveProperty('current_password')
    expect(logged).toEqual([])
  })

  it('answers a password the policy refuses with the policy\'s own words (stacksjs/stacks#3604)', async () => {
    const action = await load('UpdatePasswordAction')
    for (const message of ['Password must be at least 12 characters.', 'This password has appeared in a data breach, so it is easy to guess. Choose a different one.', 'Choose a password different from your last 5 passwords.']) {
      changeResult = { success: false, reason: 'invalid-new-password', rule: 'min-length', message }
      expect(await json(await action.handle(request(body)))).toEqual({ status: 422, body: { message, errors: { password: [message] } } })
    }
    // A caller's own changePassword that gives no message still gets the form's.
    changeResult = { success: false, reason: 'invalid-new-password' }
    expect((await json(await action.handle(request(body)))).body.message).toBe('Password must be between 8 and 255 characters.')
    expect(logged).toEqual([])
  })
})

describe('email address', () => {
  it('asks for the password, then sends the link and answers 202', async () => {
    const action = await load('RequestEmailChangeAction')
    expect((await action.handle(request({ email: 'new@example.com', password: 'wrong' }))).status).toBe(422)
    expect(calls.requestEmailChange).toBeUndefined()
    const sent = await json(await action.handle(request({ email: 'New@example.com', password: 'right' })))
    expect(sent.status).toBe(202)
    expect(sent.body.email).toBe('new@example.com')
    expect(logged).toEqual(['account.email_change_requested'])
  })

  it('reports a taken or invalid address on the email field', async () => {
    emailChangeFailure = new EmailChangeError('Another account uses that email address.', 'taken')
    const refused = await json(await (await load('RequestEmailChangeAction')).handle(request({ email: 'bo@example.com', password: 'right' })))
    expect(refused).toEqual({ status: 422, body: { message: 'Another account uses that email address.', errors: { email: ['Another account uses that email address.'] } } })
  })

  it('applies a link, landing a browser on the configured page with the outcome', async () => {
    const action = await load('ConfirmEmailChangeAction')
    const landed = await action.handle(request({}, { token: 'good' }, 'text/html'))
    expect(landed.status).toBe(303)
    expect(landed.headers.get('location')).toBe('/?email_changed=1')
    expect(logged).toEqual(['account.email_changed'])
    expect(dispatched).toEqual(['user:email-changed'])
    const failed = await action.handle(request({}, { token: 'old' }, 'text/html'))
    expect(failed.headers.get('location')).toBe('/?email_changed=0&reason=expired')
    expect(await json(await action.handle(request({}, { token: 'old' })))).toEqual({ status: 422, body: { success: false, message: 'This link has expired.', reason: 'expired' } })
  })
})

describe('sessions', () => {
  it('lists them with this browser marked, never cached', async () => {
    const response = await (await load('ListSessionsAction')).handle(request())
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect((await response.json()).data).toEqual(sessions)
    expect(calls.browserSessions![0]).toEqual([7, 'bs1_cookie'])
  })

  it('signs another device out, but not this one or an unknown id', async () => {
    const action = await load('RevokeSessionAction')
    expect((await action.handle(request({}, { id: 'bs1:aaa' }))).status).toBe(422)
    expect((await action.handle(request({}, { id: 'bs1:zzz' }))).status).toBe(404)
    expect(calls.revokeBrowserSession).toBeUndefined()
    expect((await action.handle(request({}, { id: 'bs1:bbb' }))).status).toBe(200)
    expect(calls.revokeBrowserSession).toEqual([[7, 'bs1:bbb']])
    expect(logged).toEqual(['account.session_revoked'])
  })
})

describe('connected accounts', () => {
  it('disconnects one, refuses the last way in and an unknown id', async () => {
    const action = await load('UnlinkSocialAccountAction')
    expect(await json(await action.handle(request({}, { id: '3' })))).toEqual({ status: 200, body: { removed: true, provider: 'github' } })
    expect(logged).toEqual(['account.social_unlinked'])
    expect((await action.handle(request({}, { id: '9' }))).status).toBe(422)
    expect((await action.handle(request({}, { id: '4' }))).status).toBe(404)
    expect((await action.handle(request({}, { id: 'abc' }))).status).toBe(404)
  })
})
