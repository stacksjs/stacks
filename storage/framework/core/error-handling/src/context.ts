import type { ErrorReportUser } from '@stacksjs/types'
import { AsyncLocalStorage } from 'node:async_hooks'

export type ErrorContextUser = ErrorReportUser

export type ErrorTagValue = string | number | boolean

export interface ErrorContextInitial {
  tags?: Readonly<Record<string, ErrorTagValue>>
  user?: ErrorContextUser | null
}

export interface ErrorContextSnapshot {
  tags: Record<string, string>
  user: ErrorContextUser | null
}

interface ErrorContextState {
  tags: Map<string, string>
  user: ErrorContextUser | null
}

// Pinned on `globalThis` so source and built subpaths share one AsyncLocalStorage.
const ERROR_CONTEXT_STORAGE_KEY = Symbol.for('stacks.errorHandling.errorContextStorage')
const REQUEST_STORAGE_KEY = Symbol.for('stacks.router.requestStorage')
const REQUEST_ERROR_CONTEXT_STATE_KEY = Symbol.for('stacks.errorHandling.requestContextState')

const errorContextStorage = (
  (globalThis as Record<symbol, unknown>)[ERROR_CONTEXT_STORAGE_KEY]
  ??= new AsyncLocalStorage<ErrorContextState>()
) as AsyncLocalStorage<ErrorContextState>

function getRequestScopeObject(): Record<symbol, unknown> | undefined {
  const storage = (globalThis as Record<symbol, unknown>)[REQUEST_STORAGE_KEY] as
    | { getStore?: () => unknown }
    | undefined
  const req = storage?.getStore?.()
  return req && typeof req === 'object' ? req as Record<symbol, unknown> : undefined
}

function getActiveState(createIfRequest: boolean): ErrorContextState | undefined {
  const explicit = errorContextStorage.getStore()
  if (explicit)
    return explicit

  const req = getRequestScopeObject()
  if (!req)
    return undefined

  let state = req[REQUEST_ERROR_CONTEXT_STATE_KEY] as ErrorContextState | undefined

  if (!state && createIfRequest) {
    state = { tags: new Map<string, string>(), user: null }
    req[REQUEST_ERROR_CONTEXT_STATE_KEY] = state
  }

  return state
}

function cloneState(base?: ErrorContextState): ErrorContextState {
  return {
    tags: new Map(base?.tags),
    user: base?.user ? { ...base.user } : null,
  }
}

/**
 * Per-request / per-scope error reporting context (`AsyncLocalStorage`).
 *
 * Middleware can attach indexable tags (`errorContext.setTag('team', String(teamId))`)
 * and user identity (`errorContext.setUser({ id: user.id })`) without passing
 * extra arguments through every handler. Inside HTTP requests handled by
 * `@stacksjs/router`, tags and user state are automatically isolated to the
 * active request scope; background workers, CLI commands, and tests can create
 * an explicit scope with `errorContext.run(fn)`.
 *
 * (stacksjs/stacks#3716)
 */
export const errorContext = {
  /** Run `fn` inside a fresh isolated error-context scope (inheriting a copy of any outer scope). */
  run<T>(
    fn: () => T,
    initial?: ErrorContextInitial,
  ): T {
    const state = cloneState(getActiveState(false))

    if (initial?.tags) {
      for (const [rawKey, rawValue] of Object.entries(initial.tags)) {
        const key = rawKey.trim()
        if (key)
          state.tags.set(key, String(rawValue))
      }
    }

    if (initial && 'user' in initial)
      state.user = initial.user ? { ...initial.user } : null
    return errorContextStorage.run(state, fn)
  },

  /** Attach or overwrite a single tag on the current request/async scope. */
  setTag(key: string, value: ErrorTagValue): void {
    const trimmed = key.trim()
    if (!trimmed)
      return

    const state = getActiveState(true)
    if (!state)
      return

    state.tags.set(trimmed, String(value))
  },

  /** Attach multiple tags on the current request/async scope (`null`/`undefined` removes a key). */
  setTags(tags: Readonly<Record<string, ErrorTagValue | null | undefined>>): void {
    const state = getActiveState(true)
    if (!state)
      return

    for (const [rawKey, rawValue] of Object.entries(tags)) {
      const key = rawKey.trim()
      if (!key)
        continue

      if (rawValue === null || rawValue === undefined)
        state.tags.delete(key)
      else
        state.tags.set(key, String(rawValue))
    }
  },

  /** Remove a tag from the current request/async scope. */
  removeTag(key: string): void {
    const state = getActiveState(false)
    state?.tags.delete(key.trim())
  },

  /** Attach (or clear with `null`) user context on the current request/async scope. */
  setUser(user: ErrorContextUser | null): void {
    const state = getActiveState(true)
    if (!state)
      return

    state.user = user ? { ...user } : null
  },

  /** Snapshot of the current scope's tags (never mutates internal state). */
  getTags(): Record<string, string> {
    const state = getActiveState(false)
    if (!state || state.tags.size === 0)
      return {}

    const out: Record<string, string> = {}
    for (const [k, v] of state.tags)
      out[k] = v
    return out
  },

  /** Snapshot of the current scope's user, or `null`. */
  getUser(): ErrorContextUser | null {
    const state = getActiveState(false)
    return state?.user ? { ...state.user } : null
  },

  /** Full snapshot of the current scope's tags and user. */
  snapshot(): ErrorContextSnapshot {
    return {
      tags: this.getTags(),
      user: this.getUser(),
    }
  },

  /** Clear tags and user on the current scope. */
  clear(): void {
    const state = getActiveState(false)
    if (!state)
      return

    state.tags.clear()
    state.user = null
  },
}

const TAG_KEY = /^[\w.-]{1,64}$/

/**
 * Label whatever is reported while the current request is served, for
 * example `setErrorTag('team', String(team.id))` in middleware, so a reporter
 * can filter one account's errors. Tags stay with that request: a concurrent
 * one never sees them. Outside a request or `errorContext.run()` scope this
 * does nothing and returns false.
 *
 * Keys are 1-64 word characters, dots or dashes; values are cut to 200
 * characters. Never put a secret or personal data in a tag.
 */
export function setErrorTag(key: string, value: ErrorTagValue): boolean {
  if (!TAG_KEY.test(key))
    return false

  const state = getActiveState(true)
  if (!state)
    return false

  state.tags.set(key, String(value).slice(0, 200))
  return true
}

/** The tags set on the current request or error-context scope, if any. */
export function errorTags(): Record<string, string> | undefined {
  const tags = errorContext.getTags()
  return Object.keys(tags).length > 0 ? tags : undefined
}
