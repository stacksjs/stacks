import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * "Sign in with a passkey" on the framework login (stacksjs/mapshq#72).
 *
 * `useAuth().loginWithPasskey` runs the discoverable ceremony against the
 * passkey routes and stores the session the way a password login does. The
 * browser half is mocked: the server half has its own tests.
 */

const startAuthentication = mock(async (_options: unknown) => ({ id: 'cred-1', type: 'public-key', response: {} }))
mock.module('@stacksjs/auth/passkeys-browser', () => ({
  startAuthentication,
  browserSupportsWebAuthn: () => true,
}))

const { useAuth } = await import('../../storage/framework/defaults/functions/auth')

const originalFetch = globalThis.fetch
const originalRequestAnimationFrame = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')

beforeEach(() => {
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (callback: FrameRequestCallback) => {
      callback(performance.now())
      return 1
    },
  })
  startAuthentication.mockClear()
  useAuth().token.value = ''
  useAuth().user.value = null
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalRequestAnimationFrame)
    Object.defineProperty(globalThis, 'requestAnimationFrame', originalRequestAnimationFrame)
  else
    Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
})

describe('passkey sign-in', () => {
  it('runs the ceremony and stores the session', async () => {
    const options = { challenge: 'abc', rpId: 'example.test' }
    const fetchMock = mock(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const path = String(input)
      if (path.endsWith('/auth/passkeys/authentication/options'))
        return Response.json({ ceremony: 'cer-1', options })
      return Response.json({ token: 'passkey-token', user: { id: 7, email: 'a@example.test', name: 'A' }, expires_in: 3600, remembered: true })
    })
    globalThis.fetch = fetchMock as typeof fetch

    const result = await useAuth().loginWithPasskey(true)

    expect(result).toMatchObject({ token: 'passkey-token' })
    expect(startAuthentication).toHaveBeenCalledWith(options)
    const [path, init] = fetchMock.mock.calls[1]
    expect(String(path)).toEndWith('/auth/passkeys/authentication')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ ceremony: 'cer-1', credential: { id: 'cred-1', type: 'public-key', response: {} }, remember: true })
    // Same-origin browser sessions stay cookie-backed instead of retaining the bearer token in client state.
    expect(useAuth().token.value).toBe('')
    expect(useAuth().isAuthenticated.value).toBe(true)
    expect(useAuth().user.value).toMatchObject({ id: 7 })
  })

  it('answers the server\'s error and stores nothing when the passkey is refused', async () => {
    globalThis.fetch = mock(async (input: RequestInfo | URL) => String(input).endsWith('/options')
      ? Response.json({ ceremony: 'cer-2', options: { challenge: 'x' } })
      : Response.json({ error: 'Unknown credential' }, { status: 400 })) as typeof fetch

    expect(await useAuth().loginWithPasskey()).toEqual({ error: 'Unknown credential' })
    expect(useAuth().token.value).toBe('')
  })

  it('does not open the browser prompt when passkeys are off', async () => {
    globalThis.fetch = mock(async () => new Response(null, { status: 404 })) as typeof fetch

    expect(await useAuth().loginWithPasskey()).toEqual({ error: 'Passkey sign-in is not available.' })
    expect(startAuthentication).not.toHaveBeenCalled()
  })
})

describe('passkey button wiring', () => {
  const auth = resolve('storage/framework/defaults/resources')
  const read = (path: string): string => readFileSync(resolve(auth, path), 'utf8')

  it('is shown by the login page only when auth.passkeys.enabled is on', () => {
    const page = read('views/login.stx')
    expect(page).toContain('config.auth?.passkeys?.enabled')
    expect(page).toContain('<LoginDashboard passkeys="{{ passkeys }}">')
  })

  it('is offered by the card and handled by the container', () => {
    const card = read('components/Dashboard/Auth/Login.stx')
    const container = read('components/Dashboard/Auth/LoginDashboard.stx')
    // Shown, and in the first paint when the app turned passkeys on: the
    // container says so as the server knows it, then binds what the browser
    // can actually do.
    expect(card).toContain(':show="showPasskey()"')
    expect(card).toContain('@if(ssrShowPasskey)x-no-cloak@endif')
    expect(container).toContain('show-passkey="{{ ssrPasskeys ? \'true\' : \'\' }}"')
    expect(card).toContain('emit(\'passkey\'')
    expect(container).toContain('@passkey="handlePasskey"')
    expect(container).toContain('browserSupportsWebAuthn()')
    expect(container).toContain('loginWithPasskey(')
  })
})
