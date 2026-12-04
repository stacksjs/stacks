import type { AuthCredentials } from '@stacksjs/types'
import { getCurrentRequest } from '@stacksjs/router'
import type { EnhancedRequest } from '@stacksjs/bun-router'
import type { RememberTokenStore, VerifyRememberCookieResult } from './remember-me'
import {
  createRememberToken,
  extractRememberCookie,
  getDefaultRememberTokenStore,
  REMEMBER_COOKIE_NAME,
  revokeRememberTokens,
  verifyRememberCookie,
} from './remember-me'

/**
 * Standard multi-guard authentication contract (Laravel Auth Guard parity).
 */
export interface AuthGuard<TUser = any> {
  readonly name: string
  check: () => Promise<boolean>
  guest: () => Promise<boolean>
  user: () => Promise<TUser | undefined>
  id: () => Promise<number | string | undefined>
  validate: (credentials: AuthCredentials) => Promise<boolean>
  setUser: (user: TUser | undefined) => void
  login: (credentialsOrUser: AuthCredentials | TUser, options?: any) => Promise<any>
  loginUsingId: (id: number | string, options?: any) => Promise<any>
  once: (credentials: AuthCredentials) => Promise<boolean>
  onceUsingId: (id: number | string) => Promise<TUser | false>
  logout: () => Promise<void>
  viaRemember: () => boolean
}

/**
 * Factory function that creates a guard instance on demand.
 */
export type AuthGuardFactory<TUser = any> = (name: string) => AuthGuard<TUser>

/**
 * User provider contract for custom and stateful guards (e.g. `web`, `admin`, `partner`).
 */
export interface GuardUserProvider<TUser = any> {
  retrieveById: (id: number | string) => Promise<TUser | null | undefined> | TUser | null | undefined
  retrieveByCredentials?: (credentials: AuthCredentials) => Promise<TUser | null | undefined> | TUser | null | undefined
  validateCredentials?: (user: TUser, credentials: AuthCredentials) => Promise<boolean> | boolean
}

export interface StatefulGuardOptions<TUser = any> {
  provider: GuardUserProvider<TUser>
  /** Cookie name for remember-me tokens on this guard (defaults to `stacks_remember`). */
  rememberCookieName?: string
  /** Optional custom remember-me store (defaults to global default store). */
  rememberStore?: RememberTokenStore
  /** Optional custom user resolver from an active request (e.g. session cookie lookup). */
  resolveRequestUser?: (request: EnhancedRequest) => Promise<TUser | undefined> | TUser | undefined
  /** Optional login hook called when logging in a user (e.g. persist session). */
  onLogin?: (user: TUser, options?: { remember?: boolean }) => Promise<void> | void
  /** Optional logout hook called when logging out (e.g. destroy session). */
  onLogout?: (user: TUser | undefined) => Promise<void> | void
  /** Extract user id from a user object (defaults to `user?.id`). */
  getUserId?: (user: TUser) => number | string | undefined
}

interface GuardScopedState<TUser = any> {
  user?: TUser
  viaRemember: boolean
  rotatedRememberCookie?: string
  loggedOut: boolean
}

const GUARD_REQUEST_STATE_KEY = Symbol.for('stacks.authGuardStates')

function getRequestGuardMap(): Map<string, GuardScopedState> | null {
  const req = getCurrentRequest() as (EnhancedRequest & { [k: symbol]: unknown }) | undefined
  if (!req)
    return null
  let map = req[GUARD_REQUEST_STATE_KEY] as Map<string, GuardScopedState> | undefined
  if (!map) {
    map = new Map()
    ;(req as Record<symbol, unknown>)[GUARD_REQUEST_STATE_KEY] = map
  }
  return map
}

function isCredentialsObject(input: unknown): input is AuthCredentials {
  return Boolean(
    input
    && typeof input === 'object'
    && ('password' in input || 'email' in input)
    && !('id' in input),
  )
}

/**
 * Stateful, request-isolated guard implementation for `'web'`, `'admin'`, or
 * any custom user provider / session / remember-me context.
 *
 * Inside an active HTTP request, per-guard state is stored on the request
 * object so concurrent requests never leak users across tenants. Outside a
 * request (CLI / jobs / direct unit tests), state lives on the guard instance
 * itself until `logout()` or `clearState()`.
 */
export class StatefulAuthGuard<TUser = any> implements AuthGuard<TUser> {
  public readonly name: string
  private readonly options: StatefulGuardOptions<TUser>
  private fallbackState: GuardScopedState<TUser> = { viaRemember: false, loggedOut: false }

  constructor(name: string, options: StatefulGuardOptions<TUser>) {
    this.name = name
    this.options = options
  }

  private getState(): GuardScopedState<TUser> {
    const map = getRequestGuardMap()
    if (!map)
      return this.fallbackState
    let state = map.get(this.name) as GuardScopedState<TUser> | undefined
    if (!state) {
      state = { viaRemember: false, loggedOut: false }
      map.set(this.name, state)
    }
    return state
  }

  private extractId(user: TUser | undefined): number | string | undefined {
    if (!user)
      return undefined
    if (this.options.getUserId)
      return this.options.getUserId(user)
    return (user as { id?: number | string }).id
  }

  private rememberStore(): RememberTokenStore {
    return this.options.rememberStore ?? getDefaultRememberTokenStore()
  }

  public async user(): Promise<TUser | undefined> {
    const state = this.getState()
    if (state.user !== undefined)
      return state.user
    if (state.loggedOut)
      return undefined

    const req = getCurrentRequest()
    if (!req)
      return undefined

    if (this.options.resolveRequestUser) {
      const resolved = await this.options.resolveRequestUser(req)
      if (resolved !== undefined) {
        state.user = resolved
        state.viaRemember = false
        return resolved
      }
    }

    // Attempt remember-me cookie authentication if present on the request.
    const cookieName = this.options.rememberCookieName ?? REMEMBER_COOKIE_NAME
    const rememberCookie = extractRememberCookie(req, cookieName)
    if (rememberCookie) {
      const result = await verifyRememberCookie(rememberCookie, this.rememberStore(), { cookieName })
      if (result.valid && result.userId !== undefined) {
        const rememberedUser = await this.options.provider.retrieveById(result.userId)
        if (rememberedUser) {
          state.user = rememberedUser
          state.viaRemember = true
          state.rotatedRememberCookie = result.rotated?.setCookie
          return rememberedUser
        }
      }
    }

    return undefined
  }

  public async check(): Promise<boolean> {
    return (await this.user()) !== undefined
  }

  public async guest(): Promise<boolean> {
    return !(await this.check())
  }

  public async id(): Promise<number | string | undefined> {
    return this.extractId(await this.user())
  }

  public setUser(user: TUser | undefined): void {
    const state = this.getState()
    state.user = user
    state.viaRemember = false
    state.loggedOut = user === undefined
  }

  public async validate(credentials: AuthCredentials): Promise<boolean> {
    if (!this.options.provider.retrieveByCredentials)
      return false
    const user = await this.options.provider.retrieveByCredentials(credentials)
    if (!user)
      return false
    if (this.options.provider.validateCredentials)
      return Boolean(await this.options.provider.validateCredentials(user, credentials))
    return true
  }

  public async login(
    credentialsOrUser: AuthCredentials | TUser,
    options?: { remember?: boolean, maxAge?: number },
  ): Promise<{ user: TUser, rememberCookie?: string } | null> {
    let user: TUser | null | undefined

    if (isCredentialsObject(credentialsOrUser) && this.options.provider.retrieveByCredentials) {
      const candidate = await this.options.provider.retrieveByCredentials(credentialsOrUser)
      if (!candidate)
        return null
      if (this.options.provider.validateCredentials) {
        const ok = await this.options.provider.validateCredentials(candidate, credentialsOrUser)
        if (!ok)
          return null
      }
      user = candidate
    }
    else {
      user = credentialsOrUser as TUser
    }

    if (!user)
      return null

    const state = this.getState()
    state.user = user
    state.viaRemember = false
    state.loggedOut = false

    await this.options.onLogin?.(user, options)

    let rememberCookie: string | undefined
    if (options?.remember) {
      const uid = this.extractId(user)
      if (uid !== undefined) {
        const created = await createRememberToken(uid, {
          store: this.rememberStore(),
          cookieName: this.options.rememberCookieName ?? REMEMBER_COOKIE_NAME,
          maxAge: options.maxAge,
        })
        rememberCookie = created.setCookie
      }
    }

    return { user, rememberCookie }
  }

  public async loginUsingId(
    id: number | string,
    options?: { remember?: boolean, maxAge?: number },
  ): Promise<{ user: TUser, rememberCookie?: string } | null> {
    const user = await this.options.provider.retrieveById(id)
    if (!user)
      return null
    return this.login(user, options)
  }

  public async once(credentials: AuthCredentials): Promise<boolean> {
    if (!this.options.provider.retrieveByCredentials)
      return false
    const user = await this.options.provider.retrieveByCredentials(credentials)
    if (!user)
      return false
    if (this.options.provider.validateCredentials) {
      const ok = await this.options.provider.validateCredentials(user, credentials)
      if (!ok)
        return false
    }
    const state = this.getState()
    state.user = user
    state.viaRemember = false
    state.loggedOut = false
    return true
  }

  public async onceUsingId(id: number | string): Promise<TUser | false> {
    const user = await this.options.provider.retrieveById(id)
    if (!user)
      return false
    const state = this.getState()
    state.user = user
    state.viaRemember = false
    state.loggedOut = false
    return user
  }

  public async logout(): Promise<void> {
    const state = this.getState()
    const current = state.user
    const uid = this.extractId(current)
    await this.options.onLogout?.(current)
    if (uid !== undefined)
      await revokeRememberTokens(uid, this.rememberStore())
    state.user = undefined
    state.viaRemember = false
    state.rotatedRememberCookie = undefined
    state.loggedOut = true
  }

  public viaRemember(): boolean {
    return this.getState().viaRemember
  }

  /**
   * Authenticate explicitly via a remember-me cookie value on this guard.
   */
  public async loginViaRememberCookie(
    cookieValue: string,
    store?: RememberTokenStore,
  ): Promise<{ user: TUser, result: VerifyRememberCookieResult } | null> {
    const targetStore = store ?? this.rememberStore()
    const result = await verifyRememberCookie(cookieValue, targetStore, {
      cookieName: this.options.rememberCookieName ?? REMEMBER_COOKIE_NAME,
    })
    if (!result.valid || result.userId === undefined)
      return null

    const user = await this.options.provider.retrieveById(result.userId)
    if (!user)
      return null

    const state = this.getState()
    state.user = user
    state.viaRemember = true
    state.rotatedRememberCookie = result.rotated?.setCookie
    state.loggedOut = false

    return { user, result }
  }

  /**
   * Read the rotated `Set-Cookie` header produced by the last remember-me authentication.
   */
  public rotatedRememberCookie(): string | undefined {
    return this.getState().rotatedRememberCookie
  }

  /**
   * Reset local fallback state (useful in tests outside request scopes).
   */
  public clearState(): void {
    const map = getRequestGuardMap()
    if (map)
      map.delete(this.name)
    this.fallbackState = { viaRemember: false, loggedOut: false }
  }
}

/**
 * Convenience helper for defining a custom stateful guard.
 */
export function createGuard<TUser = any>(
  name: string,
  options: StatefulGuardOptions<TUser>,
): StatefulAuthGuard<TUser> {
  return new StatefulAuthGuard<TUser>(name, options)
}
