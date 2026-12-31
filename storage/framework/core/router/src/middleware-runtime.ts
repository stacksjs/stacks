/**
 * Named middleware alias resolution, module loading, negation, hot reload,
 * and boot-time resolvability validation.
 *
 * Extracted from `stacks-router.ts` and loaded lazily on first named/global
 * middleware use so servers without named middleware skip parsing ~22 KB of
 * middleware discovery code at cold startup.
 */

import type { ActionHandler, EnhancedRequest, MiddlewareHandler as BunMiddlewareHandler } from '@stacksjs/bun-router/runtime'
import { existsSync } from 'node:fs'
import process from 'node:process'
import { log } from '@stacksjs/logging/runtime'
import { appPath, storagePath } from '@stacksjs/path/project'
import type { Middleware } from './middleware'
import './request-augmentation'

export interface MiddlewareHandler {
  handle: (req: EnhancedRequest) => Promise<void> | void
  priority?: number
}

export interface ParsedMiddleware {
  /** The alias or class name to load, with any leading `!` removed. */
  readonly name: string
  /** Whether the reference was negated with a leading `!`. */
  readonly negated: boolean
  /** Sanitized Server-Timing label for the original reference. */
  readonly timingName: string
  /** Whatever followed the first `:`, when the reference is not itself an alias. */
  readonly params?: string
}

export interface MiddlewareRuntimeHost {
  frameworkDefaultsPath: (rel: string) => string
  resolveDefaultsPath: (rel: string) => string
  loadModuleResolutionModule: () => Promise<typeof import('@stacksjs/path/module-resolution')>
  getRouteStateRegistries: () => Iterable<Map<string, { middleware?: string[] }>>
  onMiddlewareProvided: () => void
  clearAllMiddlewareCaches: () => void
}

let host: MiddlewareRuntimeHost | undefined

export function configureMiddlewareRuntime(nextHost: MiddlewareRuntimeHost): void {
  host = nextHost
}

function getHost(): MiddlewareRuntimeHost {
  if (!host)
    throw new Error('[Router] Middleware runtime was used before being configured.')

  return host
}

export function adaptMiddlewareForBunRouter(
  middleware:
    | ActionHandler
    | BunMiddlewareHandler
    | Middleware
    | { handle: (req: EnhancedRequest) => void | Promise<void> },
): BunMiddlewareHandler {
  if (
    middleware
    && typeof middleware === 'object'
    && typeof (middleware as Partial<Middleware>).toRouterHandler === 'function'
  ) {
    return (middleware as Middleware).toRouterHandler()
  }

  if (
    middleware
    && typeof middleware === 'object'
    && typeof (middleware as { handle?: unknown }).handle === 'function'
    && typeof middleware !== 'function'
  ) {
    const handle = (middleware as { handle: (req: EnhancedRequest) => void | Promise<void> }).handle.bind(middleware)
    const wrapper: BunMiddlewareHandler = async (req, next) => {
      try {
        await handle(req)
      }
      catch (thrown) {
        if (thrown instanceof Response) return thrown

        throw thrown
      }

      return next()
    }
    return wrapper
  }

  return middleware as BunMiddlewareHandler
}

let middlewareCache: Map<string, MiddlewareHandler | null> | undefined
let middlewareAliasesPromise: Promise<Record<string, string>> | null = null
let providedMiddlewareAliases: Array<() => Promise<{ default?: Record<string, string> }>> | undefined
let middlewareRegistryPromise: Promise<Record<string, string> | null> | null = null
let negatedMiddlewareCache: Map<string, MiddlewareHandler> | undefined
let parsedMiddlewareCache: Map<string, ParsedMiddleware | Promise<ParsedMiddleware>> | undefined
let routerHttpErrorModule: typeof import('@stacksjs/error-handling/http-error') | undefined

const PASCAL_SPLIT_REGEX = /[-_\s]+/
let pascalCaseCache: Map<string, string> | undefined

function toPascalCase(input: string): string {
  if (!input) return input

  const cached = pascalCaseCache?.get(input)
  if (cached !== undefined) return cached

  const out = input
    .split(PASCAL_SPLIT_REGEX)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
  const cache = pascalCaseCache ??= new Map()
  cache.set(input, out)
  return out
}

async function getMiddlewareAliases(): Promise<Record<string, string>> {
  if (middlewareAliasesPromise) return middlewareAliasesPromise

  const loading = (async (): Promise<Record<string, string>> => {
    const merged: Record<string, string> = {}

    if (providedMiddlewareAliases !== undefined) {
      for (const load of providedMiddlewareAliases) {
        try {
          const module = await load()
          Object.assign(merged, module.default ?? {})
        }
        catch (error) {
          throw new Error(`[Router] Could not load the bundled middleware aliases: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
        }
      }

      return merged
    }

    const { frameworkDefaultsPath } = getHost()

    for (const file of [frameworkDefaultsPath('app/Middleware.ts'), appPath('Middleware.ts')]) {
      // Either file may be missing. One that is there and does not load is an
      // error: without its aliases, a route guarded by one of them would run
      // whichever middleware the name falls back to, or none.
      if (!existsSync(file))
        continue

      try {
        const module = await import(file)
        Object.assign(merged, module.default ?? {})
      }
      catch (error) {
        throw new Error(`[Router] Could not load the middleware aliases in ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
    }

    return merged
  })()

  middlewareAliasesPromise = loading
  loading.catch(() => {
    // Ask again next time, so a repaired file is picked up.
    if (middlewareAliasesPromise === loading)
      middlewareAliasesPromise = null
  })
  return loading
}

async function resolveMiddlewareName(name: string): Promise<string> {
  const aliases = await getMiddlewareAliases()
  const resolved = aliases[name] || toPascalCase(name)
  log.debug(`[middleware] Resolved: ${name} → ${resolved}`)
  return resolved
}

async function getMiddlewareRegistry(): Promise<Record<string, string> | null> {
  if (middlewareRegistryPromise)
    return middlewareRegistryPromise

  const { loadModuleResolutionModule } = getHost()
  middlewareRegistryPromise = (async () => {
    const dir = storagePath('framework/auto-imports')
    const registryPath = `${dir}/middleware.ts`
    if (!existsSync(registryPath))
      return null

    const module = await import(registryPath) as { middleware?: Record<string, string> }
    if (!module.middleware)
      throw new Error(`Invalid middleware registry: ${registryPath}`)

    const { resolveModulePath } = await loadModuleResolutionModule()
    return Object.fromEntries(
      Object.entries(module.middleware).map(([name, file]) => [name, resolveModulePath(file, dir)]),
    )
  })()

  return middlewareRegistryPromise
}

const providedMiddleware = new Map<string, () => Promise<{ default?: unknown }>>()

export function provideMiddleware(loaders: Record<string, () => Promise<{ default?: unknown }>>): void {
  for (const [name, load] of Object.entries(loaders))
    providedMiddleware.set(name.endsWith('.ts') ? name.slice(0, -3) : name, load)
  middlewareCache = undefined
  negatedMiddlewareCache = undefined
  getHost().onMiddlewareProvided()
}

export function provideMiddlewareAliases(sources?: Array<() => Promise<{ default?: Record<string, string> }>>): void {
  providedMiddlewareAliases = sources ? [...sources] : undefined
  middlewareAliasesPromise = null
  middlewareCache = undefined
  negatedMiddlewareCache = undefined
  parsedMiddlewareCache = undefined
  getHost().onMiddlewareProvided()
}

async function loadMiddleware(name: string): Promise<MiddlewareHandler | null> {
  const cachedMiddleware = middlewareCache ??= new Map()
  if (cachedMiddleware.has(name)) {
    return cachedMiddleware.get(name) ?? null
  }

  const className = await resolveMiddlewareName(name)

  const provided = providedMiddleware.get(className) ?? providedMiddleware.get(name)

  if (provided) {
    try {
      const middleware = await provided()
      const handler = (middleware.default ?? null) as MiddlewareHandler | null

      if (!handler || typeof handler.handle !== 'function') {
        log.error(`[Router] Middleware '${name}' was provided by the build, but its module has no default export with a handle() method`)
        cachedMiddleware.set(name, null)
        return null
      }

      cachedMiddleware.set(name, handler)
      return handler
    }
    catch (err: unknown) {
      log.error(`[Router] Failed to load the middleware '${name}' the build provided:`, err)
      return null
    }
  }

  const registry = await getMiddlewareRegistry()
  const registered = registry?.[className]

  if (registered) {
    try {
      const middleware = await import(registered)
      const handler = (middleware.default ?? null) as MiddlewareHandler | null

      if (!handler || typeof handler.handle !== 'function') {
        log.error(`[Router] Middleware '${name}' resolved to ${registered}, but the file has no default export with a handle() method`)
        cachedMiddleware.set(name, null)
        return null
      }

      cachedMiddleware.set(name, handler)
      return handler
    }
    catch (err: unknown) {
      log.error(`[Router] Failed to load middleware '${name}' from ${registered}:`, err)
      return null
    }
  }

  let userPathError: unknown

  try {
    const userPath = appPath(`Middleware/${className}.ts`)
    const middleware = await import(userPath)
    const handler = (middleware.default ?? null) as MiddlewareHandler | null

    if (!handler || typeof handler.handle !== 'function') {
      log.error(`[Router] Middleware '${name}' resolved to ${userPath}, but the file has no default export with a handle() method`)
      cachedMiddleware.set(name, null)
      return null
    }

    cachedMiddleware.set(name, handler)
    return handler
  }
  catch (err: unknown) {
    // The application's own middleware is there and broken. Running the
    // framework's in its place would guard the route with something else.
    if (existsSync(appPath(`Middleware/${className}.ts`))) {
      log.error(`[Router] Failed to load middleware '${name}' from ${appPath(`Middleware/${className}.ts`)}:`, err)
      return null
    }

    userPathError = err
  }

  try {
    const defaultPath = getHost().resolveDefaultsPath(`app/Middleware/${className}.ts`)
    const middleware = await import(defaultPath)
    const handler = (middleware.default ?? null) as MiddlewareHandler | null

    if (!handler || typeof handler.handle !== 'function') {
      log.error(`[Router] Middleware '${name}' resolved to ${defaultPath}, but the file has no default export with a handle() method`)
      cachedMiddleware.set(name, null)
      return null
    }

    cachedMiddleware.set(name, handler)
    return handler
  }
  catch (err: unknown) {
    const userMsg = userPathError instanceof Error ? userPathError.message : String(userPathError)
    log.error(`[Router] Failed to load middleware '${name}' (resolved to '${className}'). app/Middleware: ${userMsg}; defaults:`, err)
    return null
  }
}

export async function middlewareAliases(): Promise<Record<string, string>> {
  return { ...(await getMiddlewareAliases()) }
}

export async function loadMiddlewareHandlers(): Promise<Record<string, MiddlewareHandler>> {
  const aliases = await getMiddlewareAliases()
  const generated = await getMiddlewareRegistry()
  const references = new Set([
    ...Object.keys(aliases),
    ...Object.values(aliases),
    ...Object.keys(generated ?? {}),
  ])
  const handlers: Record<string, MiddlewareHandler> = {}

  const byClass = new Map<string, string[]>()

  for (const reference of references) {
    const className = aliases[reference] ?? reference
    const group = byClass.get(className) ?? []
    group.push(reference)
    byClass.set(className, group)
  }

  for (const [className, refs] of byClass) {
    const handler = await loadMiddleware(className)
    if (!handler)
      continue

    for (const ref of refs)
      handlers[ref] = handler
  }

  return handlers
}

/**
 * Whether what a middleware threw is its refusal: the response it chose, or an
 * error the client caused. A 5xx error means the middleware could not decide
 * (its database was down, its parameter is missing), and `!name` must not read
 * that as "does not apply" and let the request in.
 */
function isRefusal(thrown: unknown): boolean {
  if (thrown instanceof Response)
    return true
  if (typeof thrown !== 'object' || thrown === null)
    return false

  const error = thrown as { status?: unknown, statusCode?: unknown }
  const status = Number(error.status ?? error.statusCode)
  return status >= 300 && status < 500
}

function negateMiddleware(name: string, inner: MiddlewareHandler, cache: Map<string, MiddlewareHandler>): MiddlewareHandler {
  const cached = cache.get(name)
  if (cached)
    return cached

  const negated: MiddlewareHandler = {
    priority: inner.priority,
    async handle(req) {
      try {
        await inner.handle(req)
      }
      catch (thrown) {
        if (isRefusal(thrown))
          return

        throw thrown
      }

      const { HttpError } = routerHttpErrorModule ??= await import('@stacksjs/error-handling/http-error')
      throw new HttpError(403, `Access denied. This route requires "${name}" not to apply.`)
    },
  }

  cache.set(name, negated)
  return negated
}

export function loadParsedMiddleware(parsed: ParsedMiddleware): MiddlewareHandler | null | Promise<MiddlewareHandler | null> {
  const negatedCache = parsed.negated ? (negatedMiddlewareCache ??= new Map()) : undefined
  const cached = middlewareCache?.get(parsed.name)
  if (cached !== undefined)
    return cached && negatedCache ? negateMiddleware(parsed.name, cached, negatedCache) : cached

  return loadMiddleware(parsed.name).then(handler =>
    handler && negatedCache ? negateMiddleware(parsed.name, handler, negatedCache) : handler,
  )
}

export function clearMiddlewareLoaderCaches(): void {
  middlewareCache = undefined
  negatedMiddlewareCache = undefined
  parsedMiddlewareCache = undefined
  middlewareAliasesPromise = null
  middlewareRegistryPromise = null
}

export function installMiddlewareHotReload(): () => void {
  if (process.env.APP_ENV === 'production' || process.env.NODE_ENV === 'production') {
    return () => { /* no-op outside dev */ }
  }

  const { clearAllMiddlewareCaches } = getHost()
  let fsWatchers: Array<{ close: () => void }> = []
  void (async () => {
    try {
      const fs = await import('node:fs')
      const targets = [
        appPath('Middleware'),
        appPath('Middleware.ts'),
      ]

      for (const target of targets) {
        try {
          if (!fs.existsSync(target)) continue

          const w = fs.watch(target, { recursive: true }, () => {
            log.debug('[middleware] hot-reload: clearing cache')
            clearAllMiddlewareCaches()
          })

          fsWatchers.push(w)
        }
        catch { /* file not watchable — skip */ }
      }
    }
    catch { /* node:fs not available — skip */ }
  })()
  return () => {
    for (const w of fsWatchers) {
      try { w.close() }
      catch { /* ignore */ }
    }

    fsWatchers = []
  }
}

export function parseMiddlewareEntry(middleware: string): ParsedMiddleware | Promise<ParsedMiddleware> {
  const cache = parsedMiddlewareCache ??= new Map()
  let parsed = cache.get(middleware)

  if (!parsed) {
    parsed = parseMiddlewareEntryUncached(middleware).then((resolved) => {
      cache.set(middleware, resolved)
      return resolved
    }, (error) => {
      cache.delete(middleware)
      throw error
    })

    cache.set(middleware, parsed)
  }

  return parsed
}

async function parseMiddlewareEntryUncached(middleware: string): Promise<ParsedMiddleware> {
  const timingName = middleware.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32)
  const negated = middleware.startsWith('!')
  const bare = negated ? middleware.slice(1) : middleware
  const aliases = await getMiddlewareAliases()

  if (Object.hasOwn(aliases, bare))
    return { name: bare, negated, timingName }

  const colonIndex = bare.indexOf(':')
  if (colonIndex === -1)
    return { name: bare, negated, timingName }

  return {
    name: bare.substring(0, colonIndex),
    negated,
    timingName,
    params: bare.substring(colonIndex + 1),
  }
}

export async function findUnresolvableRouteMiddleware(): Promise<Array<{ alias: string, routes: string[] }>> {
  const usage = new Map<string, { parsed: ParsedMiddleware, routes: string[] }>()

  for (const registry of getHost().getRouteStateRegistries()) {
    for (const [routeKey, state] of registry) {
      const entries = state.middleware
      if (!entries)
        continue

      for (const entry of entries) {
        const pending = parseMiddlewareEntry(entry)
        const parsed = pending instanceof Promise ? await pending : pending
        const alias = parsed.negated ? `!${parsed.name}` : parsed.name
        const seen = usage.get(alias) ?? { parsed, routes: [] }
        seen.routes.push(routeKey)
        usage.set(alias, seen)
      }
    }
  }

  if (!usage.has('csrf'))
    usage.set('csrf', { parsed: { name: 'csrf', negated: false, timingName: 'csrf' }, routes: ['(auto-injected on POST/PUT/PATCH/DELETE)'] })

  const unresolvable: Array<{ alias: string, routes: string[] }> = []

  for (const [alias, { parsed, routes }] of usage) {
    const handler = await loadParsedMiddleware(parsed)
    if (!handler || typeof handler.handle !== 'function')
      unresolvable.push({ alias, routes })
  }

  return unresolvable
}

export async function assertRouteMiddlewareResolvable(): Promise<void> {
  const unresolvable = await findUnresolvableRouteMiddleware()
  if (unresolvable.length === 0)
    return

  const detail = unresolvable
    .map(u => `"${u.alias}" (used by ${u.routes.join(', ')})`)
    .join('; ')
  throw new Error(`[Router] Unresolvable middleware alias(es): ${detail}. Check the alias map in app/Middleware.ts or add app/Middleware/<Class>.ts.`)
}
