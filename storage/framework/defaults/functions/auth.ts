import type { Ref } from '@stacksjs/stx'
import type { AuthMessageKey, PartialAuthMessages } from './auth-i18n'
import type { AuthUser, LoginError, LoginResponse, LoginResult, MeResponse, RegisterCredentials, RegisterError, RegisterResponse, ResponseError, TwoFactorLoginChallenge, UserData } from '../types/dashboard'
import { startAuthentication } from '@stacksjs/auth/passkeys-browser'
import { withCsrfHeader } from '@stacksjs/browser/composables/csrf'
import { readSessionHandoffCode, stripSessionHandoff } from '@stacksjs/composables/session-handoff'
import { useStorage } from '@stacksjs/browser/composables/useStorage'
import { ref } from '@stacksjs/stx'
import { resolveApiBaseUrl } from './api-url'
import { authMessage } from './auth-i18n'

interface SharedDashboardAuthState {
  token: ReturnType<typeof useStorage<string>>
  user: ReturnType<typeof useStorage<UserData | null>>
  isAuthenticated: Ref<boolean>
}

const AUTH_STATE_KEY = Symbol.for('stacks.dashboard.authState')
const sharedGlobal = globalThis as typeof globalThis & { [AUTH_STATE_KEY]?: SharedDashboardAuthState }

function resolveSharedAuthState(): SharedDashboardAuthState {
  if (!sharedGlobal[AUTH_STATE_KEY]) {
    sharedGlobal[AUTH_STATE_KEY] = {
      token: useStorage('token', ''),
      user: useStorage<UserData | null>('user', null, undefined, {
        serializer: {
          read: (v: string): UserData | null => {
            try {
              return v ? (JSON.parse(v) as UserData | null) : null
            }
            catch {
              return null
            }
          },
          write: (v: UserData | null): string => JSON.stringify(v),
        },
      }),
      isAuthenticated: ref(false),
    }
  }
  return sharedGlobal[AUTH_STATE_KEY]!
}

const { token, user, isAuthenticated } = resolveSharedAuthState()

// The framework's auth routes are intentionally mounted at /login,
// /register, /me, and /logout rather than under the generated /api surface.
function authBaseUrl(): string {
  return resolveApiBaseUrl('')
}

function isAuthCsrfFailure(status: number, bodyText: string): boolean {
  if (status === 419)
    return true
  if (status !== 403 || !bodyText)
    return false
  try {
    const parsed = JSON.parse(bodyText) as { code?: string, message?: string, error?: string }
    if (parsed.code === 'CSRF_MISMATCH')
      return true
    const msg = String(parsed.message ?? parsed.error ?? '').toLowerCase()
    return msg.includes('csrf')
  }
  catch {
    return bodyText.toLowerCase().includes('csrf')
  }
}

async function authMutatingFetch(
  path: string,
  buildInit: () => RequestInit,
): Promise<Response> {
  const url = `${authBaseUrl()}${path}`
  const response = await fetch(url, buildInit())
  if (response.ok || (response.status !== 419 && response.status !== 403))
    return response

  const clonedText = await response.clone().text().catch(() => '')
  if (!isAuthCsrfFailure(response.status, clonedText))
    return response

  try {
    const refresh = await fetch(`${authBaseUrl()}/`, {
      method: 'HEAD',
      credentials: 'same-origin',
      headers: { 'X-Stacks-Csrf-Refresh': '1' },
      signal: authSignal(),
    })
    if (refresh.ok)
      return await fetch(url, buildInit())
  }
  catch {
    // Fall back to the original CSRF response
  }
  return response
}

export function isTwoFactorChallenge(data: unknown): data is TwoFactorLoginChallenge {
  if (!data || typeof data !== 'object')
    return false
  const candidate = data as Record<string, unknown>
  return candidate.requires_two_factor === true && typeof candidate.challenge_token === 'string' && candidate.challenge_token.length > 0
}

export function isLoginResponse(data: unknown): data is LoginResponse {
  if (!data || typeof data !== 'object')
    return false
  const candidate = data as Record<string, unknown>
  return typeof candidate.token === 'string'
    && candidate.token.length > 0
    && typeof candidate.user === 'object'
    && candidate.user !== null
    && (candidate.refresh_token === undefined
      || (typeof candidate.refresh_token === 'string' && candidate.refresh_token.length > 0))
}

/** Normalize a requested post-auth destination and reject cross-origin forms. */
export function safeAuthRedirect(value: unknown): string {
  if (typeof value !== 'string')
    return '/'
  const candidate = value.trim()
  if (!candidate.startsWith('/') || candidate.startsWith('//'))
    return '/'

  try {
    const base = new URL('https://stacks.invalid')
    const resolved = new URL(candidate, base)
    if (resolved.origin !== base.origin)
      return '/'
    const target = `${resolved.pathname}${resolved.search}${resolved.hash}`
    return target.startsWith('/') && !target.startsWith('//') ? target : '/'
  }
  catch {
    return '/'
  }
}

/**
 * The page an account that must have a second factor and has none is sent to
 * (`auth.mfa.required`, stacksjs/stacks#3601).
 */
export const MFA_ENROLLMENT_PAGE = '/two-factor/setup'

/**
 * Where a sign-in goes next: `next`, made safe. When the answer says the
 * account must enroll a second factor first (`mfa_enrollment_required`), the
 * enrollment page instead, with `next` carried along for after it.
 */
export function afterSignIn(result: unknown, next: unknown): string {
  const target = safeAuthRedirect(next)
  const enroll = typeof result === 'object' && result !== null && (result as Record<string, unknown>).mfa_enrollment_required === true
  if (!enroll)
    return target
  const after = target.split(/[?#]/)[0] === MFA_ENROLLMENT_PAGE ? '/' : target
  return after === '/' ? MFA_ENROLLMENT_PAGE : `${MFA_ENROLLMENT_PAGE}?next=${encodeURIComponent(after)}`
}

export interface AuthComposable {
  isAuthenticated: Ref<boolean>
  user: { value: UserData | null }
  login: (user: AuthUser) => Promise<LoginResult | LoginError>
  verifyTwoFactorLogin: (challengeToken: string, code: string) => Promise<LoginResponse | LoginError>
  /**
   * Sign in with a discoverable passkey: asks the server for a ceremony, lets
   * the browser pick the credential, and stores the session like `login`.
   * Rejects when the person dismisses the browser's prompt.
   */
  loginWithPasskey: (remember?: boolean) => Promise<LoginResponse | LoginError>
  /**
   * Finish a social sign-in: redeem the one-use `#stx_handoff=` code the
   * provider callback put in the fragment (`POST /auth/handoff`), store the
   * session like `login`, and strip the code from history either way.
   *
   * Resolves null when the page carries no code, the 2FA challenge when the
   * account has two-factor on (finish with `verifyTwoFactorLogin`), or an
   * error when the code was refused or expired.
   */
  completeSocialLogin: () => Promise<LoginResponse | TwoFactorLoginChallenge | LoginError | null>
  register: (user: RegisterCredentials) => Promise<RegisterResponse | RegisterError>
  fetchAuthUser: () => Promise<UserData | null>
  checkAuthentication: () => Promise<boolean>
  logout: () => Promise<void>
  getToken: () => string | null
  token: { value: string | null }
}

function notifyAuthSession(phase: 'changing' | 'changed'): void {
  if (typeof globalThis.dispatchEvent === 'function') globalThis.dispatchEvent(new Event(`stacks:auth-${phase}`))
}

const AUTH_FETCH_TIMEOUT_MS = 15_000

function authSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(AUTH_FETCH_TIMEOUT_MS)
    : undefined
}

export function clearDashboardClientCaches(): void {
  try {
    const g = globalThis as Record<string, unknown>
    if (typeof g.forgetKeptState === 'function')
      (g.forgetKeptState as () => void)()
    if (typeof g.clearServerData === 'function')
      (g.clearServerData as () => void)()
  }
  catch {
    // Ignore runtime globals absent in non-browser tests
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('stacks-dashboard-auth')
      sessionStorage.removeItem('stacks-dashboard-kanban')
      sessionStorage.removeItem('stacks-dashboard-ci')
      sessionStorage.removeItem('stacks_impersonation')
    }
  }
  catch {
    // Ignore restricted storage contexts
  }
}

async function parseJsonResponse<T>(response: Response, fallback: T): Promise<T> {
  const text = await response.text().catch(() => '')
  if (!text)
    return fallback
  try {
    return JSON.parse(text) as T
  }
  catch {
    return fallback
  }
}

export function useAuth(): AuthComposable {
  let fetchUserSeq = 0

  function storeLogin(data: LoginResponse): void {
    fetchUserSeq += 1
    notifyAuthSession('changing')
    clearDashboardClientCaches()
    token.value = data.token
    user.value = data.user
    isAuthenticated.value = true
    notifyAuthSession('changed')
  }

  async function fetchAuthUser(): Promise<UserData | null> {
    const reqSeq = ++fetchUserSeq
    const sentToken = token.value
    try {
      const response = await fetch(`${authBaseUrl()}/me`, {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: authSignal(),
        headers: {
          ...(sentToken ? { Authorization: `Bearer ${sentToken}` } : {}),
          Accept: 'application/json',
        },
      })

      if (reqSeq !== fetchUserSeq)
        return user.value

      if (!response.ok) {
        // Only clear session state if the caller hasn't signed into a newer token
        // while this check was in flight.
        if (sentToken && token.value !== sentToken)
          return user.value
        isAuthenticated.value = false
        user.value = null
        if (response.status === 401 && sentToken && token.value === sentToken) {
          token.value = ''
          clearDashboardClientCaches()
          notifyAuthSession('changed')
        }
        return null
      }

      const data = await response.json() as MeResponse
      if (reqSeq !== fetchUserSeq)
        return user.value

      user.value = data
      isAuthenticated.value = true

      return data
    }
    catch (error) {
      if (reqSeq !== fetchUserSeq)
        return user.value
      console.error('Error fetching user:', error)
      isAuthenticated.value = false
      user.value = null
      return null
    }
  }

  async function checkAuthentication(): Promise<boolean> {
    try {
      const userData = await fetchAuthUser()
      return userData !== null
    }
    catch (error) {
      console.error('Error checking authentication:', error)
      return false
    }
  }

  async function register(credentials: RegisterCredentials): Promise<RegisterResponse | RegisterError> {
    const response = await authMutatingFetch('/register', () => ({
      method: 'POST',
      credentials: 'same-origin',
      signal: authSignal(),
      headers: withCsrfHeader({
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify(credentials),
    }))

    const data = await parseJsonResponse<RegisterResponse | RegisterError>(
      response,
      { error: `Registration failed with status ${response.status}.` } as RegisterError,
    )

    if (!response.ok || isRegisterError(data))
      return data

    if (isRegisterResponse(data)) {
      notifyAuthSession('changing')
      token.value = data.token
      user.value = data.user
      isAuthenticated.value = true
      notifyAuthSession('changed')
      return data
    }

    return data
  }

  function isRegisterError(data: RegisterResponse | RegisterError): data is RegisterError {
    return !('token' in data && 'user' in data)
  }

  function isRegisterResponse(data: RegisterResponse | RegisterError): data is RegisterResponse {
    return 'token' in data && 'user' in data
  }

  async function login(credentials: AuthUser): Promise<LoginResult | LoginError> {
    const response = await authMutatingFetch('/login', () => ({
      method: 'POST',
      credentials: 'same-origin',
      signal: authSignal(),
      headers: withCsrfHeader({
        'Content-Type': 'application/json',
      }),
      body: JSON.stringify(credentials),
    }))
    const data = await parseJsonResponse<LoginResult | LoginError>(
      response,
      { error: `Sign-in failed with status ${response.status}.` } as LoginError,
    )

    if (!response.ok || isTwoFactorChallenge(data))
      return data

    if (!isLoginResponse(data))
      return data

    storeLogin(data)
    return data
  }

  async function verifyTwoFactorLogin(challengeToken: string, code: string): Promise<LoginResponse | LoginError> {
    const response = await authMutatingFetch('/verify-two-factor-login', () => ({
      method: 'POST',
      credentials: 'same-origin',
      signal: authSignal(),
      headers: withCsrfHeader({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ challenge_token: challengeToken, code }),
    }))
    const data = await parseJsonResponse<LoginResponse | LoginError>(
      response,
      { error: `Verification failed with status ${response.status}.` } as LoginError,
    )
    if (!response.ok || !isLoginResponse(data))
      return data

    storeLogin(data)
    return data
  }

  async function loginWithPasskey(remember = false): Promise<LoginResponse | LoginError> {
    const begun = await authMutatingFetch('/auth/passkeys/authentication/options', () => ({
      method: 'POST',
      credentials: 'same-origin',
      signal: authSignal(),
      headers: withCsrfHeader({ Accept: 'application/json' }),
    }))
    if (!begun.ok)
      return await parseJsonResponse<LoginError>(begun, { error: 'Passkey sign-in is not available.' } as LoginError)
    const begunPayload = await parseJsonResponse<{ ceremony?: string, options?: Parameters<typeof startAuthentication>[0] } | null>(begun, null)
    if (!begunPayload?.ceremony || !begunPayload.options)
      return { error: 'Passkey sign-in returned an unexpected response.' } as LoginError
    const { ceremony, options } = begunPayload

    const credential = await startAuthentication(options)
    const response = await authMutatingFetch('/auth/passkeys/authentication', () => ({
      method: 'POST',
      credentials: 'same-origin',
      signal: authSignal(),
      headers: withCsrfHeader({ 'Content-Type': 'application/json', 'Accept': 'application/json' }),
      body: JSON.stringify({ ceremony, credential, remember }),
    }))
    const data = await parseJsonResponse<LoginResponse | LoginError>(response, { error: 'That passkey was not recognised.' } as LoginError)
    if (!response.ok || !isLoginResponse(data))
      return data

    storeLogin(data)
    return data
  }

  async function completeSocialLogin(): Promise<LoginResponse | TwoFactorLoginChallenge | LoginError | null> {
    if (typeof window === 'undefined')
      return null
    const code = readSessionHandoffCode(window.location.hash)
    if (!code)
      return null

    // Out of the address bar and this history entry before anything else:
    // the code is single use, but Back must not return to a URL carrying it.
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${stripSessionHandoff(window.location.hash)}`)

    const response = await authMutatingFetch('/auth/handoff', () => ({
      method: 'POST',
      // The callback bound the code to this browser with an HttpOnly cookie.
      credentials: 'same-origin',
      headers: withCsrfHeader({ 'Content-Type': 'application/json', 'Accept': 'application/json' }),
      body: JSON.stringify({ code }),
      signal: authSignal(),
    })).catch(() => null)
    if (!response)
      return { error: 'Sign-in could not be completed. Please try again.' } as LoginError

    const data = await parseJsonResponse<LoginResponse | TwoFactorLoginChallenge | LoginError>(
      response,
      { error: `Sign-in failed with status ${response.status}.` } as LoginError,
    )
    if (!response.ok || isTwoFactorChallenge(data) || !isLoginResponse(data))
      return data

    storeLogin(data)
    return data
  }

  async function logout() {
    notifyAuthSession('changing')
    const currentToken = token.value
    try {
      const response = await authMutatingFetch('/logout', () => ({
        method: 'POST',
        credentials: 'same-origin',
        signal: authSignal(),
        headers: withCsrfHeader({
          ...(currentToken ? { Authorization: `Bearer ${currentToken}` } : {}),
          Accept: 'application/json',
        }),
      }))
      if (!response.ok && response.status !== 401 && response.status !== 403 && response.status !== 419)
        throw new Error(`Logout failed with status ${response.status}`)
    }
    finally {
      token.value = ''
      user.value = null
      isAuthenticated.value = false
      clearDashboardClientCaches()
      notifyAuthSession('changed')
    }
  }

  return {
    user,
    isAuthenticated,
    token,
    getToken: () => token.value,
    register,
    login,
    verifyTwoFactorLogin,
    loginWithPasskey,
    completeSocialLogin,
    logout,
    fetchAuthUser,
    checkAuthentication,
  }
}

const AUTH_ERROR_MESSAGE_KEYS: Record<string, AuthMessageKey> = {
  'invalid credentials': 'errors.invalidCredentials',
  'invalid email or password': 'errors.invalidCredentials',
  'registration failed': 'errors.registrationFailed',
  'too many requests': 'errors.tooManyRequests',
  'too many login attempts': 'errors.tooManyRequests',
  'invalid or expired login attempt. please sign in again.': 'errors.twoFactorInvalidOrExpired',
  'invalid authentication code.': 'errors.magicLinkCodeInvalid',
  'invalid authentication code': 'errors.magicLinkCodeInvalid',
  'that passkey was not recognised.': 'errors.passkeyUnrecognised',
  'this sign-in expired. please try again.': 'errors.signInExpired',
  'that sign-in link is not valid.': 'errors.magicLinkInvalid',
}

function translateAuthErrorText(raw: string, messages?: PartialAuthMessages): string {
  if (!messages)
    return raw
  const key = AUTH_ERROR_MESSAGE_KEYS[raw.trim().toLowerCase()]
  return key ? authMessage(messages, key) : raw
}

export function describeAuthError(
  error: RegisterError | undefined,
  fallback: string,
  messages?: PartialAuthMessages,
): string {
  if (!error)
    return fallback
  if (error.message)
    return translateAuthErrorText(error.message, messages)
  if (error.error)
    return translateAuthErrorText(error.error, messages)
  const nested = responseErrorMessage(error.errors)
  return nested ? translateAuthErrorText(nested, messages) : fallback
}

function responseErrorMessage(error: ResponseError | undefined): string {
  if (!error)
    return ''
  if ('error' in error && typeof error.error === 'string')
    return error.error

  for (const messages of Object.values(error)) {
    if (!Array.isArray(messages))
      continue
    const first = messages[0]
    if (typeof first === 'string' && first)
      return first
    if (first?.message)
      return first.message
  }

  return ''
}

// Strict auth guard middleware
// Usage: call in setup() of page/component, or in router beforeEach
// Pass { guest: true } for guest-only pages
export async function authGuard(options: { guest?: boolean } = {}): Promise<void> {
  const guest = options.guest ?? false
  const { isAuthenticated, checkAuthentication } = useAuth()

  // Guard against SSR — window is only available in the browser
  if (typeof window === 'undefined') return

  const authed = isAuthenticated.value || await checkAuthentication()

  if (guest) {
    if (authed) {
      window.location.replace('/')
    }
    return
  }

  if (!authed) {
    const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`
    const redirectParam = currentPath && currentPath !== '/' && currentPath !== '/login'
      ? `?redirect=${encodeURIComponent(currentPath)}`
      : ''
    window.location.replace(`/login${redirectParam}`)
  }
}
