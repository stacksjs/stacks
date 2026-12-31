import process from 'node:process'
import { config } from '@stacksjs/config/runtime'

export interface StxAuthContext {
  user: Record<string, unknown> | null
  check: boolean
  guest: boolean
  id: string | number | null
}

export interface StxRequestContext {
  auth: StxAuthContext
  csrf: string
  errors: Record<string, string[]>
  old: Record<string, string | string[]>
  notice: string
  formError: string
  env: string
}

export interface BuildStxRequestContextOptions {
  /** Override the application key used to open signed form-flash cookies. */
  flashKey?: string | null
  /** Override authenticated user resolution (primarily for tests). */
  resolveUser?: (req: Request) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null
  /** Override environment string. */
  env?: string
}

const CSRF_COOKIE_NAMES = ['X-CSRF-Token', 'csrf-token'] as const

let cachedConfigModulePromise: Promise<typeof import('@stacksjs/config')> | undefined
type UserResolver = (request: Request) => Promise<Record<string, unknown> | null | undefined>
let cachedAuthModulePromise: Promise<{ optionalRequestUser?: UserResolver }> | undefined

function mintCsrfToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Buffer.from(bytes).toString('hex')
}

/**
 * The visitor a view request carries credentials for: its bearer token, auth
 * cookie or session, as `optionalRequestUser` reads them.
 *
 * This runs on the raw request, before any route middleware, so
 * `authenticatedUser` - which only returns a user a middleware already
 * attached - answered undefined here for every visitor, and every page's
 * `requestContext.auth()` read a guest even when signed in.
 */
async function defaultResolveUser(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const authMod = await (cachedAuthModulePromise ??= import('@stacksjs/auth') as Promise<{ optionalRequestUser?: UserResolver }>)
    if (typeof authMod.optionalRequestUser === 'function')
      return (await authMod.optionalRequestUser(req)) ?? null
  }
  catch {
    // Auth module or DB unavailable for this render.
  }

  return null
}

/**
 * Build the per-request STX template context containing `auth`, `csrf`,
 * `errors`, `old`, `notice`, `formError`, and `env`.
 *
 * Safe to call on every view render: never throws if auth, flash cookies, or
 * config are absent.
 */
export async function buildStxRequestContext(
  req: Request,
  options: BuildStxRequestContextOptions = {},
): Promise<StxRequestContext> {
  const configMod = await (cachedConfigModulePromise ??= import('@stacksjs/config'))
  const { FORM_FLASH_COOKIE, openFormFlash, parseCookieHeader } = configMod
  const cookies = parseCookieHeader(req.headers.get('cookie'))
  const reqWithMeta = req as Request & { _csrfToken?: string, _stxContext?: StxRequestContext }

  // CSRF token: reuse existing double-submit cookie token, previously minted
  // token on the request, or mint a fresh one.
  let csrf = ''

  for (const name of CSRF_COOKIE_NAMES) {
    if (cookies[name]) {
      csrf = cookies[name]!
      break
    }
  }

  if (!csrf && typeof reqWithMeta._csrfToken === 'string' && reqWithMeta._csrfToken)
    csrf = reqWithMeta._csrfToken
  if (!csrf)
    csrf = mintCsrfToken()
  reqWithMeta._csrfToken = csrf

  // Flash errors & old input from signed form-flash cookie.
  let pathname = '/'

  try {
    pathname = new URL(req.url).pathname
  }
  catch {
    // Keep root fallback.
  }

  const flashKey = options.flashKey !== undefined
    ? options.flashKey
    : (config as { app?: { key?: string } } | undefined)?.app?.key
  const sealedFlash = cookies[FORM_FLASH_COOKIE]
  const flash = sealedFlash ? openFormFlash(sealedFlash, flashKey, pathname) : null

  // Authenticated user (fail-soft to guest).
  let user: Record<string, unknown> | null = null

  try {
    user = options.resolveUser
      ? await options.resolveUser(req)
      : await defaultResolveUser(req)
  }
  catch {
    user = null
  }

  const rawId = user?.id
  const id = typeof rawId === 'number' || typeof rawId === 'string' ? rawId : null

  const env = options.env
    ?? process.env.APP_ENV
    ?? (config as { app?: { env?: string } } | undefined)?.app?.env
    ?? 'development'

  const context: StxRequestContext = {
    auth: {
      user,
      check: user !== null,
      guest: user === null,
      id,
    },
    csrf,
    errors: flash?.errors ?? {},
    old: flash?.old ?? {},
    notice: flash?.notice ?? '',
    formError: flash?.formError ?? '',
    env,
  }

  reqWithMeta._stxContext = context
  if (typeof configMod.setScopedStxContext === 'function')
    configMod.setScopedStxContext(context)

  return context
}

export interface ViewScopeLoaders {
  contextScope?: <T>(fn: () => T) => T
  cacheMemoScope?: <T>(fn: () => T) => T
  featureCacheScope?: <T>(fn: () => T) => T
}

interface ResolvedScopes {
  contextScope: <T>(fn: () => T) => T
  seedContext: (req: Request) => void
  cacheMemoScope: <T>(fn: () => T) => T
  featureCacheScope: <T>(fn: () => T) => T
}

let cachedScopesPromise: Promise<ResolvedScopes> | null = null

async function loadDefaultScopes(): Promise<ResolvedScopes> {
  if (!cachedScopesPromise) {
    cachedScopesPromise = (async () => {
      const identity = <T>(fn: () => T): T => fn()
      let contextScope: <T>(fn: () => T) => T = identity
      let seedContext: (req: Request) => void = () => {}
      let cacheMemoScope: <T>(fn: () => T) => T = identity
      let featureCacheScope: <T>(fn: () => T) => T = identity

      try {
        const utilsMod = await import('@stacksjs/utils') as {
          Context?: {
            scope: <T>(fn: () => T) => T
            add: (key: string | Record<string, unknown>, value?: unknown) => unknown
          }
        }

        if (utilsMod.Context && typeof utilsMod.Context.scope === 'function') {
          const ctx = utilsMod.Context
          contextScope = fn => ctx.scope(fn)
          seedContext = (req: Request) => {
            try {
              const url = new URL(req.url)
              ctx.add({
                'request.method': req.method,
                'request.path': url.pathname,
                'request.url': `${url.origin}${url.pathname}`,
              })
            }
            catch {
              ctx.add('request.method', req.method)
            }
          }
        }
      }
      catch {
        // Optional @stacksjs/utils unavailable
      }

      try {
        const cacheMod = await import('@stacksjs/cache') as {
          runWithCacheMemoScope?: <T>(fn: () => T) => T
        }
        if (typeof cacheMod.runWithCacheMemoScope === 'function')
          cacheMemoScope = cacheMod.runWithCacheMemoScope
      }
      catch {
        // Optional @stacksjs/cache unavailable
      }

      try {
        const featureMod = await import('@stacksjs/feature-flags') as {
          runWithFeatureCache?: <T>(fn: () => T) => T
        }
        if (typeof featureMod.runWithFeatureCache === 'function')
          featureCacheScope = featureMod.runWithFeatureCache
      }
      catch {
        // Optional @stacksjs/feature-flags unavailable
      }

      return { contextScope, seedContext, cacheMemoScope, featureCacheScope }
    })()
  }

  return await cachedScopesPromise
}

/**
 * Execute a view render or view-request handler inside isolated per-request
 * scopes for:
 * - `Context.scope()` (`@stacksjs/utils`), pre-seeded with request metadata
 * - `runWithCacheMemoScope()` (`@stacksjs/cache`)
 * - `runWithFeatureCache()` (`@stacksjs/feature-flags`)
 */
export async function runWithViewRequestScopes<T>(
  req: Request,
  fn: () => T | Promise<T>,
  loaders?: ViewScopeLoaders,
): Promise<T> {
  const defaults = await loadDefaultScopes()
  const contextScope = loaders?.contextScope ?? defaults.contextScope
  const cacheMemoScope = loaders?.cacheMemoScope ?? defaults.cacheMemoScope
  const featureCacheScope = loaders?.featureCacheScope ?? defaults.featureCacheScope

  return await contextScope(() => {
    if (!loaders?.contextScope)
      defaults.seedContext(req)
    return cacheMemoScope(() => featureCacheScope(fn))
  })
}
