import { afterAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'

// The security events these actions announce (stacksjs/stacks#3608): a token
// made by hand, a token revoked, and signing out everywhere. Each is announced
// once, and only when it happened.
//
// `mock.module` is process-wide and bun runs a directory in one process, so the
// real module is captured (spread: the mock patches the live namespace) and put
// back afterwards, as PasskeyDestroyAction.test.ts does.
const realAuth = { ...await import('@stacksjs/auth') }
afterAll(() => {
  mock.module('@stacksjs/auth', () => realAuth)
})

let announced: Array<[string, unknown]> = []
let callerToken: { id: number, scopes: string[] } | null = null
let mintFails = false

mock.module('@stacksjs/auth', () => ({
  announceSecurityEvent: (event: string, payload: unknown) => { announced.push([event, payload]) },
  currentAccessToken: async () => callerToken,
  createToken: async (_userId: number, name: string, scopes: string[]) => {
    if (mintFails) throw new Error('the database is gone')
    return { plainTextToken: 'plain', accessToken: { id: 42, name, scopes, expiresAt: null }, expiresIn: 3600 }
  },
  tokens: async () => [{ id: 42, name: 'ci' }, { id: 43, name: 'this session' }],
  revokeTokenById: async () => {},
  revokeAllTokens: async () => {},
  sessionDestroyAll: async () => {},
  revokeRememberTokens: async () => {},
  getDefaultRememberTokenStore: () => ({}),
  clearAuthCookie: () => 'token=; Max-Age=0',
  clearRememberCookie: () => 'remember=; Max-Age=0',
}))

type Handler = { handle: (request: unknown) => Promise<Response> }
const create = (await import('./CreateTokenAction')).default as unknown as Handler
const revoke = (await import('./RevokeTokenAction')).default as unknown as Handler
const logoutAll = (await import('./LogoutAllAction')).default as unknown as Handler

function request(fields: Record<string, unknown> = {}, id = '42') {
  return {
    url: 'http://localhost/api/tokens',
    headers: new Headers(),
    user: async () => ({ id: 1 }),
    get: (key: string) => fields[key],
    getParam: () => id,
    validate: async () => {},
  }
}

beforeEach(() => {
  announced = []
  callerToken = null
  mintFails = false
})

describe('a token made by hand', () => {
  it('is announced once', async () => {
    expect((await create.handle(request({ name: 'ci' }))).status).toBe(200)
    expect(announced).toEqual([['user:token-created', { id: 1, tokenId: 42, name: 'ci' }]])
  })

  it('is not announced when it was refused or never made', async () => {
    callerToken = { id: 43, scopes: ['read'] }
    expect((await create.handle(request({ name: 'ci', scopes: ['*'] }))).status).toBe(403)
    callerToken = null
    mintFails = true
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await create.handle(request({ name: 'ci' }))).status).toBe(500)
      expect(logged).toHaveBeenCalledTimes(1)
    }
    finally {
      logged.mockRestore()
    }
    expect(announced).toEqual([])
  })
})

describe('a token revoked', () => {
  it('is announced once', async () => {
    expect((await revoke.handle(request())).status).toBe(200)
    expect(announced).toEqual([['user:token-revoked', { id: 1, tokenId: 42, name: 'ci' }]])
  })

  it('is not announced when nothing was revoked', async () => {
    expect((await revoke.handle(request({}, '99'))).status).toBe(404)
    callerToken = { id: 42, scopes: ['*'] }
    expect((await revoke.handle(request())).status).toBe(400)
    expect(announced).toEqual([])
  })
})

describe('signing out everywhere', () => {
  it('is announced once, as a sign-out from every device', async () => {
    expect((await logoutAll.handle(request())).status).toBe(200)
    expect(announced).toEqual([['user:logged-out', { id: 1, everywhere: true }]])
  })
})
