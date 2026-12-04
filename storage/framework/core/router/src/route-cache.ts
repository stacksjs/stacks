import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { storagePath } from '@stacksjs/path/project'
import type { StacksRouterInstance } from './stacks-router'
import { getRouterCacheIntrospection, route as defaultRouter } from './stacks-router'

export const ROUTE_CACHE_VERSION = 1

export interface CachedRouteEntry {
  method: string
  path: string
  name?: string
  handler?: string
  closure?: boolean
  middleware: string[]
  paramNames: string[]
  paramColumns?: Record<string, string>
  scopedBindings?: boolean
  withTrashed?: boolean
  static: boolean
}

export interface CachedRedirectEntry {
  path: string
  to: string
  status: number
}

export interface RouteCacheManifest {
  version: typeof ROUTE_CACHE_VERSION
  generatedAt: string
  routeCount: number
  routes: CachedRouteEntry[]
  namedRoutes: Record<string, string>
  redirects: CachedRedirectEntry[]
  hasFallback: boolean
}

export interface RouteCacheSerializeOptions {
  /**
   * When `true`, throw an error if any registered route uses an inline closure
   * handler rather than a serializable string action/controller path.
   */
  strict?: boolean
}

/**
 * Default filesystem path for the compiled route manifest cache.
 */
export function defaultRouteCachePath(): string {
  try {
    return storagePath('framework/cache/routes.json')
  }
  catch {
    return join(process.cwd(), 'storage/framework/cache/routes.json')
  }
}

/**
 * Serialize a StacksRouter instance's registered routes, named routes,
 * redirects, parameter binding metadata, and fallback status into a plain
 * JSON-serializable `RouteCacheManifest`.
 */
export function serializeRouteManifest(
  router: StacksRouterInstance = defaultRouter,
  options: RouteCacheSerializeOptions = {},
): RouteCacheManifest {
  const introspection = getRouterCacheIntrospection(router)
  const routes: CachedRouteEntry[] = []
  const closureRoutes: string[] = []

  if (introspection) {
    for (const [routeKey, state] of introspection.routeStates.entries()) {
      if (routeKey === 'FALLBACK:*')
        continue

      const colonIdx = routeKey.indexOf(':')
      const method = colonIdx === -1 ? 'GET' : routeKey.slice(0, colonIdx)
      const path = colonIdx === -1 ? routeKey : routeKey.slice(colonIdx + 1)

      if (state.isClosure) {
        closureRoutes.push(`${method} ${path}`)
      }

      const paramNames = state.paramOrder ? [...state.paramOrder] : []
      const entry: CachedRouteEntry = {
        method,
        path,
        ...(state.name ? { name: state.name } : {}),
        ...(state.handlerKey ? { handler: state.handlerKey } : {}),
        ...(state.isClosure ? { closure: true } : {}),
        middleware: state.middleware ? [...state.middleware] : [],
        paramNames,
        ...(state.paramColumns && Object.keys(state.paramColumns).length > 0
          ? { paramColumns: { ...state.paramColumns } }
          : {}),
        ...(state.scopedBindings !== undefined ? { scopedBindings: state.scopedBindings } : {}),
        ...(state.withTrashed !== undefined ? { withTrashed: state.withTrashed } : {}),
        static: paramNames.length === 0,
      }
      routes.push(entry)
    }
  }

  if (options.strict && closureRoutes.length > 0) {
    throw new Error(
      `Unable to cache routes: closure-based routes cannot be serialized (${closureRoutes.join(', ')}).`,
    )
  }

  const namedRoutes: Record<string, string> = {}
  if (introspection) {
    for (const [name, path] of introspection.namedRoutes.entries()) {
      namedRoutes[name] = path
    }
  }

  const redirects: CachedRedirectEntry[] = introspection
    ? [...introspection.redirects.values()].map(r => ({
        path: r.path,
        to: r.to,
        status: r.status,
      }))
    : []

  return {
    version: ROUTE_CACHE_VERSION,
    generatedAt: new Date().toISOString(),
    routeCount: routes.length,
    routes,
    namedRoutes,
    redirects,
    hasFallback: introspection ? introspection.hasFallback() : false,
  }
}

/**
 * Serialize `router` and write the compiled route manifest JSON to disk.
 */
export async function writeRouteCache(
  router: StacksRouterInstance = defaultRouter,
  filePath: string = defaultRouteCachePath(),
  options: RouteCacheSerializeOptions = {},
): Promise<{ path: string, manifest: RouteCacheManifest }> {
  const manifest = serializeRouteManifest(router, options)
  const dir = dirname(filePath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }

  await Bun.write(filePath, `${JSON.stringify(manifest, null, 2)}\n`)
  return { path: filePath, manifest }
}

function isValidManifest(value: unknown): value is RouteCacheManifest {
  if (!value || typeof value !== 'object')
    return false
  const candidate = value as Partial<RouteCacheManifest>
  return candidate.version === ROUTE_CACHE_VERSION
    && Array.isArray(candidate.routes)
    && typeof candidate.namedRoutes === 'object'
    && candidate.namedRoutes !== null
    && Array.isArray(candidate.redirects)
    && typeof candidate.routeCount === 'number'
}

/**
 * Read and validate a cached route manifest from disk, returning `null` if the
 * cache does not exist or is invalid/corrupted.
 */
export async function readRouteCache(
  filePath: string = defaultRouteCachePath(),
): Promise<RouteCacheManifest | null> {
  try {
    const file = Bun.file(filePath)
    if (!(await file.exists()))
      return null

    const parsed = await file.json()
    return isValidManifest(parsed) ? parsed : null
  }
  catch {
    return null
  }
}

/**
 * Delete the cached route manifest file if present. Returns `true` if a cache
 * file was removed, `false` otherwise.
 */
export async function clearRouteCache(
  filePath: string = defaultRouteCachePath(),
): Promise<boolean> {
  if (!existsSync(filePath))
    return false

  try {
    unlinkSync(filePath)
    return true
  }
  catch {
    return false
  }
}

/**
 * Synchronously check whether a compiled route cache file exists on disk.
 */
export function hasRouteCache(filePath: string = defaultRouteCachePath()): boolean {
  return existsSync(filePath)
}
