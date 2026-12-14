/**
 * Stacks Router - Extends bun-router with action/controller resolution
 *
 * This module provides a router that wraps bun-router and adds the ability
 * to use string paths like 'Actions/MyAction' or 'Controllers/MyController@method'
 */

import type { Server } from 'bun'
import type { ActionResult, ActionValidations, ValidationResult } from '@stacksjs/actions'
import type { ActionHandler, ActionPath, EnhancedRequest, ExtractRouteParams, KnownRouteName, MiddlewareHandler as BunMiddlewareHandler, MiddlewareReference, PathForRouteName, RequestFor, Route, ServerOptions } from '@stacksjs/bun-router/runtime'
import { applyRequestEnhancements, applyResponseCompression, ENRICHED_NOT_FOUND_RESPONSE, response, Router, runWithRequest as runWithBunRouterRequest } from '@stacksjs/bun-router/runtime'
// Type-only: the sole value use was an `instanceof` check in
// `adaptMiddlewareForBunRouter`, which now detects the same objects
// structurally. An application that registers no global middleware therefore
// never loads the module (stacksjs/stacks#2778).
import type { Middleware } from './middleware'
// Side-import the EnhancedRequest module augmentation so every `req._foo`
// and `req.input(...)` access in this file type-checks without `as any`
// (stacksjs/stacks#1863 T-3).
import './request-augmentation'
import { flushRequestCaptures, observeHttpRequest, requestCaptureEnabled, setRuntimeCaptureSetting } from './request-capture'
import { recordPeerSocketSource } from './peer-socket-store'
import process from 'node:process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { Buffer } from 'node:buffer'
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { log, report } from '@stacksjs/logging/runtime'
import type { ResolvedRouteDeprecation, RouteDeprecationOptions } from './versioning'
import type { BindableModelLike, RouteModelResolver } from './route-model-binding'
import {
  defineRouteModelBinding,
  getRouteModelColumn,
  hasExplicitRouteModelBinding,
  hasRouteModelBindings,
  parseRouteParamBindings,
  registerRouteModelColumn,
  resolveRouteModel,
  verifyScopedBinding,
} from './route-model-binding'
import {
  recordLoadedRouterInstance,
  registerBootHook,
  registerShutdownHook,
  registerShutdownHookOnce,
  resetBootHooks,
  resetShutdownHooks,
  runBootHooks,
  runShutdownHooks,
  warnOnMultipleRouterInstances,
} from './lifecycle-hooks'
import type { BootHook, ShutdownHook } from './lifecycle-hooks'
import {
  BoundedMap,
  compileDomainPattern,
  compileParamConstraint,
  extractRequestHostname,
  matchDomainAndConstraints,
} from './domain-constraints'
export { resetBootHooks, resetShutdownHooks, runBootHooks, runShutdownHooks, warnOnMultipleRouterInstances }
export type { BootHook, ShutdownHook }
import { appPath, frameworkPath, projectPath, storagePath } from '@stacksjs/path/project'
import type { UploadedFile } from '@stacksjs/storage/uploaded-file'
import type { RequestInstance } from '@stacksjs/types'

const FLASH_OLD_INPUT_COOKIE = '_stacks_old_input'
const TRACING_CONFIGURED_KEY = Symbol.for('stacks.logging.tracingConfigured')

type TracingModule = typeof import('@stacksjs/logging/tracing')
type DeferModule = typeof import('./defer')
type VersioningModule = typeof import('./versioning')
type ResponseCookiesModule = typeof import('./response-cookies')
type CacheControlModule = typeof import('./cache-control')
type PaginationModule = typeof import('@stacksjs/pagination')
type ModuleResolutionModule = typeof import('@stacksjs/path/module-resolution')

let cachedTracingModule: TracingModule | undefined
let cachedDeferModule: DeferModule | undefined
let cachedVersioningModule: VersioningModule | undefined
let cachedResponseCookiesModule: ResponseCookiesModule | undefined
let cachedCacheControlModule: CacheControlModule | undefined
let cachedPaginationModule: PaginationModule | undefined
let cachedModuleResolutionModule: Promise<ModuleResolutionModule> | undefined

function loadTracingModule(): TracingModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedTracingModule ??= require('@stacksjs/logging/tracing') as TracingModule
}

function loadDeferModule(): DeferModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedDeferModule ??= require('./defer') as DeferModule
}

function loadVersioningModule(): VersioningModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedVersioningModule ??= require('./versioning') as VersioningModule
}

function loadResponseCookiesModule(): ResponseCookiesModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedResponseCookiesModule ??= require('./response-cookies') as ResponseCookiesModule
}

function loadCacheControlModule(): CacheControlModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedCacheControlModule ??= require('./cache-control') as CacheControlModule
}

function loadPaginationModule(): PaginationModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedPaginationModule ??= require('@stacksjs/pagination') as PaginationModule
}

function loadModuleResolutionModule(): Promise<ModuleResolutionModule> {
  return cachedModuleResolutionModule ??= import('@stacksjs/path/module-resolution')
}

function isTracingConfiguredFast(): boolean {
  return (globalThis as Record<symbol, unknown>)[TRACING_CONFIGURED_KEY] === true
    || Boolean(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim())
}

type QueryTracker = typeof import('./query-tracking').trackQuery
const DATABASE_QUERY_TRACKER_KEY = Symbol.for('stacks.database.queryTracker')
const queryTrackerGlobal = globalThis as Record<symbol, unknown>
// Database query notifications are synchronous, so install a callable hook at
// import time and load its diagnostic implementation on the first query. This
// preserves that first event without evaluating tracking code in HTTP-only
// processes. The loaded tracker replaces this function for every later query.
const loadQueryTracker: QueryTracker = (...args) => {
  const { trackQuery } = require('./query-tracking') as typeof import('./query-tracking')
  queryTrackerGlobal[DATABASE_QUERY_TRACKER_KEY] = trackQuery
  trackQuery(...args)
}
queryTrackerGlobal[DATABASE_QUERY_TRACKER_KEY] = loadQueryTracker

// --- Split-router-instance detection (stacksjs/stacks#1975 / #1982) ---------
recordLoadedRouterInstance(import.meta.path)

// Resolve a scaffold-defaults file (under storage/framework/defaults).
//
// Userland first: `buddy publish:middleware Csrf` copies the default into
// `app/Middleware/Csrf.ts` precisely so the app can change it, and named
// middleware already resolves that way (resolveMiddlewareClass below tries
// appPath before the defaults). The framework's own built-ins — Csrf, Cors,
// Compress — used to skip straight to the defaults tree, so a published
// override of exactly those three was loaded by nothing: the file sat in
// app/Middleware looking authoritative while every request ran the stock copy.
// A security policy that silently does not apply is worse than one that was
// never edited.
//
// Then a vendored checkout's storage/framework/defaults; then the published
// @stacksjs/defaults package (which ships the app/ + resources/ trees). Without
// that last fallback the router can't load default
// Actions/Middleware/Controllers on a node_modules deploy and the API server
// fails to boot.
let __defaultsPkgRoot: string | null | undefined
/*
 * Memoized, because the answer cannot change while the process runs and the
 * question was being asked on the hot path.
 *
 * `existsSync` is a synchronous stat, and the CSRF seeding below called this
 * three times on every GET - once to mint a render token, twice more to seed
 * the cookie - so a trivial JSON route paid three filesystem round trips
 * before it answered anything. Whether this checkout is vendored or installed
 * from node_modules is decided at install time, not at request time.
 */
let __defaultsPathCache: Map<string, string> | undefined
function resolveDefaultsPath(rel: string): string {
  const cached = __defaultsPathCache?.get(rel)
  if (cached !== undefined)
    return cached

  // `app/Middleware/Csrf.ts` → `app/Middleware/Csrf.ts` in the project root.
  // Only the `app/` tree is publishable to userland; `resources/` and the rest
  // of the defaults package have no userland counterpart.
  if (rel.startsWith('app/')) {
    const published = appPath(rel.slice('app/'.length))
    if (existsSync(published)) {
      const cache = __defaultsPathCache ??= new Map()
      cache.set(rel, published)
      return published
    }
  }

  const resolved = frameworkDefaultsPath(rel)
  const cache = __defaultsPathCache ??= new Map()
  cache.set(rel, resolved)
  return resolved
}

/**
 * The framework's own copy of a defaults file, never the app's published one:
 * the vendored tree, else the installed `@stacksjs/defaults` package.
 *
 * For a file the app's copy is merged over rather than replacing. The
 * middleware aliases are one: `app/Middleware.ts` is merged over the
 * framework's map, so reading the app's copy for both halves dropped every
 * alias the framework added after the app wrote its map.
 */
function frameworkDefaultsPath(rel: string): string {
  const vendored = storagePath(`framework/defaults/${rel}`)
  if (existsSync(vendored))
    return vendored

  if (__defaultsPkgRoot === undefined) {
    try {
      const pkgJson = Bun.resolveSync('@stacksjs/defaults/package.json', process.cwd())
      __defaultsPkgRoot = pkgJson.slice(0, pkgJson.lastIndexOf('/'))
    }
    catch {
      __defaultsPkgRoot = null
    }
  }
  return __defaultsPkgRoot ? `${__defaultsPkgRoot}/${rel}` : vendored
}

const NATIVE_ROUTE_PARAM = /^\{[A-Z_$][\w$]*\}$/i

function isNativeRouteMethod(method: string): boolean {
  return method === 'GET'
    || method === 'POST'
    || method === 'PUT'
    || method === 'PATCH'
    || method === 'DELETE'
    || method === 'OPTIONS'
    || method === 'HEAD'
}

function hasNativeCompatiblePath(path: string): boolean {
  if (path === '*')
    return true

  const segments = path.split('/')
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!
    if (segment === '' || NATIVE_ROUTE_PARAM.test(segment))
      continue
    if (segment === '*' && index === segments.length - 1)
      continue
    if (segment.includes('{') || segment.includes(':') || segment.includes('*'))
      return false
  }
  return true
}

/**
 * Production defaults to Bun's native matcher only when every eligible route
 * can keep the same semantics. One incompatible route keeps the whole table on
 * bun-router, since a native route can otherwise intercept a request that an
 * overlapping constrained, domain-scoped, or mixed-parameter route expected.
 */
export function shouldUseNativeRoutesByDefault(routes: readonly Route[]): boolean {
  let hasEligibleRoute = false
  for (const route of routes) {
    if (!isNativeRouteMethod(route.method) || route.handler instanceof Response)
      continue

    hasEligibleRoute = true
    if (route.nativeDispatch === false
      || route.domain
      || (route.constraints && Object.keys(route.constraints).length > 0)
      || !hasNativeCompatiblePath(route.path))
      return false
  }
  return hasEligibleRoute
}

import { getCurrentRequest, runWithRequestArgument, runWithRequestArguments, setAmbientRequestContext } from './request-context'
import { publishRouteMatch, routeMatchedChannel } from './route-observer'
import { isApiRequest, JSON_CONTENT_TYPE } from './api-shape'
import {
  BUILTIN_CSRF_MIDDLEWARE_KEY,
  createCsrfCookie,
  CSRF_COOKIE_NAME,
  csrfCookieToken,
  generateCsrfToken,
  isValidCsrfRequest,
  seedCsrfCookieIfMissing,
  setRuntimeCsrfAppUrl,
} from './csrf'
import { type FormRefusal, formRefusalOf } from './refuse'
import { internalServerErrorBody } from './error-body'
import { applySecurityHeaders, createJsonSecurityHeaders, secureSerializedJsonResponse, setRuntimeComplianceProfile } from './security-headers'
import type { CachePolicy } from './cache-control'

type ErrorHandlerModule = typeof import('./error-handler')
let errorHandlerModule: ErrorHandlerModule | undefined
let errorHandlerModuleLoad: Promise<ErrorHandlerModule> | undefined

/**
 * Load only the two config sections a programmatic router's `serve()` reads
 * (`server.captureRequests` and `compliance.profile`) so a standalone server
 * does not pay to import all 50+ application config modules and their
 * dependencies before binding a port.
 */
async function loadProgrammaticRouterConfig(): Promise<void> {
  const root = projectPath()
  if (process.env.SKIP_CONFIG_CACHE !== 'true') {
    const cachePath = join(root, 'storage', 'framework', 'cache', 'config.json')
    if (existsSync(cachePath)) {
      try {
        const parsed = JSON.parse(readFileSync(cachePath, 'utf-8')) as {
          app?: { url?: unknown }
          server?: { captureRequests?: boolean | { enabled?: boolean, exclude?: string[] }, maxRequestBodySize?: unknown }
          compliance?: { profile?: unknown }
        } | null
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          setRuntimeCaptureSetting(parsed.server?.captureRequests)
          setRuntimeMaxRequestBodySize(parsed.server?.maxRequestBodySize)
          setRuntimeComplianceProfile(parsed.compliance?.profile)
          setRuntimeCsrfAppUrl(parsed.app?.url)
          return
        }
      }
      catch {
        // Fall through to source config files when cache is unreadable.
      }
    }
  }

  const serverPath = join(root, 'config', 'server.ts')
  const compliancePath = join(root, 'config', 'compliance.ts')
  const [serverMod, complianceMod] = await Promise.all([
    existsSync(serverPath)
      ? import(pathToFileURL(serverPath).href).catch((err: unknown) => {
        log.warn(`[router] Failed to load config/server.ts: ${err instanceof Error ? err.message : String(err)}`)
        return undefined
      }) as Promise<{ default?: { captureRequests?: boolean | { enabled?: boolean, exclude?: string[] }, maxRequestBodySize?: unknown } } | undefined>
      : Promise.resolve(undefined),
    existsSync(compliancePath)
      ? import(pathToFileURL(compliancePath).href).catch((err: unknown) => {
        log.warn(`[router] Failed to load config/compliance.ts: ${err instanceof Error ? err.message : String(err)}`)
        return undefined
      }) as Promise<{ default?: { profile?: unknown } } | undefined>
      : Promise.resolve(undefined),
  ])
  setRuntimeCaptureSetting(serverMod?.default?.captureRequests)
  setRuntimeMaxRequestBodySize(serverMod?.default?.maxRequestBodySize)
  setRuntimeComplianceProfile(complianceMod?.default?.profile)
}

async function loadErrorHandlerModule(): Promise<ErrorHandlerModule> {
  return errorHandlerModule ??= await (errorHandlerModuleLoad ??= import('./error-handler'))
}

async function createErrorResponse(...args: Parameters<ErrorHandlerModule['createErrorResponse']>): Promise<Response> {
  return (await loadErrorHandlerModule()).createErrorResponse(...args)
}

async function createMiddlewareErrorResponse(...args: Parameters<ErrorHandlerModule['createMiddlewareErrorResponse']>): Promise<Response> {
  // A middleware that refused a browser form and said what to tell the
  // person (a stale CSRF token): its page, with that, rather than the error
  // page or a page of JSON. Everyone else gets the error as before
  // (stacksjs/stacks#3311).
  const [error, request] = args
  const refusal = formRefusalOf(error)
  if (refusal && isPageFormPost(request as EnhancedRequest))
    return refusedByAction(request as EnhancedRequest, refusal)
  return (await loadErrorHandlerModule()).createMiddlewareErrorResponse(...args)
}

async function createNotFoundErrorResponse(...args: Parameters<ErrorHandlerModule['createNotFoundResponse']>): Promise<Response> {
  return (await loadErrorHandlerModule()).createNotFoundResponse(...args)
}

async function renderRouterRefusalResponse(...args: Parameters<ErrorHandlerModule['renderRouterRefusalResponse']>): Promise<Response | null> {
  return (await loadErrorHandlerModule()).renderRouterRefusalResponse(...args)
}

interface RouterContextStore {
  data: Record<string, unknown>
  hidden: Record<string, unknown>
}

const CONTEXT_STORAGE_KEY = Symbol.for('stacks.utils.contextStorage')

function getSharedContextStorage(): AsyncLocalStorage<RouterContextStore> {
  const g = globalThis as Record<symbol, unknown>
  let storage = g[CONTEXT_STORAGE_KEY] as AsyncLocalStorage<RouterContextStore> | undefined
  if (!storage) {
    storage = new AsyncLocalStorage<RouterContextStore>()
    g[CONTEXT_STORAGE_KEY] = storage
  }
  return storage
}

// Route model binding helpers come from `./route-model-binding`, the one copy
// of them. That module imports nothing, which `tests/import-graph.test.ts`
// holds it to, so the server runtime entry pays only for the helpers it uses.


type RouteHandlerFn = (_req: EnhancedRequest) => Response | Promise<Response>
type AsyncRouteHandlerFn = (
  req: EnhancedRequest,
  preparedBaseResult?: Response | Promise<Response>,
  hasPreparedBaseResult?: boolean,
) => Promise<Response>

function bindAsyncRouteHandler(handler: AsyncRouteHandlerFn): AsyncRouteHandlerFn {
  return (req, preparedBaseResult, hasPreparedBaseResult = false) => runWithRequestArguments(
    req,
    handler,
    req,
    preparedBaseResult,
    hasPreparedBaseResult,
  )
}
const stacksRouteHandlers = new WeakSet<RouteHandlerFn>()

function rememberStacksRouteHandler(handler: RouteHandlerFn): RouteHandlerFn {
  stacksRouteHandlers.add(handler)
  return handler
}

/**
 * An inline handler, as a route file writes one.
 *
 * Wider than {@link RouteHandlerFn} on purpose: a function handler's return
 * value goes through `formatResult`, which turns an object into JSON, a string
 * into text, `null` into a 204 and a stream into a streamed response. The type
 * said `Response`, so `route.get('/x', () => ({ ok: true }))` - which works,
 * and is the shape most handlers actually want - did not compile, and the
 * workaround was to reach for `Response.json` or an `any`.
 *
 * `RouteHandlerFn` stays as it is: that is what a WRAPPED handler returns, and
 * by then `formatResult` has already run.
 */
type InlineRouteHandler = (_req: EnhancedRequest) => ActionResult | Promise<ActionResult>

/** Format an inline result without retaining one wrapper closure per route. */
function invokeInlineHandler(
  req: EnhancedRequest,
  handler: InlineRouteHandler,
  _unused: undefined,
): Response | Promise<Response> {
  const result = handler(req)
  if (result instanceof Promise)
    return result.then(value => formatResult(value, req))
  return formatResult(result, req)
}

/**
 * The same, with `request.params` narrowed to what the path declares.
 *
 * Declared as the FIRST overload on every route method so an inline arrow is
 * contextually typed by it. A single parameter typed as the whole
 * {@link StacksHandler} union gives TypeScript nothing to type an arrow with -
 * `route.get('/users/{id}', req => req.params.slugTypo)` compiled and returned
 * `undefined`, which is the failure a typed router exists to prevent.
 */
type StripParamColumns<TPath extends string>
  = TPath extends `${infer Before}{${infer Param}:${infer Col}?}${infer After}`
    ? Col extends string ? `${Before}{${Param}?}${StripParamColumns<After>}` : TPath
    : TPath extends `${infer Before}{${infer Param}:${infer Col}}${infer After}`
      ? Col extends string ? `${Before}{${Param}}${StripParamColumns<After>}` : TPath
      : TPath

type TypedInlineRouteHandler<TPath extends string>
  = (_req: RequestFor<StripParamColumns<TPath>>) => ActionResult | Promise<ActionResult>

export type StacksHandler = ActionPath | InlineRouteHandler | RouterAction

type StaticResponseMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'
const STATIC_RESPONSE_METHODS = new Set<StaticResponseMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

export interface StacksRouterConfig {
  verbose?: boolean
  /**
   * Discover route modules under the project's `routes/` directory when the
   * server starts. Disable this for programmatic routers whose complete route
   * table is registered through this instance.
   * @default true
   */
  autoDiscoverRoutes?: boolean
  /**
   * Generate and echo an `X-Request-ID` for every request. Disable only when
   * an upstream proxy already owns request correlation.
   * @default true
   */
  requestIds?: boolean
  /**
   * Protect cookie-authenticated state-changing routes and seed browser CSRF
   * cookies. Disable only for APIs that never authenticate with cookies.
   * @default true
   */
  csrf?: boolean
  /**
   * Run every handler inside an ambient request scope, so `request()` and
   * `getCurrentRequest()` resolve anywhere below it - across awaits, and
   * inside code that was never handed the request.
   *
   * That scope is an `AsyncLocalStorage`, and disabling this skips two of the
   * three entries a request makes (this one and bun-router's). An earlier note
   * here priced that at 0.24us per request on Bun 1.4.1, "around half of what
   * the framework costs over a hand-written Bun route". On Bun 1.4.2 it is not
   * measurable: the `stacks-no-context` target is `stacks-minimal` plus this
   * switch, and against it the scope-off profile ran between 0.87us dearer and
   * 0.56us cheaper across the four scenarios, both signs, every difference
   * inside the run's own spread. Three nested entries cost 42ns in isolation.
   *
   * So disable it for the API, not for the throughput: handlers that take their
   * request as an argument have no use for the scope, which is how every route
   * in this repository's own defaults is written. With it off, touching
   * `request()` throws and names this option rather than quietly answering with
   * empty defaults.
   * @default true
   */
  requestContext?: boolean
  /**
   * Enable per-request `@stacksjs/cache` memoization scope (`runWithCacheMemoScope`).
   * Set `false` to skip importing `@stacksjs/cache` on requests.
   * @default true
   */
  cacheMemoScope?: boolean
  /**
   * Enable per-request `@stacksjs/feature-flags` cache scope (`runWithFeatureCache`).
   * Set `false` to skip importing `@stacksjs/feature-flags` on requests.
   * @default true
   */
  featureCacheScope?: boolean
  /**
   * Enable optional `@stacksjs/debugbar` Pulse request/exception telemetry.
   * Set `false` to skip importing `@stacksjs/debugbar` on requests.
   * @default true
   */
  pulse?: boolean
}

export interface ImageTransformRouteOptions {
  /** Signing secret used to verify image transform URLs (defaults to `IMAGE_TRANSFORM_SECRET` or `APP_KEY`). */
  secret?: string
  /** Optional Storage disk name used by the default source resolver. */
  disk?: string
  /** Custom source resolver overriding the default Storage disk lookup. */
  resolveSource?: (path: string, request: Request) => Promise<Uint8Array | string | null | undefined> | Uint8Array | string | null | undefined
  /** Optional custom image transform pipeline. */
  transform?: (source: Uint8Array, params: Record<string, unknown>, request: Request) => Promise<{ bytes: Uint8Array, mimeType?: string, format?: string, width?: number, height?: number, etag?: string }> | { bytes: Uint8Array, mimeType?: string, format?: string, width?: number, height?: number, etag?: string }
  /** Cache-Control header value for transformed responses. */
  cacheControl?: string
  /** Maximum allowed output width in pixels. */
  maxWidth?: number
  /** Maximum allowed output height in pixels. */
  maxHeight?: number
  /** Deterministic clock override for tests. */
  now?: () => number
}

export interface TusRouteOptions {
  /** Custom tus upload store (defaults to `MemoryTusUploadStore`). */
  store?: unknown
  /** Optional Storage disk to persist completed uploads into. */
  storage?: unknown
  /** Optional function to map a completed upload to a storage key. */
  storageKey?: (upload: any) => string
  /** Override URL path prefix reported in Location headers (defaults to route prefix). */
  pathPrefix?: string
  /** Maximum permitted upload length in bytes (returns 413 when exceeded). */
  maxSize?: number
  /** Expiration TTL in milliseconds from creation. */
  ttlMs?: number
  /** Custom ID generator. */
  generateId?: () => string
  /** Deterministic clock override for tests. */
  now?: () => number
  /** Hook invoked once an upload completes and is finalized. */
  onUploadComplete?: (upload: any, context: { request: Request, store: any }) => void | Promise<void>
}

export interface OhDearHealthRouteOptions {
  /** Shared secret verified against the `oh-dear-health-check-secret` header (defaults to `OHDEAR_HEALTH_CHECK_SECRET`). */
  secret?: string
  /** Optional HealthRegistry instance (defaults to the global `Health` registry from `@stacksjs/health`). */
  registry?: { run: (options?: Record<string, unknown>) => Promise<any> }
  /** Optional run options forwarded to `registry.run(...)`. */
  runOptions?: Record<string, unknown>
}

// eslint-disable-next-line pickier/no-unused-vars
export type ControllerClass = new (...args: any[]) => Record<string, any>
export type ControllerReference = string | ControllerClass | Record<string, any>

interface GroupOptions {
  prefix?: string
  middleware?: MiddlewareReference | MiddlewareReference[]
  /** Domain pattern (e.g. `'{tenant}.example.com'` or `'api.example.com'`). */
  domain?: string
  /** Route name prefix applied to `.name(...)` inside the group (e.g. `'admin.'`). */
  as?: string
  /** Shared controller class, instance, or action prefix for routes in the group. */
  controller?: ControllerReference
  /**
   * When `true`, every route registered inside the group forces a JSON
   * response regardless of content negotiation — `formatResult()` skips
   * `isApiRequest()` and unconditionally returns JSON for strings,
   * primitives, `null`/`undefined`, etc. Use for `/api/*` groups that
   * should never serve HTML even if a browser navigates to them by
   * mistake. Action-level `apiResponse` still wins if set.
   */
  apiResponse?: boolean
  /**
   * How every route in the group answers a failed `validations` block, for
   * an API with its own error contract (a problem+json 400, say). An inner
   * group's renderer replaces an outer one; an action's own
   * `validationResponse` wins over both. See {@link ValidationResponder}.
   */
  validationResponse?: ValidationResponder
  /** Deprecate every route registered inside this group (emits RFC 9745/8594 headers + OpenAPI metadata). */
  deprecate?: RouteDeprecationOptions | true
  /** API version label stamped onto `request.apiVersion` and `Context` for routes inside this group. */
  version?: string
}

export type SingletonAction = 'show' | 'edit' | 'update' | 'create' | 'store' | 'destroy'

export interface SingletonRouteOptions {
  /** Also register `create` (for non-API) and `store` (`POST /<name>`). */
  creatable?: boolean
  /** Also register `destroy` (`DELETE /<name>`). */
  destroyable?: boolean
  only?: readonly SingletonAction[]
  except?: readonly SingletonAction[]
  middleware?: MiddlewareReference | MiddlewareReference[]
}

/**
 * Renders a failed `validations` block: the field errors in, the response out,
 * status included. Applies to callers that get data; a browser form post is
 * still sent back to its page, and a precognition probe keeps its 422.
 */
export type ValidationResponder = (errors: Record<string, string[]>, request: Request) => Response

let appValidationResponder: ValidationResponder | undefined

/**
 * The app-wide renderer for failed `validations` blocks; `undefined` puts the
 * framework's 422 envelope back. A route group's or an action's own
 * `validationResponse` wins over it.
 */
export function setValidationResponse(responder: ValidationResponder | undefined): void {
  appValidationResponder = responder
}

type ResourceAction = 'index' | 'store' | 'show' | 'update' | 'destroy'

interface ResourceRouteOptions {
  // `readonly`, so the declared signature's `readonly TOnly[]` - which is what
  // makes `only: ['index', 'show']` infer as literals rather than widening to
  // `ResourceAction[]` - is assignable to it. The implementation only reads.
  only?: readonly ResourceAction[]
  except?: readonly ResourceAction[]
  middleware?: MiddlewareReference | MiddlewareReference[]
}

/** `'PostAction'` → `'Post'`; anything else is left alone. */
type StripActionSuffix<T extends string> = T extends `${infer Base}Action` ? Base : T

/** `'Post'` → `'Actions/Post'`; an explicit `'Actions/…'` base is left alone. */
type WithActionsPrefix<T extends string> = T extends `Actions/${string}` ? T : `Actions/${T}`

/** The file-name half each CRUD action is composed from. */
interface ResourceKindOf {
  index: 'Index'
  store: 'Store'
  show: 'Show'
  update: 'Update'
  destroy: 'Destroy'
}

/**
 * The actions a call actually registers.
 *
 * `only` wins over `except`, matching the runtime: it checks `options.only`
 * first and never looks at `except` when both are given.
 */
type ActiveResourceActions<TOnly extends ResourceAction, TExcept extends ResourceAction>
  = [TOnly] extends [never]
    ? Exclude<ResourceAction, TExcept>
    : TOnly

/** The action files a call needs, given its base and its active actions. */
type RequiredResourceActions<TBase extends string, TActive extends ResourceAction>
  = `${WithActionsPrefix<StripActionSuffix<TBase>>}${ResourceKindOf[TActive]}Action`

/** Of those, the ones that do not exist. */
type MissingResourceActions<TBase extends string, TActive extends ResourceAction>
  = Exclude<RequiredResourceActions<TBase, TActive>, ActionPath>

/**
 * Every action a `resource()` call will register has to exist.
 *
 * Not "at least one of them" - that waves through the case this is really for.
 * `Actions/Cms/Page` has Index, Store, Update and Destroy but no Show, so
 * `route.resource('pages', 'Actions/Cms/Page')` registers a `GET /pages/{id}`
 * that 500s the first time anybody opens a page, while
 * `{ except: ['show'] }` is completely fine. Only the exact set answers that,
 * which is why `only` and `except` are inferred as literals and read here.
 *
 * Resolves to `unknown` when nothing is missing - an intersection with
 * `unknown` is the base itself - and otherwise to an object the base cannot
 * satisfy, whose property name puts the missing files in the error message.
 */
type ResourceBaseCheck<TBase extends string, TActive extends ResourceAction>
  = [MissingResourceActions<TBase, TActive>] extends [never]
    ? unknown
    : { 'these actions do not exist': MissingResourceActions<TBase, TActive> }

/**
 * Chainable route interface for middleware and naming support
 */
export interface ChainableRoute {
  /** Let a protocol handler own bounded body parsing and its error envelope. */
  parseBody: (enabled: boolean) => ChainableRoute
  /**
   * One middleware alias, or an array of them applied in order.
   *
   * The array form is what the implementation has always accepted - and what
   * `RouteOptions.middleware` and `register()` already declare - but this
   * interface said `string`, so `.middleware(['auth', 'can:x'])` was a type
   * error at every call site despite working.
   */
  middleware: (name: MiddlewareReference | readonly MiddlewareReference[]) => ChainableRoute
  name: (routeName: string) => ChainableRoute
  /**
   * Opt this route out of the default-on CSRF check.
   *
   * Use for endpoints that legitimately can't participate in
   * cookie-based CSRF (third-party webhooks, server-to-server callbacks
   * authenticated by signature). Bearer-token APIs are already exempt
   * automatically — only call `.skipCsrf()` for cookie-less endpoints
   * that aren't bearer-authenticated either.
   *
   * @example
   * ```ts
   * route.post('/webhooks/stripe', 'Actions/StripeWebhookAction').skipCsrf()
   * ```
   */
  skipCsrf: () => ChainableRoute
  /**
   * Force CSRF enforcement on this specific route, even if the underlying
   * action declares `skipCsrf: true` (or `csrf: false`). Lets a single
   * "browser-facing" route share an action with API/webhook routes that
   * legitimately want the skip — without giving up CSRF on the browser-
   * facing one. Wins over both the route-level `.skipCsrf()` and the
   * action-level skip flag. See stacksjs/stacks#1870 R-9.
   *
   * @example
   * ```ts
   * route.post('/webhooks/stripe', 'Actions/StripeWebhookAction').skipCsrf()
   * route.post('/admin/refund',    'Actions/StripeWebhookAction').requireCsrf()
   * ```
   */
  requireCsrf: () => ChainableRoute
  /**
   * Declaratively rate-limit this route (stacksjs/stacks#1870 R-8).
   * Wraps `rateLimit(routeKey, max).per(window)` so callers don't
   * have to remember to invoke it inside every action's `handle()`.
   * The bucket identity is the per-route default (auth user → token
   * → IP → 'anon'); 429s carry the standard `Retry-After`.
   *
   * @example
   * ```ts
   * route.post('/login',  'Actions/LoginAction').rateLimit(5, 'minute')
   * route.post('/search', 'Actions/SearchAction').rateLimit(30, 'minute')
   * route.post('/upload', 'Actions/UploadAction').rateLimit(3, 900) // 3 per 15 min
   * ```
   *
   * `window` accepts either a named period (`'second'`, `'minute'`,
   * `'hour'`, `'day'`) or a positive number of seconds for custom
   * windows.
   */
  rateLimit: (max: number, window: 'second' | 'minute' | 'hour' | 'day' | number) => ChainableRoute
  /**
   * How a CDN and browsers may cache this route's GET/HEAD responses:
   * `Cache-Control`, `CDN-Cache-Control`, `Vary`, `Cache-Tag` and a weak
   * `ETag` with `If-None-Match` handling. A response that sets a cookie, or
   * answers an `Authorization` request, is kept `private` unless the policy
   * allows it. See ./cache-control.
   *
   * @example
   * ```ts
   * route.get('/v1/suggest', 'Actions/SuggestAction').cache({ sMaxAge: 300, staleWhileRevalidate: 60, tags: ['suggest'] })
   * ```
   */
  cache: (policy: CachePolicy) => ChainableRoute
  /**
   * Say how an uptime monitor may check this route, or that it may not.
   *
   * `buddy hq:sync` works out a check for most routes from what the router
   * already knows (see `@stacksjs/hq/route-manifest`). This is the route's own
   * word where that is wrong or not enough. It changes nothing about how the
   * route is served.
   *
   * @example
   * ```ts
   * route.get('/reports/rebuild', 'Actions/RebuildAction').monitor(false)
   * route.get('/posts/{id}', 'Actions/PostShowAction').monitor({ path: '/posts/1' })
   * route.get('/beta', 'Actions/BetaAction').monitor({ expect: [404] })
   * ```
   */
  monitor: (option: RouteMonitorOption) => ChainableRoute
  /**
   * Enable Laravel-style scoped route model bindings so child models must
   * belong to their preceding parent model (404 on mismatch).
   */
  scopeBindings: () => ChainableRoute
  /**
   * Disable implicit scoped route model bindings for this route even when
   * custom parameter keys such as `{post:slug}` are used.
   */
  withoutScopedBindings: () => ChainableRoute
  /**
   * Include soft-deleted models during route model binding resolution.
   */
  withTrashed: (enabled?: boolean) => ChainableRoute
  /**
   * Constrain one or more route parameters by regex (returns 404 on mismatch).
   */
  where: (param: string | Record<string, string | RegExp>, regex?: string | RegExp) => ChainableRoute
  /** Constrain parameter(s) to digits (`^\d+$`). */
  whereNumber: (param: string | string[]) => ChainableRoute
  /** Constrain parameter(s) to ASCII letters (`^[A-Za-z]+$`). */
  whereAlpha: (param: string | string[]) => ChainableRoute
  /** Constrain parameter(s) to ASCII letters and digits (`^[A-Za-z0-9]+$`). */
  whereAlphaNumeric: (param: string | string[]) => ChainableRoute
  /** Constrain parameter(s) to standard UUID format. */
  whereUuid: (param: string | string[]) => ChainableRoute
  /** Constrain parameter(s) to Crockford Base32 ULID format. */
  whereUlid: (param: string | string[]) => ChainableRoute
  /** Constrain a parameter to an explicit allowlist of values. */
  whereIn: (param: string, values: readonly (string | number)[]) => ChainableRoute
  /** Per-route maximum request body size in bytes (returns 413 when exceeded). */
  maxBodySize: (bytes: number) => ChainableRoute
  /** Per-route handler execution deadline in milliseconds (returns 504 on timeout). */
  timeout: (ms: number) => ChainableRoute
  /** Mark this route as deprecated (emits RFC 9745 `Deprecation`, RFC 8594 `Sunset`/`Link`, and OpenAPI `deprecated`). */
  deprecate: (options?: RouteDeprecationOptions | true) => ChainableRoute
}

/** A route's own say in how it is monitored. `false` leaves it alone. */
export type RouteMonitorOption = false | {
  /** Statuses to accept: a code (`404`) or a class (`'2xx'`). */
  expect?: Array<number | string>
  /** The path to request, for a route with parameters. */
  path?: string
}

const CSRF_DEFAULT = 0
const CSRF_SKIPPED = 1
const CSRF_REQUIRED = 2
type RouteCsrfMode = typeof CSRF_DEFAULT | typeof CSRF_SKIPPED | typeof CSRF_REQUIRED

// Literal bitmasks preserve these flags and the declarations that follow them
// in the published module. The public contract test compiles the built API.
const ROUTE_ACCEPTS_CSRF = 0x01
const ROUTE_MAY_HAVE_BODY = 0x02
const ROUTE_RENDERS_CSRF = 0x04
const ROUTE_SEEDS_CSRF = 0x08
const ROUTE_FORCES_JSON = 0x10
const ROUTE_ACTION_SKIPS_CSRF = 0x20

/**
 * Mutable route-owned policy. The handler and chainable route retain one
 * object so middleware, CSRF overrides, and rate limits stay live without
 * separate registry lookups. Rate-limit state remains per route, allowing two
 * routes for the same action to declare different quotas.
 */
export interface RouteRateLimitConfig {
  max: number
  windowSeconds: number
}
interface RouteRuntimeState {
  parseBody?: boolean
  /** `.cache(policy)`: the cache headers for this route's responses (stacksjs/stacks#3566). */
  cache?: CachePolicy
  middleware?: string[]
  csrfMode: RouteCsrfMode
  rateLimit?: RouteRateLimitConfig
  monitor?: RouteMonitorOption
  /** Ordered parameter names parsed from the route path (e.g. `['user', 'post']`). */
  paramOrder?: string[]
  /** Custom lookup columns parsed from `{param:column}` segments (e.g. `{ post: 'slug' }`). */
  paramColumns?: Record<string, string>
  /** Explicit `.scopeBindings()` (`true`) or `.withoutScopedBindings()` (`false`). */
  scopedBindings?: boolean
  /** `.withTrashed()`: allow soft-deleted models during route model binding. */
  withTrashed?: boolean
  /** Route name assigned via `.name(...)`, stored per-route for route cache serialization. */
  name?: string
  /** String action/controller handler path if registered by string. */
  handlerKey?: string
  /** True when the route handler is an inline closure function. */
  isClosure?: boolean
  /** Parameter regex constraints attached via `.where*()`. */
  paramConstraints?: Record<string, RegExp>
  /** Per-route max request body size in bytes (`.maxBodySize()`). */
  maxBodySize?: number
  /** Per-route handler timeout in milliseconds (`.timeout()`). */
  timeoutMs?: number
  /** Domain pattern (e.g. `{tenant}.example.com`) when registered via `route.domain()`. */
  domain?: string
  /** Precompiled domain regex for host matching. */
  domainRegex?: RegExp
  /** Domain parameter names in capture order. */
  domainParams?: string[]
  /** RFC 9745/8594 deprecation metadata attached via `.deprecate()` or group `deprecate`. */
  deprecation?: ResolvedRouteDeprecation
  /** API version label attached via `route.version()` or group `version`. */
  version?: string
}

export interface RouterCacheIntrospection {
  routeStates: Map<string, RouteRuntimeState>
  namedRoutes: Map<string, string>
  redirects: Map<string, RedirectRoute>
  hasFallback: () => boolean
}

const routerCacheIntrospections = new WeakMap<StacksRouterInstance, RouterCacheIntrospection>()

/**
 * Internal/tooling introspection hook used by `route-cache.ts` to serialize
 * a router instance's compiled route manifest accurately.
 */
export function getRouterCacheIntrospection(routerInstance: StacksRouterInstance): RouterCacheIntrospection | undefined {
  return routerCacheIntrospections.get(routerInstance)
}
const routeStateRegistries = new Set<Map<string, RouteRuntimeState>>()
const clearedRouteKeysByRegistry = new WeakMap<Map<string, RouteRuntimeState>, Set<string>>()

/**
 * Decides whether a route bound to a string handler (`'Actions/…'`) may be
 * registered. Returns the reason to withhold it, or undefined to register it.
 */
export type RouteAdmission = (handler: string) => string | undefined

/** A route {@link withRouteAdmission} declined to register, and why. */
export interface WithheldRoute {
  method: string
  path: string
  handler: string
  reason: string
}

let routeAdmission: RouteAdmission | undefined
let withheldRoutes: WithheldRoute[] = []

/**
 * Register routes with an admission check in force, and report what it withheld.
 *
 * For the framework's default route bundles, whose actions can depend on
 * framework models an app has excluded from its schema. Registering one of
 * those routes served an endpoint that could only answer 500 over a table that
 * will never exist (stacksjs/stacks#2943). A withheld route is never handed to
 * bun-router, so it answers 404 like any route that does not exist, and the
 * chain API on it is inert.
 *
 * Applies to every router instance while `register` runs, and to nothing after.
 */
export async function withRouteAdmission(admit: RouteAdmission | undefined, register: () => Promise<void>): Promise<WithheldRoute[]> {
  const previous = routeAdmission
  const previousWithheld = withheldRoutes
  routeAdmission = admit
  withheldRoutes = []
  try {
    await register()
    return withheldRoutes
  }
  finally {
    routeAdmission = previous
    withheldRoutes = previousWithheld
  }
}

/**
 * Resolve a chainable-form `window` arg (`'minute'` or `300`) to a
 * positive integer of seconds. Throws on malformed input at
 * registration time so the typo surfaces at boot, not on the first
 * 429.
 */
function rateLimitWindowToSeconds(window: 'second' | 'minute' | 'hour' | 'day' | number): number {
  if (typeof window === 'number') {
    if (!Number.isFinite(window) || window <= 0) {
      throw new Error(`[Router] .rateLimit(): window must be a positive number of seconds, got ${window}`)
    }
    return Math.floor(window)
  }
  switch (window) {
    case 'second': return 1
    case 'minute': return 60
    case 'hour': return 3600
    case 'day': return 86_400
    default:
      throw new Error(`[Router] .rateLimit(): unknown period '${String(window)}'`)
  }
}

/**
 * FIFO-bounded Map. Wraps `Map` with a hard size cap; on overflow,
 * the oldest entry (Map insertion order) is evicted. Used for the
 * router's small framework-internal caches whose size is normally
 * bounded by action count, but which had no upper limit before —
 * tests that instantiate many short-lived routers would leak entries
 * across `createStacksRouter()` calls (stacksjs/stacks#1863 T-8).
 *
 * Insertion-order LRU is appropriate here because the access pattern
 * is "set once at action-load time, then many reads" — refreshing on
 * get would buy nothing since reads dominate.
 */
// BoundedMap is imported from `./domain-constraints`.

/**
 * Decide whether a request is authorized to read `/__routes` and
 * `/__openapi.json`.
 *
 * - When `STACKS_EXPOSE_ROUTES` is unset, the endpoint is allowed only
 *   outside production (`APP_ENV`/`NODE_ENV` !== `'production'`).
 * - When set to `'1'`, behaves as above (legacy "just turn it on" flag
 *   for dev convenience).
 * - When set to any other string, that value is treated as a shared
 *   secret. The request must echo it as `X-Stacks-Routes-Token`
 *   (header) or `?token=` (query string), compared in constant time.
 *   This branch works in any environment, prod included — without it,
 *   the previous behaviour silently published the entire route table
 *   to anyone who hit the URL in a `STACKS_EXPOSE_ROUTES=1`
 *   production deployment (stacksjs/stacks#1859 R-4).
 */
function isLocalExposeEnvironment(): boolean {
  const appEnv = (process.env.APP_ENV ?? '').trim().toLowerCase()
  const nodeEnv = (process.env.NODE_ENV ?? '').trim().toLowerCase()
  const name = appEnv || nodeEnv
  if (name === 'production' || name === 'prod' || name === 'staging')
    return false
  if (name === 'test' || name === 'testing')
    return true

  const appUrl = (process.env.APP_URL ?? '').trim()
  if (appUrl) {
    try {
      const host = new URL(appUrl.includes('://') ? appUrl : `https://${appUrl}`).hostname.toLowerCase()
      return host === 'localhost'
        || host.endsWith('.localhost')
        || host === '127.0.0.1'
        || host === '0.0.0.0'
        || host === '::1'
        || host === '[::1]'
    }
    catch {
      return false
    }
  }

  return name === '' || name === 'local' || name === 'dev'
}

let routerTimingSafeEqual: ((a: Buffer, b: Buffer) => boolean) | undefined

function isExposeRoutesAuthorized(req: Request): boolean {
  const flag = process.env.STACKS_EXPOSE_ROUTES ?? ''
  if (!flag || flag === '1') {
    return isLocalExposeEnvironment()
  }

  // Token mode — flag is the required value; request must echo it.
  const url = new URL(req.url)
  const submitted = req.headers.get('x-stacks-routes-token')
    || req.headers.get('X-Stacks-Routes-Token')
    || url.searchParams.get('token')
    || ''
  if (typeof submitted !== 'string' || submitted.length === 0) return false
  try {
    const a = Buffer.from(submitted, 'utf8')
    const b = Buffer.from(flag, 'utf8')
    if (a.length !== b.length) return false
    routerTimingSafeEqual ??= (process.getBuiltinModule('node:crypto') as typeof import('node:crypto')).timingSafeEqual
    return routerTimingSafeEqual(a, b)
  }
  catch {
    return false
  }
}

type CorsHeaderApplier = (req: Request, res: Response, cfg?: unknown) => Response
let corsHeaderApplierCache: { apply?: CorsHeaderApplier } = {}
type CompressionApplier = (req: Request, res: Response, bodySizeUpperBound?: number) => Promise<Response>
let compressionApplierCache: { apply?: CompressionApplier } = {}

/**
 * Apply the configured CORS policy to an outgoing response. Pulled
 * out as a helper so success-path and error-path responses both flow
 * through the same single CORS injection point — error paths used to
 * skip CORS entirely, which left browsers unable to read error bodies
 * cross-origin and forced individual middleware (Throttle 429,
 * Maintenance 503) to hand-roll `Access-Control-Allow-Origin: *`
 * regardless of policy. See stacksjs/stacks#1859 H-3, R-3.
 */
function applyCorsIfConfigured(req: EnhancedRequest, response: Response): Response | Promise<Response> {
  if (!req._corsConfig || !response) return response
  const cache = corsHeaderApplierCache
  if (!cache.apply)
    return loadAndApplyCorsHeaders(req, response, cache)
  try {
    return cache.apply(req as unknown as Request, response, req._corsConfig)
  }
  catch (err) {
    log.warn('[router] CORS header injection failed', { error: err })
    return response
  }
}

async function loadAndApplyCorsHeaders(req: EnhancedRequest, response: Response, cache: typeof corsHeaderApplierCache): Promise<Response> {
  try {
    const applyCorsHeaders = cache.apply ??= (await import(resolveDefaultsPath('app/Middleware/Cors.ts'))).applyCorsHeaders
    return applyCorsHeaders(
      req as unknown as Request,
      response,
      req._corsConfig,
    )
  }
  catch (err) {
    log.warn('[router] CORS header injection failed', { error: err })
    return response
  }
}

/**
 * Soft cap large enough to cover any realistic app's action count
 * (Stacks framework defaults today register ~120 actions); higher
 * gives us comfortable headroom for plugin authors without enabling
 * unbounded growth in long-lived test processes.
 */
const ACTION_CACHE_MAX = 5000

/**
 * Action-level CSRF opt-out cache, keyed by the resolved handler
 * import path. Populated lazily when an action with a string handler
 * is loaded — we read `action.skipCsrf` / `action.csrf` once at
 * load time and keep the answer here so the CSRF gate doesn't have to
 * re-import the module on every request.
 */
const actionSkipsCsrfCache = new BoundedMap<string, boolean>(ACTION_CACHE_MAX)

/**
 * Map of routeKey → handler-identifier so the CSRF gate can look up
 * action-level skip flags without re-importing the action module on
 * every request. Identifier is the original string handler path
 * (`'Actions/Foo'`); for function handlers the entry stays unset.
 */
const routeHandlerKeyRegistry = new BoundedMap<string, string>(ACTION_CACHE_MAX)

/**
 * Actions registered by import rather than by name, keyed by route.
 *
 * A route registered as `'Actions/ShowProject'` tells the OpenAPI generator
 * where to read the action's `validations` from. A route registered with the
 * action object itself has no such path - so without this the typed form would
 * silently document every one of its endpoints as accepting nothing, which is
 * the exact failure the handler registry was added to fix for the string form.
 */
let routeActionRegistry: Map<string, RouterAction> | undefined

/** HTTP methods that mutate state and therefore need CSRF protection. */
const CSRF_SEEDED_BY_HANDLE_REQUEST = Symbol.for('stacks.router.csrfSeededByHandleRequest')

/**
 * Set on a request whose route answers under a shared-cache policy. The CSRF
 * cookie is one visitor's, so it is never added to a response a CDN may hand
 * to everyone (stacksjs/stacks#3566).
 */
const SHARED_CACHE_ROUTE = Symbol.for('stacks.router.sharedCacheRoute')

/** Whether a response's own headers let a shared cache keep it. */
function sharedCacheableResponse(response: Response): boolean {
  if (response.headers.has('cdn-cache-control'))
    return true
  const cacheControl = response.headers.get('cache-control')?.toLowerCase() ?? ''
  return /(?:^|,)\s*(?:public|s-maxage=)/.test(cacheControl)
}
// Present only when formatJsonResult preapplied every framework header. The
// numeric value doubles as the metadata marker and a conservative compression
// input; it may overestimate the exact UTF-8 byte length, but never undershoots.
const FRAMEWORK_RESPONSE_BODY_SIZE_UPPER_BOUND = Symbol('stacks.router.frameworkResponseBodySizeUpperBound')
const NATIVE_DIRECT_ROUTE_REQUEST = Symbol('stacks.router.nativeDirectRouteRequest')
const CSRF_SECURE_TRANSPORT = Symbol.for('@stacksjs/router:csrf-secure-transport')
const secureNativeRouteRouters = new WeakSet<Router>()
const csrfEnabledNativeRouteRouters = new WeakSet<Router>()
/** Routers whose handlers were told to take the request as an argument. */
const routersWithoutRequestContext = new WeakSet<Router>()

interface ResolvedMiddleware {
  name: string
  timingName: string
  handler: MiddlewareHandler
  priority: number
  parameterName?: string
  params?: string
}

interface MiddlewareTiming {
  name: string
  ms: number
}

const EMPTY_MIDDLEWARE_TIMINGS: MiddlewareTiming[] = []
const EMPTY_MIDDLEWARE_ENTRIES: readonly string[] = []
const CSRF_ONLY_MIDDLEWARE: readonly string[] = ['csrf']

interface CachedMiddlewareChain {
  entries: readonly ResolvedMiddleware[]
  hasParams: boolean
}

/** Finished middleware descriptors, reused until a development cache clear. */
let resolvedMiddlewareEntryCache: Map<string, ResolvedMiddleware> | undefined
let resolvedMiddlewareChainCache: BoundedMap<string, CachedMiddlewareChain> | undefined
let resolvedCsrfOnlyMiddleware: ResolvedMiddleware[] | undefined

/**
 * Named route registry — keeps the original path plus the precomputed
 * placeholder names and a per-param replacement regex so `url()` can
 * substitute without recompiling regex on every call.
 *
 * For a site with 200 routes that each call `url()` 50× per request,
 * the previous shape was 10k regex compilations per request. Caching
 * at registration time makes each call O(params).
 */
interface NamedRoute {
  path: string
  paramNames: string[]
  /** `{name?}` placeholders: filled when given, their segment dropped when not. */
  optionalNames: string[]
  /** Pre-compiled `:name(?=$|/)` regex per param, anchored to a slash boundary. */
  colonRegex: Map<string, RegExp>
}
/**
 * Merge framework bootstrap names beneath the app's existing named routes.
 * The loader registers app files first and awaits this boot phase before
 * serving. Merging definitions also retains their compiled parameter shapes;
 * no ambient registration mode changes ordinary app name() semantics.
 */
export async function withFallbackRouteNames(register: () => Promise<unknown>): Promise<void> {
  const applicationNames = new Map(namedRouteRegistry)
  try {
    await register()
  }
  finally {
    if (applicationNames.size) {
      const registry = namedRouteRegistry ??= new Map()
      for (const [name, definition] of applicationNames) registry.set(name, definition)
    }
  }
}

let namedRouteRegistry: Map<string, NamedRoute> | undefined

/** The statuses `route.redirect()` answers with, as Laravel's `Route::redirect` takes them. */
export type RedirectStatus = 301 | 302 | 303 | 307 | 308
const REDIRECT_STATUSES = new Set<number>([301, 302, 303, 307, 308])

/** One `route.redirect()` / `route.permanentRedirect()` declaration, by its full path. */
export interface RedirectRoute {
  /** The incoming path, group prefix included. */
  path: string
  /** Where it sends the request: a path, or an absolute URL. */
  to: string
  status: RedirectStatus
}

/**
 * Every redirect the route files declared, so a process that does not serve
 * them can still answer them. The views server answers page paths and only
 * forwards `/api` to this router, so a root-mounted `route.redirect('/old', '/')`
 * reaches it through `storage/framework/auto-imports/routes.ts`, which
 * `generate:types` writes from this registry.
 */
let redirectRouteRegistry: Map<string, RedirectRoute> | undefined

function compileNamedRoute(path: string): NamedRoute {
  const paramNames = extractRouteParamNames(path)
  const colonRegex = new Map<string, RegExp>()
  for (const name of paramNames) {
    // Anchor on `/:name` and require the closing edge to be a slash or
    // end of string so `:user` doesn't accidentally match the prefix
    // of `:userId`. Replaces all occurrences globally.
    colonRegex.set(name, new RegExp(`(^|/):${name}(?=$|/)`, 'g'))
  }
  const optionalNames = [...new Set([...path.matchAll(/\{(\w+)\?\}/g)].map(m => m[1]!))]
  return { path, paramNames, optionalNames, colonRegex }
}

/**
 * Extract `{param}` and `:param` placeholder names from a route path so
 * `url()` can detect missing/typo'd args at generation time.
 *
 * The right-hand `:param` regex anchors with `(?=$|/)` to avoid the
 * prefix-match bug where `:user` would also match the leading chars
 * of `:userId` and the substitution would land inside the longer name.
 */
function extractRouteParamNames(routePath: string): string[] {
  const names = new Set<string>()
  for (const m of routePath.matchAll(/\{(\w+)\}/g)) {
    if (m[1]) names.add(m[1])
  }
  for (const m of routePath.matchAll(/(?:^|\/):(\w+)(?=$|\/)/g)) {
    if (m[1]) names.add(m[1])
  }
  return [...names]
}

/**
 * `:id` segments written as `{id}`. bun-router matches only the braced form,
 * so a route registered as `/posts/:id` answered 404 for `/posts/5` - while
 * `url()` and the route-param helpers, which read both forms, generated
 * links to it. Each `:name` that is a whole segment is converted; a colon
 * elsewhere in a segment (`/time/12:30`) is left as written.
 */
function braceParams(path: string): string {
  return path.includes(':') ? path.replace(/(^|\/):(\w+)(?=$|\/)/g, '$1{$2}') : path
}

/**
 * Generate a full URL for a named route, like Laravel's route() helper.
 *
 * Validates path parameters at call time so a typo'd argument
 * (`url('user.post', { userId: 1 })` against `/users/{id}`) throws
 * immediately with a list of expected names instead of silently
 * producing a URL with `{id}` left literal in the path.
 *
 * @example
 * ```typescript
 * // Define a named route
 * route.get('/api/email/unsubscribe', 'Actions/UnsubscribeAction').name('email.unsubscribe')
 *
 * // Generate URL
 * url('email.unsubscribe', { token: 'abc-123' })
 * // → https://stacksjs.com/api/email/unsubscribe?token=abc-123
 *
 * // With path parameters
 * route.get('/users/{id}/posts/{postId}', handler).name('user.post')
 * url('user.post', { id: 42, postId: 7 })
 * // → https://stacksjs.com/users/42/posts/7
 * ```
 */
/**
 * The params a named route needs, plus anything else that becomes query string.
 *
 * The required half comes from the path the name resolves to, so
 * `url('user.post', { id: 42 })` against `/users/{id}/posts/{postId}` stops
 * compiling instead of throwing at call time. Extra keys stay allowed: the
 * implementation appends whatever it did not consume as a query string, which
 * is what `url('email.unsubscribe', { token })` relies on.
 */
export interface UrlRouteKeyObject {
  getRouteKey?: () => string | number
  getRouteKeyName?: () => string
  slug?: string
  uuid?: string
  id?: string | number
  [key: string]: unknown
}

export type UrlParamValue = string | number | UrlRouteKeyObject

const URL_DEFAULTS_KEY = Symbol.for('stacks.router.urlDefaults')

function getUrlDefaultsStore(): Record<string, UrlParamValue> {
  const g = globalThis as Record<symbol, unknown>
  let store = g[URL_DEFAULTS_KEY] as Record<string, UrlParamValue> | undefined
  if (!store) {
    store = Object.create(null) as Record<string, UrlParamValue>
    g[URL_DEFAULTS_KEY] = store
  }
  return store
}

/**
 * Set default route parameters applied automatically by `url()` when a named
 * route requires (or optionally accepts) a parameter not explicitly supplied.
 */
export function setUrlDefaults(defaults: Record<string, UrlParamValue>): void {
  Object.assign(getUrlDefaultsStore(), defaults)
}

/** Read the current global URL defaults map. */
export function getUrlDefaults(): Record<string, UrlParamValue> {
  return { ...getUrlDefaultsStore() }
}

/** Clear all global URL defaults (useful in test teardown). */
export function clearUrlDefaults(): void {
  const store = getUrlDefaultsStore()
  for (const key of Object.keys(store))
    delete store[key]
}

function resolveUrlParamValue(value: UrlParamValue, preferredColumn?: string): string {
  if (value !== null && typeof value === 'object') {
    const obj = value as UrlRouteKeyObject
    if (typeof obj.getRouteKey === 'function')
      return String(obj.getRouteKey())
    if (typeof obj.getRouteKeyName === 'function') {
      const keyName = obj.getRouteKeyName()
      if (keyName && obj[keyName] !== undefined && obj[keyName] !== null)
        return String(obj[keyName])
    }
    if (preferredColumn && obj[preferredColumn] !== undefined && obj[preferredColumn] !== null)
      return String(obj[preferredColumn])
    if (typeof obj.slug === 'string' && obj.slug.length > 0)
      return obj.slug
    if (typeof obj.uuid === 'string' && obj.uuid.length > 0)
      return obj.uuid
    if (obj.id !== undefined && obj.id !== null)
      return String(obj.id)
  }
  return String(value)
}

export type UrlParams<TName extends string>
  = { [K in keyof ExtractRouteParams<PathForRouteName<TName>>]: UrlParamValue }
    & Record<string, UrlParamValue>

/** The keys of `T` that are not optional. */
type RequiredParamKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T]

/**
 * Whether `url()` must be given a second argument.
 *
 * Keyed on REQUIRED params: a path whose only placeholder is optional is
 * reachable with nothing at all, and demanding an empty object for it would be
 * the type getting in the way of the truth.
 */
type RequiresUrlParams<TName extends string>
  = [RequiredParamKeys<ExtractRouteParams<PathForRouteName<TName>>>] extends [never] ? false : true

// False positive: this is an overload signature, which has no body for its
// parameters to be used in. The implementation below uses them.
// eslint-disable-next-line unused-imports/no-unused-vars
export function url<TName extends KnownRouteName>(
  routeName: TName,
  ...params: RequiresUrlParams<TName> extends true ? [params: UrlParams<TName>] : [params?: UrlParams<TName>]
): string
export function url(routeName: string, params: Record<string, UrlParamValue> = {}): string {
  const named = namedRouteRegistry?.get(routeName)
  if (!named) {
    const availableRoutes = namedRouteRegistry ? [...namedRouteRegistry.keys()].join(', ') : ''
    throw new Error(`Route '${routeName}' is not defined. Available routes: ${availableRoutes}`)
  }

  // Merge URL.defaults() only for path parameters (required or optional) that
  // were not explicitly provided, so global defaults (e.g. `locale`) never
  // leak into unrelated routes' query strings.
  const defaultsStore = getUrlDefaultsStore()
  const effectiveParams: Record<string, UrlParamValue> = { ...params }
  for (const paramName of named.paramNames) {
    if ((!(paramName in effectiveParams) || effectiveParams[paramName] === undefined) && paramName in defaultsStore) {
      effectiveParams[paramName] = defaultsStore[paramName]!
    }
  }
  for (const optionalName of named.optionalNames) {
    if ((!(optionalName in effectiveParams) || effectiveParams[optionalName] === undefined) && optionalName in defaultsStore) {
      effectiveParams[optionalName] = defaultsStore[optionalName]!
    }
  }

  // Catch missing required path params before they end up as literal
  // `{id}` in the rendered URL — that bug was previously only caught
  // when the SPA tried to navigate to the bad URL.
  const missing = named.paramNames.filter(name => !(name in effectiveParams) || effectiveParams[name] === undefined)
  if (missing.length > 0) {
    throw new Error(
      `url('${routeName}'): missing required path param${missing.length > 1 ? 's' : ''} `
      + `[${missing.join(', ')}] for path '${named.path}'. `
      + `Pass them as the second argument: url('${routeName}', { ${named.paramNames.join(', ')} })`,
    )
  }

  let appUrl: string
  try {
    appUrl = process.env.APP_URL || 'https://localhost'
  }
  catch {
    appUrl = 'https://localhost'
  }

  appUrl = appUrl.replace(/\/$/, '')
  if (!appUrl.startsWith('http')) {
    appUrl = `https://${appUrl}`
  }

  // Substitute path parameters like {id}, {postId}, :id, :postId.
  // Curly substitution is plain string replace (faster than regex);
  // colon substitution uses the per-route precompiled regex captured
  // at registration time.
  let resolvedPath = named.path
  const queryParams: Record<string, string> = {}

  for (const [key, rawValue] of Object.entries(effectiveParams)) {
    if (rawValue === undefined)
      continue
    const preferredColumn = getRouteModelColumn(key)
    const resolvedVal = resolveUrlParamValue(rawValue, preferredColumn)
    const curly = `{${key}}`
    const optional = `{${key}?}`
    if (resolvedPath.includes(curly)) {
      resolvedPath = resolvedPath.replaceAll(curly, encodeURIComponent(resolvedVal))
    }
    else if (resolvedPath.includes(optional)) {
      resolvedPath = resolvedPath.replaceAll(optional, encodeURIComponent(resolvedVal))
    }
    else {
      const re = named.colonRegex.get(key)
      if (re && re.test(resolvedPath)) {
        re.lastIndex = 0
        resolvedPath = resolvedPath.replace(re, `$1${encodeURIComponent(resolvedVal)}`)
      }
      else {
        queryParams[key] = resolvedVal
      }
    }
  }

  // An optional placeholder nobody filled drops out with its segment:
  // `/posts/{slug?}` is `/posts`. It used to stay in the URL literally -
  // `/posts/{slug?}?slug=hello` when the value WAS given, since only the
  // required `{name}` form was ever substituted.
  for (const name of named.optionalNames)
    resolvedPath = resolvedPath.replaceAll(`/{${name}?}`, '').replaceAll(`{${name}?}`, '')
  if (resolvedPath === '')
    resolvedPath = '/'

  const queryString = Object.keys(queryParams).length > 0
    ? `?${new URLSearchParams(queryParams).toString()}`
    : ''

  return `${appUrl}${resolvedPath}${queryString}`
}

/**
 * A URL for a framework route that only some apps mount.
 *
 * `url()` accepts the names this app registers, which is what keeps it honest.
 * A framework default bundle (`email`, `forms`, `storefront`...) mounts only
 * when its feature is on, so code that ships in every app but runs only with
 * that feature - the newsletter's unsubscribe link, say - cannot name its route
 * through `url()` in an app that left the bundle off, although that code never
 * runs there. This takes the name as a plain string and resolves it the same
 * way, throwing the same error if the route is not mounted.
 */
export function bundleRouteUrl(routeName: string, params: Record<string, string | number> = {}): string {
  return (url as (name: string, params?: Record<string, string | number>) => string)(routeName, params)
}

/**
 * List the placeholder names a named route expects — handy for
 * codegen/test cases and for detecting typos before runtime.
 */
export function routeParams(routeName: string): string[] {
  const named = namedRouteRegistry?.get(routeName)
  return named ? [...named.paramNames] : []
}

/**
 * Every named route, as `name → path`.
 *
 * `listRegisteredRoutes()` reports a name by searching the named registry for a
 * matching path, which answers "what is this route called" and cannot answer
 * "what routes are there names for" - two routes on one path give the first
 * name found, and a name whose route was never registered is invisible.
 *
 * The type generator needs the second question: it writes this map into the
 * router's type registry so `url('users.shwo')` stops compiling. Reading the
 * registry directly is the only way to get every name.
 */
export function listNamedRoutes(): Record<string, string> {
  const out: Record<string, string> = {}
  if (namedRouteRegistry) {
    for (const [name, named] of namedRouteRegistry)
      out[name] = named.path
  }
  return out
}

/**
 * Every `route.redirect()` and `route.permanentRedirect()`, in registration
 * order, with group prefixes applied. Read by the type generator, which writes
 * the page-path ones for the views server.
 */
export function listRedirectRoutes(): RedirectRoute[] {
  return redirectRouteRegistry ? [...redirectRouteRegistry.values()] : []
}

/**
 * Snapshot of the registered routes — `{ method, path, name?, handler? }` per
 * route. Used by `buddy route:list`, the dev-server startup banner, and the
 * OpenAPI generator.
 *
 * `handler` is the string a route was registered with (`'Actions/…'`), and it
 * is absent for an inline function, which has no file to read anything out of.
 * The OpenAPI generator needs it to find the action's `validations`: it used to
 * guess the path by title-casing the route *name* (`posts.store` →
 * `Actions/PostsStoreAction`), which found a schema for the handful of routes
 * following that convention and silently described every other endpoint as
 * taking no input at all. The registry has known the real answer the whole
 * time; it was simply not being reported.
 */
export function listRegisteredRoutes(): Array<{ method: string, path: string, name?: string, handler?: string, action?: RouterAction, middleware?: string[], monitor?: RouteMonitorOption, rateLimit?: RouteRateLimitConfig, deprecation?: ResolvedRouteDeprecation, version?: string }> {
  // Index once per snapshot, preserving the first alias in insertion order.
  // Rebuild on every call so assigning an existing name to a new path is live.
  const namesByPath = namedRouteRegistry ? new Map<string, string>() : undefined
  if (namesByPath && namedRouteRegistry) {
    for (const [name, named] of namedRouteRegistry) {
      if (!namesByPath.has(named.path))
        namesByPath.set(named.path, name)
    }
  }
  const out: Array<{ method: string, path: string, name?: string, handler?: string, action?: RouterAction, middleware?: string[], monitor?: RouteMonitorOption, rateLimit?: RouteRateLimitConfig, deprecation?: ResolvedRouteDeprecation, version?: string }> = []
  // Route-state keys look like 'METHOD:/path'. We intentionally walk them
  // (not bunRouter.routes) so this works before serve() is called.
  const seen = new Set<string>()
  for (const registry of routeStateRegistries) {
    for (const key of registry.keys()) {
      if (seen.has(key)) continue
      seen.add(key)
      const idx = key.indexOf(':')
      if (idx === -1) continue
      const rawMethod = key.slice(0, idx)
      const method = rawMethod.includes('@') ? rawMethod.slice(0, rawMethod.indexOf('@')) : rawMethod
      const path = key.slice(idx + 1)
      const routeName = namesByPath?.get(path)
      const state = registry.get(key)
      out.push({
        method,
        path,
        name: routeName,
        handler: routeHandlerKeyRegistry.get(key),
        action: routeActionRegistry?.get(key),
        // What guards the route, which is what a registration-time gate has
        // to be checked against: whether a route ended up with `auth` is not
        // visible from its path (stacksjs/stacks#1955 follow-up).
        middleware: state?.middleware,
        // The route's own word on how it may be monitored (`.monitor()`).
        monitor: state?.monitor,
        // `.rateLimit(max, window)`: what an app or a test checks to know a
        // route is limited, which its path and middleware do not show.
        ...(state?.rateLimit ? { rateLimit: { ...state.rateLimit } } : {}),
        ...(state?.deprecation ? { deprecation: state.deprecation } : {}),
        ...(state?.version ? { version: state.version } : {}),
      })
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

/** Represents a middleware module with a handle method */
interface MiddlewareHandler {
  handle: (req: EnhancedRequest) => Promise<void> | void
  /**
   * Optional execution priority. Lower numbers run earlier. Defaults to
   * `DEFAULT_MIDDLEWARE_PRIORITY` (10) when unset — matches the
   * `Middleware` class default in `./middleware.ts`. The chain is sorted
   * by this field at request time so declared order can be authored
   * for readability while execution order remains coherent (CORS
   * before auth before throttle, etc.). See stacksjs/stacks#1863.
   */
  priority?: number
}

/**
 * How long the whole middleware chain gets before the router gives up on it
 * and answers 500, so a hung layer frees the worker instead of holding it.
 */
const MIDDLEWARE_TIMEOUT_MS = 30_000

/**
 * Whether `log.debug` would print, cached.
 *
 * `process.env` is a live view of the real environment in Bun, so reading
 * `LOG_LEVEL` is not a plain property access - and this gate sits on the
 * request path of every middleware-bearing route. The level is a boot-time
 * setting; re-asking per request only spends time discovering it has not
 * changed. Mirrors what `security-headers.ts` already does with its own flags.
 */
let _debugLoggingCache: boolean | undefined
function isDebugLogging(): boolean {
  if (_debugLoggingCache === undefined) {
    const level = (process.env.LOG_LEVEL || 'info').toLowerCase()
    _debugLoggingCache = level !== 'info' && level !== 'warn' && level !== 'error'
  }
  return _debugLoggingCache
}

const DEFAULT_MIDDLEWARE_PRIORITY = 10

/**
 * One-time warning for middleware priorities that fail the bounds check
 * (NaN, negative, or non-numeric). Tracked per name+value so a busy chain
 * doesn't spam the log on every request.
 */
let _warnedInvalidPriorities: Set<string> | undefined
function warnInvalidMiddlewarePriority(name: string, raw: unknown): void {
  const key = `${name}:${String(raw)}`
  if (_warnedInvalidPriorities?.has(key)) return
  const warnedPriorities = _warnedInvalidPriorities ??= new Set()
  warnedPriorities.add(key)
  log.warn(
    `[Router] Middleware '${name}' declared an invalid priority (${String(raw)}). `
    + `Priorities must be a finite non-negative number; falling back to default ${DEFAULT_MIDDLEWARE_PRIORITY}.`,
  )
}

/**
 * Adapt anything the `router.use(...)` API accepts into a shape bun-router's
 * `globalMiddleware` array understands.
 *
 * The bun-router contract is `(req, next) => Promise<Response>` — middleware
 * MUST call `next()` and return its Response, or the chain short-circuits to
 * a default `200 OK` empty body. The Stacks {@link Middleware} class uses a
 * simpler "return void to continue, throw a Response/HttpError to short-
 * circuit" contract, which is incompatible at the wire level.
 *
 * Previously callers had to remember to invoke `.toRouterHandler()` manually,
 * and forgetting silently broke every route in the chain. We now detect:
 *
 *  - real `Middleware` instances (via `instanceof`)
 *  - duck-typed objects with a `handle()` method (e.g. a default-exported
 *    plain object that mimics the Middleware shape — common in user code
 *    before they reach for the class)
 *
 * and route both through the same `next()`-aware wrapper. Bare functions and
 * string paths pass through unchanged.
 *
 * See stacksjs/stacks#1870 R-2.
 */
function adaptMiddlewareForBunRouter(
  /*
   * The same union `use()` accepts, including the two-argument
   * `(req, next) => Response` form. That arm was missing here, so the sync
   * chaining path had to cast to reach this function at all - and a cast at
   * the call site unchecks every other arm too. The bare-function
   * pass-through at the end of this function is already the correct handling
   * for it: bun-router has its own function branch.
   */
  middleware:
    | ActionHandler
    | BunMiddlewareHandler
    | Middleware
    | { handle: (req: EnhancedRequest) => void | Promise<void> },
): BunMiddlewareHandler {
  /*
   * A `Middleware` is recognised by the seam it exposes rather than by
   * `instanceof`, for two reasons. The class was this file's only value import
   * of `./middleware`, so a router that registers no global middleware used to
   * load the module for a type test it never passed. And `instanceof` misses an
   * otherwise valid instance that came from a second physical copy of the
   * package - a split install the router deliberately supports elsewhere - which
   * would silently drop it onto the slower generic branch below.
   *
   * `toRouterHandler()` already returns `(req, next) => Promise<Response>`,
   * which is exactly a MiddlewareHandler.
   *
   * Checked before the `{ handle() }` branch: an instance has both, and this is
   * the optimized one.
   */
  if (
    middleware
    && typeof middleware === 'object'
    && typeof (middleware as Partial<Middleware>).toRouterHandler === 'function'
  ) {
    return (middleware as Middleware).toRouterHandler()
  }
  // Duck-typed handler object: `{ handle(req) { … } }` without the class.
  // Function values DO have a `.handle` property only if explicitly assigned;
  // the `typeof !== 'function'` guard keeps bare functions on the pass-through
  // path so they hit bun-router's existing function branch.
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

  /*
   * Pass-through for the bare-function forms, which bun-router runs through
   * its own function branch.
   *
   * `ActionHandler` is a broad union that also admits a route path string and
   * a constructor; neither is usable as global middleware, and neither is what
   * any caller passes here. The narrowing says which arm this line is for.
   */
  return middleware as BunMiddlewareHandler
}

/**
 * Cache for loaded middleware handlers
 */
let middlewareCache: Map<string, MiddlewareHandler | null> | undefined

/**
 * Cache for the middleware alias map (loaded once from app/Middleware.ts).
 *
 * Stored as a Promise so concurrent first-callers all await the same
 * import instead of each kicking off their own — without the promise
 * guard, 50 in-flight requests on a cold dev server can each trigger
 * the dynamic import in parallel, which Bun deduplicates eventually
 * but the redundant `if/await` overhead shows up as visible jitter.
 */
let middlewareAliasesPromise: Promise<Record<string, string>> | null = null

/**
 * Load the middleware alias map, defaults first and the application's own on
 * top. Maps short names (e.g., 'auth') to class names (e.g., 'Auth').
 *
 * MERGED rather than either/or. The app's file used to replace the defaults
 * wholesale, which reads as an override and behaves as a deletion: every alias
 * the framework adds after a project was scaffolded is missing from that
 * project, silently, and the only symptom is a route whose guard resolves to
 * something else or to nothing. `generate:types` already unions both files into
 * `MiddlewareAlias`, so the type said those aliases existed while the runtime
 * had never heard of them.
 */
async function getMiddlewareAliases(): Promise<Record<string, string>> {
  if (middlewareAliasesPromise) return middlewareAliasesPromise
  middlewareAliasesPromise = (async (): Promise<Record<string, string>> => {
    const merged: Record<string, string> = {}

    for (const load of [
      () => import(frameworkDefaultsPath('app/Middleware.ts')),
      () => import(appPath('Middleware.ts')),
    ]) {
      try {
        const module = await load()
        Object.assign(merged, module.default ?? {})
      }
      catch {
        // A project without an `app/Middleware.ts`, or a checkout without the
        // defaults on disk, is normal. Only both missing leaves this empty.
      }
    }

    return merged
  })()
  return middlewareAliasesPromise
}

/**
 * Convert a kebab-case / snake_case / lowercase identifier to PascalCase
 * for middleware class file lookup. Plain capitalize-first failed for
 * common shapes like `ensure-verified` (became `Ensure-verified` and
 * the file `app/Middleware/EnsureVerified.ts` was missed).
 *
 * Memoized + module-scoped regex: the input set is small and bounded
 * (one entry per registered middleware), so caching is essentially free
 * memory-wise but skips the split-filter-map pipeline on every request.
 */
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

/**
 * Resolve a middleware alias to its class name
 * e.g., 'auth' → 'Auth', 'verified' → 'EnsureEmailIsVerified',
 *       'ensure-verified' → 'EnsureVerified'
 */
async function resolveMiddlewareName(name: string): Promise<string> {
  const aliases = await getMiddlewareAliases()
  const resolved = aliases[name] || toPascalCase(name)
  log.debug(`[middleware] Resolved: ${name} → ${resolved}`)
  return resolved
}

/**
 * The generated middleware registry: class name to file, resolved absolute.
 *
 * `buddy generate` writes `storage/framework/auto-imports/middleware.ts` from
 * `app/Middleware/` and the framework defaults behind it - the same map
 * `MiddlewareClasses` is `keyof`'d from, so a class name that type-checks in
 * `app/Middleware.ts` is one that resolves here.
 *
 * Null when the file is absent, and `loadMiddleware` falls back to the two
 * paths it always tried, so a project that has not run `buddy generate` still
 * works.
 */
let middlewareRegistryPromise: Promise<Record<string, string> | null> | null = null

async function getMiddlewareRegistry(): Promise<Record<string, string> | null> {
  if (middlewareRegistryPromise)
    return middlewareRegistryPromise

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

/**
 * Middleware a compiled app carries inside itself.
 *
 * `loadMiddleware` finds a middleware by importing its file: through the
 * auto-import registry under `storage/framework`, then `app/Middleware/`, then
 * the framework defaults. All three are paths on disk, and a compiled binary
 * has no project tree beside it, so every route behind `auth` answered 500
 * there and the automatic `csrf` check failed on every write: the app's own
 * routes were unreachable in exactly the build that bundles them.
 *
 * The same answer as `provideActions`: the build imports each middleware
 * statically and registers the loaders here, keyed by class name (`'Auth'`),
 * so the router resolves a name inside the bundle. An alias (`'auth'`) is
 * accepted too, for a caller that has no alias map to resolve it through.
 */
const providedMiddleware = new Map<string, () => Promise<{ default?: unknown }>>()

export function provideMiddleware(loaders: Record<string, () => Promise<{ default?: unknown }>>): void {
  for (const [name, load] of Object.entries(loaders))
    providedMiddleware.set(name.endsWith('.ts') ? name.slice(0, -3) : name, load)
  // A name that failed before it was provided must not stay failed,
  // and any cached sorted chains referencing overridden aliases must rebuild.
  middlewareCache = undefined
  negatedMiddlewareCache = undefined
  resolvedMiddlewareEntryCache = undefined
  resolvedMiddlewareChainCache = undefined
  resolvedCsrfOnlyMiddleware = undefined
}

/**
 * Load a middleware by name.
 *
 * Returns null when the alias cannot be resolved to a module with a
 * usable `handle()` — callers MUST treat null as fatal for the route
 * (fail closed), never as "skip this middleware". A found-but-broken
 * file (no default export / no handle method) is cached as null so the
 * breakage is deterministic; a missing file is NOT cached, so creating
 * the file in dev fixes the alias without a restart.
 */
async function loadMiddleware(name: string): Promise<MiddlewareHandler | null> {
  // Imports that outlive a reload may finish for their original request, but
  // must only populate the cache they started with.
  const cachedMiddleware = middlewareCache ??= new Map()
  if (cachedMiddleware.has(name)) {
    return cachedMiddleware.get(name) ?? null
  }

  const className = await resolveMiddlewareName(name)

  // A compiled app first. It has no auto-import registry and no source tree
  // beside it, so neither lookup below can find anything: the build imports
  // each middleware statically and hands the loaders over (provideMiddleware).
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

  // The registry first: it is exact, it already encodes the app-over-defaults
  // override, and it works inside a compiled binary where probing source
  // directories finds nothing.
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
      // A registry entry that fails to IMPORT is a broken file, not a missing
      // one, and the path fallback below would only find the same file again.
      log.error(`[Router] Failed to load middleware '${name}' from ${registered}:`, err)
      return null
    }
  }

  // Try loading from app/Middleware first (user overrides)
  let userPathError: unknown
  try {
    const userPath = appPath(`Middleware/${className}.ts`)
    const middleware = await import(userPath)
    const handler = (middleware.default ?? null) as MiddlewareHandler | null
    if (!handler || typeof handler.handle !== 'function') {
      // The file exists and shadows the framework default — a missing
      // default export here is a bug in the user's middleware, not a
      // reason to silently fall back to different behavior.
      log.error(`[Router] Middleware '${name}' resolved to ${userPath}, but the file has no default export with a handle() method`)
      cachedMiddleware.set(name, null)
      return null
    }
    cachedMiddleware.set(name, handler)
    return handler
  }
  catch (err: unknown) {
    userPathError = err
  }

  // Fall back to framework defaults
  try {
    const defaultPath = resolveDefaultsPath(`app/Middleware/${className}.ts`)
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
    // Surface BOTH lookup failures — the user-path error was previously
    // swallowed, which hid "user file exists but fails to import" behind
    // a misleading defaults-only message.
    const userMsg = userPathError instanceof Error ? userPathError.message : String(userPathError)
    log.error(`[Router] Failed to load middleware '${name}' (resolved to '${className}'). app/Middleware: ${userMsg}; defaults:`, err)
    return null
  }
}

/**
 * The merged middleware alias map: the framework defaults, with the
 * application's own map on top.
 *
 * Exported for diagnostics and tests. A copy, so a caller cannot edit the
 * cached map out from under the router.
 */
export async function middlewareAliases(): Promise<Record<string, string>> {
  return { ...(await getMiddlewareAliases()) }
}

/**
 * Load the application's middleware behind every alias and class name.
 *
 * The returned values are the same class-style handlers used by API routes.
 * Renderers such as stx can therefore use `app/Middleware.ts` and
 * `app/Middleware/*.ts` as the single middleware registry instead of asking
 * the application to define a second set of anonymous page-only functions.
 */
export async function loadMiddlewareHandlers(): Promise<Record<string, MiddlewareHandler>> {
  const aliases = await getMiddlewareAliases()
  const generated = await getMiddlewareRegistry()
  const references = new Set([
    ...Object.keys(aliases),
    ...Object.values(aliases),
    ...Object.keys(generated ?? {}),
  ])
  const handlers: Record<string, MiddlewareHandler> = {}

  // Group references by canonical middleware class name so each module is
  // imported once, sequentially. Concurrent `Promise.all` imports across the
  // full middleware set can stall on a cold Bun bytecode cache (#3485).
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
 * Negated middleware, by the name of the middleware being negated.
 *
 * Kept separate from `middlewareCache` so `'auth'` and `'!auth'` never collide,
 * and cleared alongside it on hot reload.
 */
let negatedMiddlewareCache: Map<string, MiddlewareHandler> | undefined
let routerHttpErrorModule: typeof import('@stacksjs/error-handling/http-error') | undefined

/**
 * Whether a thrown value is a middleware saying "no" rather than crashing.
 *
 * The `Middleware` contract is "return to continue, throw a `Response` or an
 * HTTP error to short-circuit", so a refusal is recognisable: a `Response`, or
 * an error carrying a status. A `TypeError` from a bug inside the middleware is
 * neither, and must not be read as a refusal - that is the difference between
 * `!auth` letting a guest through and `!auth` letting everyone through because
 * `Auth` happened to throw on a malformed header.
 */
function isShortCircuit(thrown: unknown): boolean {
  if (thrown instanceof Response)
    return true

  return typeof thrown === 'object'
    && thrown !== null
    && ('status' in thrown || 'statusCode' in thrown)
}

/**
 * Invert a middleware: pass when it refuses, refuse when it passes.
 *
 * `!auth` (a route for guests only) and `!env:production` are documented in
 * `app/Middleware.ts`, are legal in the `MiddlewareReference` type, and have a
 * type-level test asserting `.middleware('!auth')` compiles. Nothing
 * implemented them. `resolveMiddlewareName('!auth')` looked up an alias that
 * was not there, PascalCased the string into `'!auth'`, failed to find
 * `app/Middleware/!auth.ts`, and returned null - which the router correctly
 * treats as fatal, so the documented syntax aborted boot with "Unresolvable
 * middleware alias(es)".
 */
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
        if (isShortCircuit(thrown))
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

/**
 * Load the handler a parsed reference names, negated when it asked to be.
 */
function loadParsedMiddleware(parsed: ParsedMiddleware): MiddlewareHandler | null | Promise<MiddlewareHandler | null> {
  // Capture before loading: an old import must not fill a replacement cache
  // with a negation of the old handler.
  const negatedCache = parsed.negated ? (negatedMiddlewareCache ??= new Map()) : undefined
  // Resolved modules are synchronous values. Keep cached failures as null so
  // the caller still fails closed, and use the same cache hot reload clears.
  const cached = middlewareCache?.get(parsed.name)
  if (cached !== undefined)
    return cached && negatedCache ? negateMiddleware(parsed.name, cached, negatedCache) : cached

  return loadMiddleware(parsed.name).then(handler =>
    handler && negatedCache ? negateMiddleware(parsed.name, handler, negatedCache) : handler,
  )
}

/**
 * Clear the middleware cache (useful for hot-reload in development).
 *
 * `installMiddlewareHotReload()` will wire this up automatically when
 * called from the dev server — production should never invoke it.
 */
export function clearMiddlewareCache(): void {
  // Pending imports retain their old owner and cannot refill the new cache.
  corsHeaderApplierCache = {}
  compressionApplierCache = {}
  middlewareCache = undefined
  negatedMiddlewareCache = undefined
  resolvedMiddlewareEntryCache = undefined
  resolvedMiddlewareChainCache = undefined
  resolvedCsrfOnlyMiddleware = undefined
  // In-flight parses keep their original map and cannot refill this cache
  // with aliases from before a reload.
  parsedMiddlewareCache = undefined
  middlewareAliasesPromise = null
  middlewareRegistryPromise = null
  registeredActionResolver = undefined
  // Action-level CSRF skip cache + route-handler key registry are
  // populated lazily when actions load; they should be flushed in
  // lockstep with the middleware cache so a hot-reloaded action that
  // toggled its `skipCsrf` flag is re-read on the next request rather
  // than serving from a stale answer (stacksjs/stacks#1863 T-8).
  actionSkipsCsrfCache.clear()
  routeHandlerKeyRegistry.clear()
  routeActionRegistry = undefined
  // Same reasoning for the resolved CSRF middleware module: editing
  // `app/Middleware/Csrf.ts` in dev has to be picked up without a restart, and
  // it is now held as a module reference rather than re-imported per request.
  clearCsrfModuleCache()
}

/**
 * Watch `app/Middleware/` and `app/Middleware.ts` and invalidate the
 * cached middleware modules whenever a file changes. Intended for the
 * dev server only — calling this in production is a no-op (the
 * watcher handle is created but never fires anything user code cares
 * about). Returns a `disposer()` to stop watching.
 *
 * Without this hook, editing a middleware file in dev requires a
 * full server restart to see the change — the import map caches the
 * old version forever.
 */
export function installMiddlewareHotReload(): () => void {
  if (process.env.APP_ENV === 'production' || process.env.NODE_ENV === 'production') {
    return () => { /* no-op outside dev */ }
  }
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
            clearMiddlewareCache()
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

/**
 * Drop every registered route-state mapping.
 *
 * The registry is module-scoped and lives for the life of the process, which
 * is what `listRegisteredRoutes()` and the boot-time validators read. That is
 * correct at runtime — routes are registered once at boot — but it means a
 * test that registers a route keeps it visible to every later caller in the
 * same process, including `assertRouteMiddlewareResolvable()`. A suite that
 * deliberately registers an unresolvable alias therefore made an unrelated
 * file's `serverResponse()` throw on routes it never declared.
 *
 * `clearMiddlewareCache()` deliberately does NOT do this: it flushes resolved
 * middleware so a hot-reloaded file is re-read, while the routes themselves
 * must survive. Clearing the route table is a separate, coarser action.
 */
export function clearRouteMiddlewareRegistry(): void {
  // Request handlers retain their route's array so chainable middleware can
  // be read without a Map lookup on every dispatch. Empty those arrays before
  // dropping the registry entries so this test/reset seam still affects live
  // handlers exactly as it did before.
  for (const registry of routeStateRegistries) {
    const registeredKeys = clearedRouteKeysByRegistry.get(registry) ?? new Set<string>()
    for (const routeKey of registry.keys())
      registeredKeys.add(routeKey)
    clearedRouteKeysByRegistry.set(registry, registeredKeys)
    for (const state of registry.values()) {
      if (state.middleware)
        state.middleware.length = 0
    }
    registry.clear()
  }
  routeStateRegistries.clear()
}

/**
 * Route keys that inherited `apiResponse: true` from a `route.group({
 * apiResponse: true }, …)` declaration. Checked at request time to flip
 * `req._forceJson`, which makes `formatResult()` skip content negotiation.
 * Action-level `apiResponse` (read from the resolved Action instance) is
 * applied separately and wins over the group setting.
 */
let routeApiResponseRegistry: Set<string> | undefined

/** Route keys whose `route.group({ validationResponse })` renders their validation failures. */
let routeValidationResponseRegistry: Map<string, ValidationResponder> | undefined

/** One middleware reference, taken apart. */
interface ParsedMiddleware {
  /** The alias or class name to load, with any leading `!` removed. */
  readonly name: string
  /** Whether the reference was negated with a leading `!`. */
  readonly negated: boolean
  /** Sanitized Server-Timing label for the original reference. */
  readonly timingName: string
  /** Whatever followed the first `:`, when the reference is not itself an alias. */
  readonly params?: string
}

let parsedMiddlewareCache: Map<string, ParsedMiddleware | Promise<ParsedMiddleware>> | undefined

function parseMiddlewareEntry(middleware: string): ParsedMiddleware | Promise<ParsedMiddleware> {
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

/**
 * Parse a middleware reference into the name to load, its parameters, and
 * whether it was negated.
 *
 * The WHOLE reference is checked against the alias map before the colon is read
 * as a parameter separator, and that ordering is the fix for a guard that did
 * nothing. `app/Middleware.ts` ships `'env:production': 'EnvProduction'`, and
 * splitting first turned `.middleware('env:production')` into the alias `'env'`
 * with a parameter `'production'` - so it loaded `Env`, which accepts any of
 * the six known environments and ignores parameters outright. A route marked
 * production-only was open in local, dev and staging, and every one of the six
 * `env:*` aliases was unreachable. `'throttle:60,1'` is not an alias, so it
 * still splits and still passes `60,1` to `throttle`.
 *
 * Async because the alias map is loaded by dynamic import. The old sync
 * version could not consult it, which is why it did not.
 */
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

/**
 * Resolve every middleware alias referenced by a registered route and
 * report the ones that don't load. `csrf` is always checked too — it's
 * auto-injected on unsafe methods even when no route lists it.
 *
 * Resolution is inherently lazy (`.middleware(name)` is a sync chainable
 * that just records a string; the alias map and middleware modules load
 * via async dynamic import), so a throw at literal registration time is
 * impossible. Calling this after all routes are registered — the end of
 * `importRoutes()` and the compiled-binary boot in core/server — IS
 * effectively registration-time validation. See stacksjs/stacks#1957.
 */
export async function findUnresolvableRouteMiddleware(): Promise<Array<{ alias: string, routes: string[] }>> {
  const usage = new Map<string, { parsed: ParsedMiddleware, routes: string[] }>()
  for (const registry of routeStateRegistries) {
    for (const [routeKey, state] of registry) {
      const entries = state.middleware
      if (!entries)
        continue
      for (const entry of entries) {
        // Shared aliases are synchronous after their first parse.
        const pending = parseMiddlewareEntry(entry)
        const parsed = pending instanceof Promise ? await pending : pending
        // Reported without the parameters - those are the middleware's argument,
        // not part of what has to resolve - but WITH the `!`, because `auth` and
        // `!auth` are two different things to look up.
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

/**
 * Throw when any registered route references a middleware alias that
 * cannot be resolved. Fail-closed boot validation: a typo'd `auth` alias
 * must abort startup loudly, not serve the route unprotected (the
 * request-time guard in createMiddlewareHandler 500s as a backstop).
 */
export async function assertRouteMiddlewareResolvable(): Promise<void> {
  const unresolvable = await findUnresolvableRouteMiddleware()
  if (unresolvable.length === 0)
    return
  const detail = unresolvable
    .map(u => `"${u.alias}" (used by ${u.routes.join(', ')})`)
    .join('; ')
  throw new Error(`[Router] Unresolvable middleware alias(es): ${detail}. Check the alias map in app/Middleware.ts or add app/Middleware/<Class>.ts.`)
}

/**
 * Put the headers a middleware asked for on a response, as the success path
 * does after the action. Called first, so the router's own `X-Request-ID` and
 * `Server-Timing` still win a collision.
 *
 * A refusal returns from the middleware chain before that step, so a policy
 * set ahead of auth or CSRF - `Cache-Control: private, no-store` - was on the
 * 200 and missing from the 403 (stacksjs/stacks#2993).
 */
function applyRequestedResponseHeaders(req: EnhancedRequest, headers: Headers): void {
  const requested = req._responseHeaders
  if (!requested || typeof requested !== 'object')
    return
  for (const [name, value] of Object.entries(requested as Record<string, unknown>)) {
    if (typeof value === 'string')
      headers.set(name, value)
  }
}

/**
 * Run the callbacks a middleware asked to have once the answer is known, with
 * its status and the time it took. A refusal from the middleware chain reaches
 * this too, or a metrics middleware counted every 200 and no 401, 403 or 429
 * (stacksjs/stacks#3078). A callback that throws is ignored: the observation is
 * worth less than the request it observes.
 */
function runAfterResponse(req: EnhancedRequest, status: number, durationMs: number): void {
  const after = req._afterResponse
  if (!Array.isArray(after))
    return
  for (const callback of after) {
    try {
      if (typeof callback === 'function')
        callback({ status, durationMs })
    }
    catch { /* an observation is worth less than the request it observes */ }
  }
}

/** Milliseconds since the request stamped `_startNs`, or null when it did not. */
function elapsedSinceStart(req: EnhancedRequest): number | null {
  const startNs = req._startNs as bigint | undefined
  return startNs != null ? Number(process.hrtime.bigint() - startNs) / 1_000_000 : null
}

const RESPONSE_CACHE_POLICY_KEY = Symbol.for('stacks.router.cachePolicy')
const REQUEST_AUTH_STATE_KEY = Symbol.for('stacks.requestAuthState')
const GUARD_REQUEST_STATE_KEY = Symbol.for('stacks.authGuardStates')

function responseCachePolicyOf(response: Response | undefined): CachePolicy | undefined {
  return response ? (response as unknown as Record<symbol, CachePolicy | undefined>)[RESPONSE_CACHE_POLICY_KEY] : undefined
}

function hasRotatedRememberCookie(req: EnhancedRequest): boolean {
  const slots = req as unknown as Record<symbol, unknown>
  return slots[REQUEST_AUTH_STATE_KEY] !== undefined
    || slots[GUARD_REQUEST_STATE_KEY] !== undefined
    || (globalThis as { Auth?: unknown }).Auth !== undefined
}

function isBuiltinCsrfOnlyResolved(): boolean {
  return resolvedCsrfOnlyMiddleware !== undefined
    && resolvedCsrfOnlyMiddleware.length === 1
    && ((resolvedCsrfOnlyMiddleware[0]!.handler as unknown as Record<symbol, unknown>)[BUILTIN_CSRF_MIDDLEWARE_KEY] === true)
}

function finishSynchronousResult(
  req: EnhancedRequest,
  response: Response,
  csrfHandledByOuter: boolean,
  routeSeedsCsrf: boolean,
): Response | undefined {
  const frameworkMetadataApplied = typeof (response as unknown as Record<symbol, unknown>)[FRAMEWORK_RESPONSE_BODY_SIZE_UPPER_BOUND] === 'number'
  if (
    response.status >= 400
    || req._corsConfig
    || req._compress === true
    || req._startNs != null
    || Array.isArray(req._afterResponse)
    || req._responseHeaders
    || responseCachePolicyOf(response)
  ) {
    return
  }

  // formatJsonResult already applied every framework-owned header. A route
  // with CSRF disabled has no remaining response work, so keep its
  // synchronous result on the direct path without probing request markers.
  if (frameworkMetadataApplied && !routeSeedsCsrf)
    return response

  let finalized = response
  if (
    routeSeedsCsrf
    && !csrfHandledByOuter
    && (req as unknown as Record<symbol, unknown>)[CSRF_SEEDED_BY_HANDLE_REQUEST] !== true
  ) {
    const mod = loadCsrfModule()
    if (mod instanceof Promise)
      return
    if (mod) {
      finalized = mod.seedCsrfCookieIfMissing(
        req as unknown as Request,
        finalized,
        (req as unknown as { _csrfToken?: string })._csrfToken,
        frameworkMetadataApplied,
      )
    }
  }

  if (!frameworkMetadataApplied) {
    try {
      const requestId = req._requestId
      if (requestId)
        finalized.headers.set('X-Request-ID', requestId)
      applySecurityHeaders(finalized.headers)
    }
    catch {
      return
    }
  }
  return finalized
}

function routeCapabilityFlags(routeKey: string, handler: StacksHandler, csrfEnabled: boolean): number {
  const rawRouteMethod = routeKey.slice(0, routeKey.indexOf(':'))
  const routeMethod = (rawRouteMethod.includes('@') ? rawRouteMethod.slice(0, rawRouteMethod.indexOf('@')) : rawRouteMethod).toUpperCase()
  const action = isRouterAction(handler) ? handler : undefined
  const forcesJson = routeApiResponseRegistry?.has(routeKey) === true || action?.apiResponse === true
  let flags = 0
  if (csrfEnabled && (routeMethod === 'POST' || routeMethod === 'PUT' || routeMethod === 'PATCH' || routeMethod === 'DELETE'))
    flags |= ROUTE_ACCEPTS_CSRF
  if (routeMethod !== 'GET' && routeMethod !== 'HEAD')
    flags |= ROUTE_MAY_HAVE_BODY
  if (csrfEnabled && !forcesJson && (routeMethod === 'GET' || routeMethod === 'HEAD'))
    flags |= ROUTE_RENDERS_CSRF
  if (csrfEnabled && (routeMethod === 'GET' || routeMethod === 'HEAD' || routeMethod === 'OPTIONS'))
    flags |= ROUTE_SEEDS_CSRF
  if (forcesJson)
    flags |= ROUTE_FORCES_JSON
  if (action && (action.skipCsrf === true || action.csrf === false))
    flags |= ROUTE_ACTION_SKIPS_CSRF
  return flags
}

let routeRateLimitModule: typeof import('./rate-limit') | undefined

function applyPendingFlashInputCookie(req: EnhancedRequest, response: Response): Response {
  return loadResponseCookiesModule().applyPendingFlashInputCookie(req, response, requestIsSecure(req))
}

function formatCacheHeadersDirective(options: NonNullable<EnhancedRequest['_cacheHeadersOptions']>): string | null {
  const parts: string[] = []
  if (options.noStore) {
    parts.push('no-store')
  }
  else {
    if (options.public)
      parts.push('public')
    else if (options.private)
      parts.push('private')
    if (options.noCache)
      parts.push('no-cache')
    if (options.maxAge !== undefined)
      parts.push(`max-age=${options.maxAge}`)
    if (options.sMaxAge !== undefined)
      parts.push(`s-maxage=${options.sMaxAge}`)
    if (options.staleWhileRevalidate !== undefined)
      parts.push(`stale-while-revalidate=${options.staleWhileRevalidate}`)
    if (options.staleIfError !== undefined)
      parts.push(`stale-if-error=${options.staleIfError}`)
    if (options.mustRevalidate)
      parts.push('must-revalidate')
    if (options.immutable)
      parts.push('immutable')
  }
  return parts.length > 0 ? parts.join(', ') : null
}

function stripWeakTag(tag: string): string {
  const trimmed = tag.trim()
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2) : trimmed
}

function matchesEntityTagList(headerValue: string | null, currentEtag: string, weak: boolean): boolean {
  if (!headerValue)
    return false
  const trimmed = headerValue.trim()
  if (!trimmed)
    return false
  if (trimmed === '*')
    return true

  const candidates = trimmed.split(',').map(part => part.trim()).filter(Boolean)
  const currentIsWeak = currentEtag.startsWith('W/') || currentEtag.startsWith('w/')
  const currentOpaque = stripWeakTag(currentEtag)

  for (const candidate of candidates) {
    if (candidate === '*')
      return true
    if (weak) {
      if (stripWeakTag(candidate) === currentOpaque)
        return true
    }
    else {
      const candidateIsWeak = candidate.startsWith('W/') || candidate.startsWith('w/')
      if (!candidateIsWeak && !currentIsWeak && candidate === currentEtag)
        return true
    }
  }
  return false
}

/**
 * Consume `request._cacheHeadersOptions` (stamped by `cache.headers:...`
 * middleware) and apply `Cache-Control`, `ETag`, `Last-Modified`, and
 * conditional `304 Not Modified` / `412 Precondition Failed` handling.
 */
const MAX_AUTO_CACHE_ETAG_BYTES = 2 * 1024 * 1024

async function readStreamBounded(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ exceeded: false, bytes: Uint8Array } | { exceeded: true, stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        reader.releaseLock()
        const out = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          out.set(chunk, offset)
          offset += chunk.byteLength
        }
        return { exceeded: false, bytes: out }
      }
      if (!value || value.byteLength === 0)
        continue
      chunks.push(value)
      total += value.byteLength
      if (total > maxBytes) {
        let chunkIdx = 0
        const passthrough = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (chunkIdx < chunks.length) {
              controller.enqueue(chunks[chunkIdx++]!)
              return
            }
            const next = await reader.read()
            if (next.done) {
              reader.releaseLock()
              controller.close()
            }
            else if (next.value) {
              controller.enqueue(next.value)
            }
          },
          cancel(reason) {
            return reader.cancel(reason).finally(() => {
              try { reader.releaseLock() }
              catch {}
            })
          },
        })
        return { exceeded: true, stream: passthrough }
      }
    }
  }
  catch (err) {
    try { reader.releaseLock() }
    catch {}
    throw err
  }
}

async function applySetCacheHeadersIfConfigured(req: EnhancedRequest, response: Response): Promise<Response> {
  const options = req._cacheHeadersOptions
  if (!options)
    return response

  const method = req.method.toUpperCase()
  const headers = new Headers(response.headers)

  const cacheControl = formatCacheHeadersDirective(options)
  if (cacheControl)
    headers.set('Cache-Control', cacheControl)

  if (options.lastModified !== undefined && !headers.has('last-modified')) {
    const lm = options.lastModified instanceof Date
      ? options.lastModified.toUTCString()
      : String(options.lastModified)
    if (lm)
      headers.set('Last-Modified', lm)
  }

  let bodyBytes: Uint8Array | null = null
  let passthroughBody: ReadableStream<Uint8Array> | null = response.body
  let etag = headers.get('etag')
  const contentType = (headers.get('content-type') ?? '').toLowerCase()
  const isStreamOrBinary = contentType.includes('text/event-stream')
    || contentType.startsWith('application/octet-stream')
    || contentType.startsWith('video/')
    || contentType.startsWith('audio/')
  const declaredLen = Number(headers.get('content-length') ?? Number.NaN)
  const tooLargeForEtag = Number.isFinite(declaredLen) && declaredLen > MAX_AUTO_CACHE_ETAG_BYTES

  if (options.etag && !etag && response.status >= 200 && response.status < 300 && passthroughBody && !isStreamOrBinary && !tooLargeForEtag) {
    const bounded = await readStreamBounded(passthroughBody, MAX_AUTO_CACHE_ETAG_BYTES)
    if (!bounded.exceeded) {
      bodyBytes = bounded.bytes
      passthroughBody = null
      const digest = new Bun.CryptoHasher('sha256').update(bodyBytes).digest('base64url').slice(0, 27)
      etag = options.strongEtag ? `"${digest}"` : `W/"${digest}"`
      headers.set('ETag', etag)
    }
    else {
      passthroughBody = bounded.stream
    }
  }

  const cancelUnread = () => {
    if (passthroughBody)
      passthroughBody.cancel().catch(() => {})
  }

  const ifMatch = req.headers.get('if-match')
  if (ifMatch !== null && etag && !matchesEntityTagList(ifMatch, etag, false)) {
    cancelUnread()
    headers.delete('content-length')
    return new Response(null, { status: 412, statusText: 'Precondition Failed', headers })
  }

  const ifNoneMatch = req.headers.get('if-none-match')
  if (ifNoneMatch !== null && etag && matchesEntityTagList(ifNoneMatch, etag, true)) {
    cancelUnread()
    if (method === 'GET' || method === 'HEAD') {
      headers.delete('content-length')
      headers.delete('content-type')
      headers.delete('content-encoding')
      headers.delete('set-cookie')
      return new Response(null, { status: 304, statusText: 'Not Modified', headers })
    }
    headers.delete('content-length')
    return new Response(null, { status: 412, statusText: 'Precondition Failed', headers })
  }

  const lastModified = headers.get('last-modified')
  if (
    response.status === 200
    && (method === 'GET' || method === 'HEAD')
    && ifNoneMatch === null
    && lastModified
  ) {
    const ims = req.headers.get('if-modified-since')
    if (ims) {
      const imsMs = Date.parse(ims)
      const lmMs = Date.parse(lastModified)
      if (Number.isFinite(imsMs) && Number.isFinite(lmMs) && lmMs <= imsMs) {
        cancelUnread()
        headers.delete('content-length')
        headers.delete('content-type')
        headers.delete('content-encoding')
        headers.delete('set-cookie')
        return new Response(null, { status: 304, statusText: 'Not Modified', headers })
      }
    }
  }

  if (bodyBytes !== null) {
    return new Response(bodyBytes as BodyInit, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  return new Response(passthroughBody, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

interface RouterStoredIdempotentResponse {
  status: number
  statusText: string
  headers: Array<[string, string]>
  body?: string
  bodyBase64?: string
  fingerprint: string
  createdAt: number
}

interface RouterIdempotencyEntry {
  state: 'pending' | 'completed'
  fingerprint: string
  expiresAt: number
  response?: RouterStoredIdempotentResponse
}

const MAX_ROUTER_IDEMPOTENCY_ENTRIES = 10_000
const MAX_ROUTER_IDEMPOTENCY_BODY_BYTES = 1024 * 1024 // 1 MiB
const MAX_ROUTER_IDEMPOTENCY_LOCK_TTL_SECONDS = 60
const routerIdempotencyEntries = new Map<string, RouterIdempotencyEntry>()
const routerIdempotencyClaims = new Set<string>()

function pruneRouterIdempotencyEntries(now: number): void {
  for (const [k, rec] of routerIdempotencyEntries) {
    if (rec.expiresAt <= now)
      routerIdempotencyEntries.delete(k)
  }
  while (routerIdempotencyEntries.size >= MAX_ROUTER_IDEMPOTENCY_ENTRIES) {
    const oldest = routerIdempotencyEntries.keys().next().value
    if (oldest === undefined)
      break
    routerIdempotencyEntries.delete(oldest)
  }
}

const defaultRouterIdempotencyStore = {
  get(key: string): RouterIdempotencyEntry | null {
    const rec = routerIdempotencyEntries.get(key)
    if (!rec)
      return null
    if (rec.expiresAt <= Date.now()) {
      routerIdempotencyEntries.delete(key)
      return null
    }
    return rec
  },
  set(key: string, record: RouterIdempotencyEntry): void {
    const now = Date.now()
    if (!routerIdempotencyEntries.has(key) && routerIdempotencyEntries.size >= MAX_ROUTER_IDEMPOTENCY_ENTRIES)
      pruneRouterIdempotencyEntries(now)
    routerIdempotencyEntries.set(key, record)
  },
  setIfAbsent(key: string, record: RouterIdempotencyEntry): boolean {
    const now = Date.now()
    const existing = routerIdempotencyEntries.get(key)
    if (existing && existing.expiresAt > now)
      return false
    if (!existing && routerIdempotencyEntries.size >= MAX_ROUTER_IDEMPOTENCY_ENTRIES)
      pruneRouterIdempotencyEntries(now)
    routerIdempotencyEntries.set(key, record)
    return true
  },
  delete(key: string): void {
    routerIdempotencyEntries.delete(key)
  },
}

/** Clear the router's built-in post-response idempotency store (for tests). */
export function resetRouterIdempotencyStore(): void {
  routerIdempotencyEntries.clear()
  routerIdempotencyClaims.clear()
}

function replayRouterIdempotencyEntry(existing: RouterIdempotencyEntry, ctx: NonNullable<EnhancedRequest['_idempotencyContext']>): Response | null {
  if (existing.fingerprint !== ctx.fingerprint) {
    return Response.json(
      { error: 'Idempotency-Key was already used with a different request payload.' },
      { status: 422, headers: { 'Cache-Control': 'no-store' } },
    )
  }
  if (existing.state === 'pending') {
    return Response.json(
      { error: 'A request with this Idempotency-Key is currently in progress.' },
      { status: 409, headers: { 'Cache-Control': 'no-store' } },
    )
  }
  if (existing.response) {
    const headers = new Headers()
    for (const [k, v] of existing.response.headers) {
      if (k.toLowerCase() !== 'set-cookie')
        headers.append(k, v)
    }
    headers.set('Idempotency-Key', ctx.key)
    headers.set('Idempotency-Replayed', 'true')
    const status = existing.response.status
    if (status === 204 || status === 205 || status === 304)
      return new Response(null, { status, statusText: existing.response.statusText, headers })
    const payload = existing.response.bodyBase64 !== undefined
      ? Buffer.from(existing.response.bodyBase64, 'base64')
      : (existing.response.body ?? '')
    return new Response(payload, {
      status,
      statusText: existing.response.statusText,
      headers,
    })
  }
  return null
}

async function checkRouterIdempotencyBeforeHandler(req: EnhancedRequest): Promise<Response | null> {
  const ctx = req._idempotencyContext
  if (!ctx)
    return null

  const store = (ctx.store ?? defaultRouterIdempotencyStore) as typeof defaultRouterIdempotencyStore & {
    setIfAbsent?: (key: string, record: RouterIdempotencyEntry, ttlSeconds?: number) => Promise<boolean> | boolean
  }
  const lockTtlSeconds = Math.max(1, Math.min(ctx.ttlSeconds, MAX_ROUTER_IDEMPOTENCY_LOCK_TTL_SECONDS))
  const pendingEntry: RouterIdempotencyEntry = {
    state: 'pending',
    fingerprint: ctx.fingerprint,
    expiresAt: Date.now() + lockTtlSeconds * 1000,
  }

  if (typeof store.setIfAbsent === 'function') {
    const claimed = await store.setIfAbsent(ctx.storageKey, pendingEntry, lockTtlSeconds)
    if (!claimed) {
      const existing = await store.get(ctx.storageKey) as RouterIdempotencyEntry | null | undefined
      if (existing) {
        const replayed = replayRouterIdempotencyEntry(existing, ctx)
        if (replayed)
          return replayed
      }
      const retried = await store.setIfAbsent(ctx.storageKey, pendingEntry, lockTtlSeconds)
      if (!retried) {
        const retryExisting = await store.get(ctx.storageKey) as RouterIdempotencyEntry | null | undefined
        if (retryExisting) {
          const replayed = replayRouterIdempotencyEntry(retryExisting, ctx)
          if (replayed)
            return replayed
        }
        return Response.json(
          { error: 'A request with this Idempotency-Key is currently in progress.' },
          { status: 409, headers: { 'Cache-Control': 'no-store' } },
        )
      }
    }
    return null
  }

  if (routerIdempotencyClaims.has(ctx.storageKey)) {
    const existing = await store.get(ctx.storageKey) as RouterIdempotencyEntry | null | undefined
    if (existing) {
      const replayed = replayRouterIdempotencyEntry(existing, ctx)
      if (replayed)
        return replayed
    }
    return Response.json(
      { error: 'A request with this Idempotency-Key is currently in progress.' },
      { status: 409, headers: { 'Cache-Control': 'no-store' } },
    )
  }

  routerIdempotencyClaims.add(ctx.storageKey)
  try {
    const existing = await store.get(ctx.storageKey) as RouterIdempotencyEntry | null | undefined
    if (existing) {
      routerIdempotencyClaims.delete(ctx.storageKey)
      const replayed = replayRouterIdempotencyEntry(existing, ctx)
      if (replayed)
        return replayed
    }
    await (store.set as (key: string, value: unknown, ttl?: number) => Promise<void>)(ctx.storageKey, pendingEntry, lockTtlSeconds)
    return null
  }
  catch (err) {
    routerIdempotencyClaims.delete(ctx.storageKey)
    throw err
  }
}

async function releaseRouterIdempotencyOnError(req: EnhancedRequest): Promise<void> {
  const ctx = req._idempotencyContext
  if (!ctx)
    return
  const store = ctx.store ?? defaultRouterIdempotencyStore
  try {
    await store.delete(ctx.storageKey)
  }
  catch { /* ignore cleanup failure */ }
  finally {
    routerIdempotencyClaims.delete(ctx.storageKey)
  }
}

async function storeRouterIdempotencyResponse(req: EnhancedRequest, response: Response): Promise<Response> {
  const ctx = req._idempotencyContext
  if (!ctx)
    return response

  const store = ctx.store ?? defaultRouterIdempotencyStore
  try {
    if ((!ctx.cacheServerErrors && response.status >= 500) || response.status === 429) {
      await store.delete(ctx.storageKey)
      return response
    }

    const isBodyless = response.status === 204 || response.status === 205 || response.status === 304
    const maxBodyBytes = MAX_ROUTER_IDEMPOTENCY_BODY_BYTES
    const declaredLen = Number(response.headers.get('content-length') ?? Number.NaN)
    if (!isBodyless && Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
      await store.delete(ctx.storageKey)
      return response
    }

    let rawBytes: Uint8Array = new Uint8Array(0)
    if (!isBodyless && response.body) {
      const bounded = await readStreamBounded(response.body, maxBodyBytes)
      if (bounded.exceeded) {
        await store.delete(ctx.storageKey)
        const outHeaders = new Headers(response.headers)
        outHeaders.set('Idempotency-Key', ctx.key)
        return new Response(bounded.stream, {
          status: response.status,
          statusText: response.statusText,
          headers: outHeaders,
        })
      }
      rawBytes = bounded.bytes
    }

    const storedHeaders: Array<[string, string]> = []
    response.headers.forEach((value, key) => {
      // Never persist Set-Cookie into shared/replayed idempotency entries.
      if (key.toLowerCase() !== 'set-cookie')
        storedHeaders.push([key, value])
    })

    await store.set(
      ctx.storageKey,
      {
        state: 'completed',
        fingerprint: ctx.fingerprint,
        expiresAt: Date.now() + ctx.ttlSeconds * 1000,
        response: {
          status: response.status,
          statusText: response.statusText,
          headers: storedHeaders,
          bodyBase64: rawBytes.byteLength > 0 ? Buffer.from(rawBytes).toString('base64') : '',
          fingerprint: ctx.fingerprint,
          createdAt: Date.now(),
        },
      },
      ctx.ttlSeconds,
    )

    const outHeaders = new Headers(response.headers)
    outHeaders.set('Idempotency-Key', ctx.key)
    return new Response(isBodyless ? null : (rawBytes as BodyInit), {
      status: response.status,
      statusText: response.statusText,
      headers: outHeaders,
    })
  }
  catch (err) {
    try { await store.delete(ctx.storageKey) }
    catch { /* ignore */ }
    throw err
  }
  finally {
    routerIdempotencyClaims.delete(ctx.storageKey)
  }
}

/**
 * Create a wrapped handler with middleware support
 */
function createMiddlewareHandler(
  router: Router,
  routeStates: Map<string, RouteRuntimeState>,
  routeKey: string,
  handler: StacksHandler,
  csrfEnabled = true,
  globalParamPatterns?: Map<string, RegExp>,
): RouteHandlerFn {
  const routeState = routeStates.get(routeKey)

  /*
   * Everything about this route that a request cannot change, decided here.
   *
   * The method is in the route key, the handler is the argument, and the
   * group-level `apiResponse` flag is written by `registerRoute` before this
   * function is called - so all three were being re-derived per request from
   * data that was already fixed. The registries that the chainable API can
   * still mutate after registration (`.middleware()`, `.skipCsrf()`,
   * `.rateLimit()`) are retained as route-owned state so updates stay live.
   */
  const routeFlags = routeCapabilityFlags(routeKey, handler, csrfEnabled)
  const routeKeyColon = routeKey.indexOf(':')
  const routeHasPathParams = routeKeyColon !== -1
    && (routeKey.indexOf('{', routeKeyColon + 1) !== -1 || routeKey.indexOf(':', routeKeyColon + 1) !== -1)
  const groupValidationResponse = routeValidationResponseRegistry?.get(routeKey)
  const handlerKey = typeof handler === 'string' ? handler : undefined
  const synchronousInlineHandler = typeof handler === 'function'
    && handler.constructor.name !== 'AsyncFunction'
    ? handler as InlineRouteHandler
    : undefined
  const asynchronousInlineHandler = typeof handler === 'function'
    && handler.constructor.name === 'AsyncFunction'
    ? handler as InlineRouteHandler
    : undefined
  // Inline handlers use their shared formatter below. String handlers and
  // direct actions still need their specialized wrapper.
  const wrappedBase = typeof handler === 'function'
    ? undefined
    : wrapHandler(handler, true, routeKey)

  const handleAsyncInContext = async (
    req: EnhancedRequest,
    preparedBaseResult?: Response | Promise<Response>,
    hasPreparedBaseResult = false,
  ): Promise<Response> => {
    if (routeState?.name)
      req._routeName = routeState.name
    if (routeState?.version) {
      req.apiVersion = routeState.version
      const ctxStore = getSharedContextStorage().getStore()
      if (ctxStore?.data)
        ctxStore.data.apiVersion = routeState.version
    }
    if (!matchDomainAndConstraints(req, routeState, globalParamPatterns))
      return await createNotFoundErrorResponse(new URL(req.url).pathname, req)
    if (routeMatchedChannel.hasSubscribers)
      publishRouteMatch(req, routeKey, handler, routeState?.middleware)
    // `.cache({ canonicalQuery })`: send an equivalent URL to its canonical
    // form before doing any work, so the CDN keeps one entry for it.
    if (routeState?.cache && loadCacheControlModule().isSharedCachePolicy(routeState.cache))
      (req as unknown as Record<symbol, unknown>)[SHARED_CACHE_ROUTE] = true
    const canonicalQuery = routeState?.cache?.canonicalQuery
    if (canonicalQuery) {
      const redirect = loadCacheControlModule().canonicalQueryRedirect(req as unknown as Request, canonicalQuery)
      if (redirect)
        return redirect
    }
    // Parse body and enhance request first. parseRequestBody can throw
    // an HttpError(400/413) on malformed JSON/multipart or oversized body —
    // route that to the standard error response path instead of letting
    // it bubble out of the handler as an unhandled rejection.
    if ((routeFlags & ROUTE_MAY_HAVE_BODY) !== 0 && routeState?.parseBody !== false) {
      try {
        await parseRequestBody(req, routeState?.maxBodySize)
      }
      catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        return createMiddlewareErrorResponse(
          error as Error & { statusCode?: number, status?: number },
          req,
        )
      }
    }
    // bun-router dispatches only after its enhancer has installed both its
    // macros and the Stacks prototype. The fused enhancer also initializes the
    // request id, so running the public fallback decorator again here only
    // repeats params assignment and a marker lookup.
    const enhancedReq = req
    const csrfHandledByOuter = (enhancedReq as unknown as Record<symbol, unknown>)[CSRF_SEEDED_BY_HANDLE_REQUEST] === true

    // Mint the CSRF token before a browser document handler runs, not after.
    //
    // Seeding it on the way out (below) is too late for a server-rendered
    // page: the page is what has to embed the token in its forms, and on a
    // visitor's very first request it renders before any cookie exists. Their
    // first submit then fails CSRF - the one submit most likely to be somebody
    // trying the product for the first time.
    //
    // So the token is created here and pushed into the request's own cookie
    // header, which is where a template reads cookies from. The response
    // seeding below then reuses this exact value rather than generating a
    // second one, so what the page embedded and what the browser stores are
    // the same string. API-shaped GETs cannot render a form, so they defer
    // token generation until response seeding and avoid mutating the request.
    if (!csrfHandledByOuter && (routeFlags & ROUTE_RENDERS_CSRF) !== 0 && requestMayRenderHtml(enhancedReq)) {
      const renderTokenSeeding = seedCsrfTokenForRender(enhancedReq as unknown as Request & { _csrfToken?: string })
      if (renderTokenSeeding) await renderTokenSeeding
    }

    /*
     * Resolve action-level CSRF metadata before deciding whether to inject the
     * middleware, but only when this unsafe route actually receives a request.
     * Registration used to start every unsafe action import concurrently,
     * making an unrelated 404 load the full dependency graph of hundreds of
     * dashboard actions. The shared resolved-handler promise preserves the
     * first-request guarantee and deduplicates concurrent cold requests.
     *
     * A failed import is handled by the wrapped handler below. Until it can be
     * read, the secure default remains in force and CSRF stays enabled.
     */
    if (handlerKey && (routeFlags & ROUTE_ACCEPTS_CSRF) !== 0 && actionSkipsCsrfCache.get(handlerKey) === undefined) {
      const pending = resolveStringHandler(handlerKey)
      if (pending instanceof Promise) {
        try {
          await pending
        }
        catch { /* reported when the route invokes its wrapped handler */ }
      }
    }

    // Group-level apiResponse: flip `_forceJson` so `formatResult` skips
    // negotiation and always returns JSON. Action-level apiResponse is
    // applied later (inside the action wrapper) and wins by also setting
    // the same flag.
    if ((routeFlags & ROUTE_FORCES_JSON) !== 0) {
      ;req._forceJson = true
    }
    if (groupValidationResponse)
      req._validationResponse = groupValidationResponse

    // Helper for Route Model Binding (Laravel 11/12 parity + #2231):
    // Executed AFTER rate-limiting and authentication/CSRF/tenancy middleware
    // (before any `can:` middleware or route handler) so unauthenticated/throttled
    // callers never trigger DB lookups or 404-vs-401 enumeration oracles, and
    // tenancy context is already established when resolving bound models.
    const routeParamOrder = routeState?.paramOrder
    const hasRouteParams = (routeParamOrder && routeParamOrder.length > 0)
      || (enhancedReq.params !== undefined && Object.keys(enhancedReq.params).length > 0)
    let routeModelsResolved = false
    const ensureRouteModelsBound = async (): Promise<Response | null> => {
      if (routeModelsResolved)
        return null
      routeModelsResolved = true
      if (!hasRouteParams || !hasRouteModelBindings())
        return null

      const boundModels: Record<string, unknown> = {}
      const paramsToCheck = routeParamOrder && routeParamOrder.length > 0
        ? routeParamOrder
        : Object.keys(enhancedReq.params ?? {})

      let lastParentParam: string | undefined
      let lastParentModel: unknown

      for (const paramName of paramsToCheck) {
        const rawValue = enhancedReq.params?.[paramName]
        if (rawValue === undefined)
          continue

        const column = routeState?.paramColumns?.[paramName]
        const resolution = await resolveRouteModel(paramName, rawValue, enhancedReq, {
          column,
          withTrashed: routeState?.withTrashed,
          parentModels: { ...boundModels },
        })

        if (!resolution.bound)
          continue

        const isExplicitBinding = hasExplicitRouteModelBinding(paramName)
        const hasCanMiddleware = routeState?.middleware?.some(
          m => typeof m === 'string' && (m === 'can' || m.startsWith('can:')),
        ) === true

        if (resolution.model === undefined) {
          if (!isExplicitBinding && column === undefined && hasCanMiddleware) {
            continue
          }
          const notFound = await createNotFoundErrorResponse(new URL(enhancedReq.url).pathname, enhancedReq)
          return await applyCorsIfConfigured(enhancedReq, notFound)
        }

        const shouldScope = lastParentParam !== undefined && (
          routeState?.scopedBindings === true
          || (routeState?.scopedBindings !== false && column !== undefined)
        )
        if (shouldScope && !verifyScopedBinding(lastParentParam!, lastParentModel, paramName, resolution.model)) {
          const notFound = await createNotFoundErrorResponse(new URL(enhancedReq.url).pathname, enhancedReq)
          return await applyCorsIfConfigured(enhancedReq, notFound)
        }

        boundModels[paramName] = resolution.model
        lastParentParam = paramName
        lastParentModel = resolution.model
      }

      if (Object.keys(boundModels).length > 0) {
        enhancedReq.boundModels = boundModels
      }
      return null
    }

    if (
      !hasPreparedBaseResult
      && (synchronousInlineHandler || wrappedBase)
      && (routeFlags & ROUTE_ACCEPTS_CSRF) === 0
      && !routeState?.middleware?.length
      && !routeState?.rateLimit
      && !routeState?.cache
      && !routeState?.deprecation
      && !routeState?.version
      && !routeState?.timeoutMs
    ) {
      if (hasRouteParams && hasRouteModelBindings()) {
        const bindingEarlyResponse = await ensureRouteModelsBound()
        if (bindingEarlyResponse)
          return bindingEarlyResponse
      }
      try {
        preparedBaseResult = synchronousInlineHandler
          ? (getCurrentRequest() === enhancedReq
              ? invokeInlineHandler(enhancedReq, synchronousInlineHandler, undefined)
              : runWithRequestArguments(
                  enhancedReq,
                  invokeInlineHandler,
                  enhancedReq,
                  synchronousInlineHandler,
                  undefined,
                ))
          : (getCurrentRequest() === enhancedReq
              ? wrappedBase!(enhancedReq)
              : runWithRequestArgument(enhancedReq, wrappedBase!, enhancedReq))
      }
      catch (error) {
        preparedBaseResult = createHandlerErrorResponse(error, enhancedReq, routeKey, router)
      }
      hasPreparedBaseResult = true
      if (preparedBaseResult instanceof Response) {
        if (enhancedReq._pendingFlashInput)
          preparedBaseResult = applyPendingFlashInputCookie(enhancedReq, preparedBaseResult)
        if (hasRotatedRememberCookie(enhancedReq))
          preparedBaseResult = loadResponseCookiesModule().applyRotatedRememberCookie(enhancedReq, preparedBaseResult)
        const finished = finishSynchronousResult(enhancedReq, preparedBaseResult, csrfHandledByOuter, (routeFlags & ROUTE_SEEDS_CSRF) !== 0)
        if (finished)
          return finished
      }
    }

      // Declarative per-route rate-limit (stacksjs/stacks#1870 R-8).
      // Read once per request; routes that never called `.rateLimit()`
      // skip the call entirely. The shared limiter cache inside
      // `rate-limit.ts` keeps the bucket math coherent across requests
      // for the same `routeKey:max:window` shape.
      const rl = routeState?.rateLimit
      if (rl) {
        try {
          const { rateLimit: enforceRateLimit } = routeRateLimitModule ??= await import('./rate-limit')
          await enforceRateLimit(routeKey, rl.max).over(rl.windowSeconds)
        }
        catch (err) {
          // rateLimit() throws HttpError(429) with Retry-After headers
          // already attached. Route through the shared error responder
          // so the 429 shape matches every other framework error.
          return createMiddlewareErrorResponse(
            err as Error & { statusCode?: number, status?: number, headers?: Record<string, string> },
            req,
          )
        }
      }

      const userMiddleware = routeState?.middleware ?? EMPTY_MIDDLEWARE_ENTRIES

      // Default-on CSRF: every state-mutating method gets `csrf` injected
      // at the front of the chain unless:
      //   - the route author explicitly added `.skipCsrf()`
      //   - they already listed `csrf` themselves (don't double-run)
      //   - the resolved action exports `skipCsrf: true` / `csrf: false`
      //     (handled by stamping `_skipCsrf` on the request — the CSRF
      //     middleware itself bails when it sees that flag)
      // The bearer-token bypass and safe-method bypass live inside the
      // CSRF middleware itself, so they don't need to be re-checked here.
      // A route's method is fixed at registration, so whether CSRF could
      // apply at all was already known before this request arrived. HEAD is
      // served by the GET route and is not CSRF-protected either way, so
      // reading it off the route rather than the request changes nothing.
      let shouldInjectCsrf = false
      if ((routeFlags & ROUTE_ACCEPTS_CSRF) !== 0) {
        const alreadyHasCsrf = userMiddleware.some(m => m === 'csrf' || m.startsWith('csrf:'))
        const routeCsrfMode = routeState?.csrfMode ?? CSRF_DEFAULT
        const routeSkipped = routeCsrfMode === CSRF_SKIPPED
        const routeRequired = routeCsrfMode === CSRF_REQUIRED
        // Check action-level cache: an action exporting `skipCsrf: true`
        // means we should NOT inject the middleware at all (rather than
        // injecting it and having it self-bail). Skipping at injection
        // time avoids the import + parse cost of csrf.ts entirely on
        // hot webhook paths.
        const actionSkipped = (routeFlags & ROUTE_ACTION_SKIPS_CSRF) !== 0
          || (handlerKey ? actionSkipsCsrfCache.get(handlerKey) === true : false)
        // Decision order (stacksjs/stacks#1870 R-9):
        //   1. `.requireCsrf()` on the route wins over EVERYTHING — used to
        //      re-enable CSRF for a browser-facing route that shares an
        //      action with API/webhook routes that legitimately skip.
        //   2. Otherwise the union of the route- and action-level skip
        //      flags decides — either one is enough to bypass.
        shouldInjectCsrf = !alreadyHasCsrf && (routeRequired || (!routeSkipped && !actionSkipped))
      }

      // Only build a chain when there is one to build. A route with no
      // middleware and no CSRF injection - every GET that is not behind auth -
      // used to copy an empty array before sorting and walking it. When
      // nothing is prepended this aliases the registry's own array, which is
      // read-only from here on.
      const middlewareEntries: readonly string[] = shouldInjectCsrf
        ? (userMiddleware.length === 0 ? CSRF_ONLY_MIDDLEWARE : ['csrf', ...userMiddleware])
        : userMiddleware

      let middlewareTimings: MiddlewareTiming[] = EMPTY_MIDDLEWARE_TIMINGS
      if (middlewareEntries.length > 0) {
        // Only pay for pathname extraction when debug logging is actually on —
        // this runs per request on every middleware-bearing route. The level
        // gate mirrors `log.debug`'s own cheap-exit, and the cheap string slice
        // avoids a full `new URL()` parse on the hot path in production.
        if (isDebugLogging()) {
          const schemeEnd = req.url.indexOf('://')
          const pathStart = schemeEnd === -1 ? 0 : req.url.indexOf('/', schemeEnd + 3)
          const q = req.url.indexOf('?', pathStart < 0 ? 0 : pathStart)
          const urlPath = pathStart < 0 ? '/' : req.url.slice(pathStart, q === -1 ? undefined : q)
          // The method lives in the route key, which is where
          // `routeCapabilityFlags` reads it from too. Derived inside the gate
          // rather than hoisted alongside `routeFlags`: this log line is its
          // only consumer, so a route serving requests with debug logging off
          // should not pay to compute it.
          const rawRouteMethod = routeKey.slice(0, routeKey.indexOf(':'))
  const routeMethod = (rawRouteMethod.includes('@') ? rawRouteMethod.slice(0, rawRouteMethod.indexOf('@')) : rawRouteMethod).toUpperCase()
          log.debug(`[middleware] Executing chain: [${middlewareEntries.join(', ')}] for ${routeMethod} ${urlPath}`)
        }

        // Pre-resolve every entry to its handler + priority and cache the
        // sorted chain keyed by the exact middleware list. Each Middleware
        // instance declares an optional `priority` (lower runs earlier,
        // default 10); sorting once at cache-fill time avoids per-request
        // array allocations and sorting while preserving the Cors header
        // contract. See stacksjs/stacks#1863, #1859 (H-1).
        const chainKey = middlewareEntries.length === 1
          ? middlewareEntries[0]!
          : middlewareEntries.join('\0')
        const chainCache = resolvedMiddlewareChainCache ??= new BoundedMap<string, CachedMiddlewareChain>(2048)
        let cachedChain = chainCache.get(chainKey)
        let resolved: readonly ResolvedMiddleware[]

        if (cachedChain) {
          resolved = cachedChain.entries
          if (cachedChain.hasParams) {
            for (const entry of resolved) {
              if (entry.params && entry.parameterName) {
                enhancedReq._middlewareParams = enhancedReq._middlewareParams || {}
                enhancedReq._middlewareParams[entry.parameterName] = entry.params
              }
            }
          }
        }
        else {
          const cachedCsrfOnlyMiddleware = middlewareEntries === CSRF_ONLY_MIDDLEWARE
            ? resolvedCsrfOnlyMiddleware
            : undefined
          const built: ResolvedMiddleware[] = cachedCsrfOnlyMiddleware ? [...cachedCsrfOnlyMiddleware] : []
          const resolvedCache = resolvedMiddlewareEntryCache ??= new Map()
          const unresolvedEntries = cachedCsrfOnlyMiddleware ? EMPTY_MIDDLEWARE_ENTRIES : middlewareEntries
          let hasParams = false

          for (const middlewareEntry of unresolvedEntries) {
            let resolvedEntry = resolvedCache.get(middlewareEntry)
            if (!resolvedEntry) {
              const pending = parseMiddlewareEntry(middlewareEntry)
              const parsed = pending instanceof Promise ? await pending : pending
              const loaded = loadParsedMiddleware(parsed)
              const middleware = loaded instanceof Promise ? await loaded : loaded
              if (middleware && typeof middleware.handle === 'function') {
                const rawPriority = (middleware as { priority?: unknown }).priority
                let priority = DEFAULT_MIDDLEWARE_PRIORITY
                if (typeof rawPriority === 'number' && Number.isFinite(rawPriority) && rawPriority >= 0) {
                  priority = rawPriority
                }
                else if (rawPriority !== undefined) {
                  warnInvalidMiddlewarePriority(middlewareEntry, rawPriority)
                }
                resolvedEntry = {
                  name: middlewareEntry,
                  timingName: parsed.timingName,
                  handler: middleware,
                  priority,
                  parameterName: parsed.params ? parsed.name : undefined,
                  params: parsed.params,
                }
                resolvedCache.set(middlewareEntry, resolvedEntry)
              }
            }

            if (!resolvedEntry) {
              // Fail CLOSED. The previous `continue` served the route WITHOUT
              // the middleware — a typo'd `auth` alias silently unprotected the
              // route. Every entry point (including dev hot-reload cache clears
              // and late package registrations) must get a 500 instead.
              // Boot-time validation (assertRouteMiddlewareResolvable) catches
              // these earlier and louder; this branch is the request-time
              // guarantee. See stacksjs/stacks#1957.
              log.error(`[Router] Middleware '${middlewareEntry}' on ${routeKey} could not be resolved - failing closed`)
              const failClosedError = new Error(`Middleware '${middlewareEntry}' could not be resolved`)
              const failClosedResponse = await createErrorResponse(failClosedError, enhancedReq, { status: 500 })
              return await applyCorsIfConfigured(enhancedReq, failClosedResponse)
            }

            // Store middleware params on request for middleware to access.
            // Params are keyed by middleware name so this is order-independent.
            if (resolvedEntry.params && resolvedEntry.parameterName) {
              hasParams = true
              enhancedReq._middlewareParams = enhancedReq._middlewareParams || {}
              enhancedReq._middlewareParams[resolvedEntry.parameterName] = resolvedEntry.params
            }
            built.push(resolvedEntry)
          }

          // Stable sort — V8 + Bun guarantee Array.sort is stable since 2018,
          // so same-priority entries preserve insertion order. This keeps
          // declared sequencing within a priority band predictable.
          if (built.length > 1)
            built.sort((a, b) => a.priority - b.priority)

          if (middlewareEntries === CSRF_ONLY_MIDDLEWARE && !cachedCsrfOnlyMiddleware && built.length === 1 && resolvedCache === resolvedMiddlewareEntryCache)
            resolvedCsrfOnlyMiddleware = built

          // Only populate the active chain cache if no invalidation occurred while awaiting imports.
          if (resolvedCache === resolvedMiddlewareEntryCache && chainCache === resolvedMiddlewareChainCache) {
            cachedChain = { entries: built, hasParams }
            chainCache.set(chainKey, cachedChain)
          }
          resolved = built
        }

        // Run middleware in priority order
        const collectsMiddlewareTimings = enhancedReq._startNs != null
        if (collectsMiddlewareTimings)
          middlewareTimings = []

      /*
       * One budget for the chain, armed at most once per request.
       *
       * A misbehaving middleware that hangs - waiting forever on a deadlocked
       * external service - used to lock the request handler indefinitely, so
       * every layer got a 30s `setTimeout` plus a `Promise.race`, set and
       * cleared per middleware per request. Under load that is a lot of timers
       * and event-loop wakeups for a guard that fires approximately never.
       *
       * The budget now belongs to the chain rather than to each layer: it is
       * created lazily by the first middleware that actually returns a promise,
       * reused by the rest, and cleared once. A chain that spends 29s across
       * three layers and then hangs in a fourth surfaces at 30s instead of
       * 120s, which is closer to what the client's own timeout does anyway.
       * A middleware that finishes synchronously never arms anything.
       */
        let chainTimer: ReturnType<typeof setTimeout> | undefined
        let chainBudget: Promise<never> | undefined
        let runningMiddleware = ''

        try {
          for (const { name: middlewareName, timingName, handler: middleware } of resolved) {
          // Resolve route model bindings immediately before authorization `can:`
          // middleware so auth/csrf/tenancy/throttle always execute first.
          if (!routeModelsResolved && (middlewareName === 'can' || middlewareName.startsWith('can:'))) {
            const bindingEarlyResponse = await ensureRouteModelsBound()
            if (bindingEarlyResponse)
              return bindingEarlyResponse
          }
          // Per-middleware timing is appended to the request's Server-Timing
          // trail when the caller enabled timing by stamping `_startNs`.
          const mwStart = collectsMiddlewareTimings ? performance.now() : 0
          runningMiddleware = middlewareName
          try {
            const outcome = middleware.handle(enhancedReq)
            // Nothing to time out when the layer already finished. Arm the
            // shared chain budget only after the first asynchronous outcome.
            if (outcome && typeof (outcome as Promise<void>).then === 'function') {
              const outcomePromise = outcome as Promise<void>
              outcomePromise.catch(() => {})
              if (!chainBudget) {
                chainBudget = new Promise<never>((_, reject) => {
                  chainTimer = setTimeout(
                    () => reject(new Error(`Middleware '${runningMiddleware}' exceeded ${MIDDLEWARE_TIMEOUT_MS}ms`)),
                    MIDDLEWARE_TIMEOUT_MS,
                  )
                  chainTimer.unref?.()
                })
                // Marks the budget handled so a chain that finishes normally does not
                // leave an unhandled rejection behind when the timer eventually fires.
                chainBudget.catch(() => {})
              }
              await Promise.race([outcomePromise, chainBudget])
            }
            if (collectsMiddlewareTimings) {
              const elapsedMs = performance.now() - mwStart
              middlewareTimings.push({ name: timingName, ms: elapsedMs })
            }
          }
          catch (error) {
            // Even on a thrown middleware, record the timing so the
            // Server-Timing header on the error response is complete.
            // Without this, an auth-rejected 401 had no per-middleware
            // timings at all — making it impossible to tell from the
            // response whether the rejection was instant or hung first.
            if (collectsMiddlewareTimings) {
              const elapsedMs = performance.now() - mwStart
              middlewareTimings.push({ name: timingName, ms: elapsedMs })
            }
            log.debug(`[middleware] Blocked by: ${middlewareName}`)
            // Middleware can throw a Response directly (CORS preflight,
            // Maintenance, Throttle 429, etc.) to short-circuit the chain
            // with an exact status/body. Honor that pre-built response
            // verbatim — wrapping it as Error would lose the body and
            // status entirely.
            if (error instanceof Response) {
              try {
                applyRequestedResponseHeaders(enhancedReq, error.headers)
                const reqId = enhancedReq._requestId as string | undefined
                const startNs = enhancedReq._startNs as bigint | undefined
                const total = startNs != null ? Number(process.hrtime.bigint() - startNs) / 1_000_000 : null
                const parts = total != null ? [`total;dur=${total.toFixed(1)}`] : []
                for (const t of middlewareTimings) {
                  parts.push(`mw_${t.name};dur=${t.ms.toFixed(1)}`)
                }
                if (parts.length > 0) mergeServerTiming(error.headers, parts.join(', '))
                if (reqId) error.headers.set('X-Request-ID', reqId)
              }
              catch { /* immutable headers — leave the response alone */ }
              runAfterResponse(enhancedReq, error.status, elapsedSinceStart(enhancedReq) ?? 0)
              return await applyCorsIfConfigured(enhancedReq, error)
            }
            const err = error instanceof Error ? error : new Error(String(error))
            // Accept both `statusCode` (Express convention) and `status`
            // (HttpError convention) so framework auth/validation throws
            // surface as 4xx instead of falling through to a 500 page.
            const errorResponse = ('statusCode' in err || 'status' in err)
              ? await createMiddlewareErrorResponse(
                  err as Error & { statusCode?: number, status?: number },
                  enhancedReq,
                )
              : await (() => {
                  log.error(`[Router] Middleware '${middlewareName}' threw an unexpected error:`, err)
                  return createErrorResponse(err, enhancedReq, { status: 500 })
                })()
            // Attach Server-Timing to the error response too — same
            // shape as the success path, so dashboards don't have to
            // special-case errored requests.
            try {
              applyRequestedResponseHeaders(enhancedReq, errorResponse.headers)
              const reqId = enhancedReq._requestId as string | undefined
              const startNs = enhancedReq._startNs as bigint | undefined
              const total = startNs != null ? Number(process.hrtime.bigint() - startNs) / 1_000_000 : null
              const parts = total != null ? [`total;dur=${total.toFixed(1)}`] : []
              for (const t of middlewareTimings) {
                parts.push(`mw_${t.name};dur=${t.ms.toFixed(1)}`)
              }
              if (parts.length > 0) mergeServerTiming(errorResponse.headers, parts.join(', '))
              if (reqId) errorResponse.headers.set('X-Request-ID', reqId)
            }
            catch { /* immutable headers — leave the response alone */ }
            runAfterResponse(enhancedReq, errorResponse.status, elapsedSinceStart(enhancedReq) ?? 0)
            return await applyCorsIfConfigured(enhancedReq, errorResponse)
          }
          }
        }
        finally {
          // One timer, cleared on every way out of the chain - including the
          // early returns above - so a settled request leaves nothing pending.
          if (chainTimer)
            clearTimeout(chainTimer)
        }
      }

      // Resolve Route Model Binding now that rate-limiting and middleware
      // (auth, CSRF, tenancy, throttle) have completed.
      if (!routeModelsResolved && hasRouteParams && hasRouteModelBindings()) {
        const bindingEarlyResponse = await ensureRouteModelsBound()
        if (bindingEarlyResponse)
          return bindingEarlyResponse
      }

      // Pre-handler idempotency check when `.middleware('idempotent')` stamped `_idempotencyContext`.
      if (enhancedReq._idempotencyContext) {
        const replayedOrConflict = await checkRouterIdempotencyBeforeHandler(enhancedReq)
        if (replayedOrConflict) {
          return await applyCorsIfConfigured(enhancedReq, replayedOrConflict)
        }
      }

      // Call the actual handler with the enhanced request.
      // `let` (not `const`) because the post-action CORS wrapper below may
      // replace it with a header-mutated copy when the original Response's
      // Headers are immutable.
      // Declared async inline handlers resolve here, so formatting their value
      // in this continuation avoids creating a `.then(formatResult)` promise
      // in `wrappedBase` only to await it immediately.
      const formatsResolvedInlineResult = asynchronousInlineHandler !== undefined && !hasPreparedBaseResult
      const routeTimeoutMs = routeState?.timeoutMs
      let response: Response
      try {
        const invokeBase = () => (hasPreparedBaseResult
          ? preparedBaseResult!
          : asynchronousInlineHandler
            ? asynchronousInlineHandler(enhancedReq)
            : synchronousInlineHandler
              ? invokeInlineHandler(enhancedReq, synchronousInlineHandler, undefined)
              : wrappedBase!(enhancedReq))
        const contextWrappers = enhancedReq._contextWrappers
        const baseResult = contextWrappers && contextWrappers.length > 0
          ? contextWrappers.reduceRight<() => unknown>(
              (nextFn, wrap) => () => wrap(nextFn as () => Promise<Response> | Response),
              invokeBase as () => unknown,
            )()
          : invokeBase()

        let resolvedResult: unknown
        if (baseResult instanceof Response) {
          resolvedResult = baseResult
        }
        else if (routeTimeoutMs !== undefined && routeTimeoutMs > 0) {
          let routeTimer: ReturnType<typeof setTimeout> | undefined
          const TIMEOUT_SENTINEL = Symbol('route.timeout')
          const basePromise = Promise.resolve(baseResult)
          basePromise.catch(() => {})
          try {
            const raced = await Promise.race([
              basePromise,
              new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
                routeTimer = setTimeout(() => resolve(TIMEOUT_SENTINEL), routeTimeoutMs)
                routeTimer.unref?.()
              }),
            ])
            if (raced === TIMEOUT_SENTINEL) {
              const { HttpError } = routerHttpErrorModule ??= await import('@stacksjs/error-handling/http-error')
              throw new HttpError(504, `Route exceeded timeout of ${routeTimeoutMs}ms`)
            }
            resolvedResult = raced
          }
          finally {
            if (routeTimer !== undefined)
              clearTimeout(routeTimer)
          }
        }
        else {
          resolvedResult = await baseResult
        }

        response = formatsResolvedInlineResult
          ? formatResult(resolvedResult, enhancedReq)
          : resolvedResult as Response
      }
      catch (error) {
        await releaseRouterIdempotencyOnError(enhancedReq)
        response = await createHandlerErrorResponse(error, enhancedReq, handlerKey || routeKey, router)
      }

      // CSRF cookie seeding — on safe-method responses (GET/HEAD/OPTIONS),
      // attach a fresh `X-CSRF-Token` cookie when none is present so SPAs
      // and forms have a usable token to echo on the next unsafe request.
      // Without this, the default-on CSRF middleware rejected every
      // browser POST that lacked a Bearer-token bypass — the cookie was
      // read but never written. See stacksjs/stacks#1859 (CSRF
      // seeding INVESTIGATE → confirmed broken-by-default).
      if (response) {
        const sharedPolicy = responseCachePolicyOf(response) ?? routeState?.cache
        if (
          (routeFlags & ROUTE_SEEDS_CSRF) !== 0
          && !(sharedPolicy && loadCacheControlModule().isSharedCachePolicy(sharedPolicy))
          && !csrfHandledByOuter
          && (enhancedReq as unknown as Record<symbol, unknown>)[CSRF_SEEDED_BY_HANDLE_REQUEST] !== true
        ) {
          try {
            const mod = loadCsrfModule()
            const csrf = mod instanceof Promise ? await mod : mod
            if (csrf) {
              response = csrf.seedCsrfCookieIfMissing(
                enhancedReq as unknown as Request,
                response,
                // The value the render already embedded, when there was one.
                (enhancedReq as unknown as { _csrfToken?: string })._csrfToken,
                typeof (response as unknown as Record<symbol, unknown>)[FRAMEWORK_RESPONSE_BODY_SIZE_UPPER_BOUND] === 'number',
              )
            }
          }
          catch (err) {
            log.warn('[router] CSRF cookie seeding failed', { error: err })
          }
        }
      }

      // CORS — applied BEFORE the request_id/Server-Timing rebuild path
      // so a JSON-error rewrite carries the freshly-set CORS headers
      // forward, and BEFORE compression so the resulting `Vary` value
      // can include both `Origin` and `Accept-Encoding`. The `_corsConfig`
      // marker is set by the `cors` middleware's `handle()`. Uses the
      // same `applyCorsIfConfigured` helper as the error paths above
      // so policy enforcement is consistent across all responses
      // (stacksjs/stacks#1859 H-3).
      if (response && hasRotatedRememberCookie(enhancedReq)) {
        response = loadResponseCookiesModule().applyRotatedRememberCookie(enhancedReq, response)
      }

      if (response && enhancedReq._corsConfig) {
        const corsResponse = applyCorsIfConfigured(enhancedReq, response)
        response = corsResponse instanceof Response ? corsResponse : await corsResponse
      }

      // Echo X-Request-ID + Server-Timing on every response, AND stitch
      // the request_id into JSON error bodies so SPA error toasts can show
      // it (and bug reports can include it). For 4xx/5xx JSON responses
      // we rebuild the body once with `request_id` added; for 2xx/3xx we
      // only touch headers.
      const reqId = enhancedReq._requestId as string | undefined
      const startNs = enhancedReq._startNs as bigint | undefined
      const durMs = startNs != null ? Number(process.hrtime.bigint() - startNs) / 1_000_000 : null
      const after = enhancedReq._afterResponse
      const requested = enhancedReq._responseHeaders
      const frameworkMetadataApplied = response
        && typeof (response as unknown as Record<symbol, unknown>)[FRAMEWORK_RESPONSE_BODY_SIZE_UPPER_BOUND] === 'number'
      // Framework JSON responses already carry their request id and security
      // defaults from `formatJsonResult`. When no middleware requested later
      // work, leave the native Headers object untouched and avoid allocating
      // the post-processing closure on the dominant success path.
      const needsResponseMetadata = response && (
        response.status >= 400
        || Array.isArray(after)
        || (requested && typeof requested === 'object')
        || durMs != null
        || !frameworkMetadataApplied
      )

      if (needsResponseMetadata && typeof response.headers?.set === 'function') {
        // Execute `_afterResponse` callbacks exactly once per response, outside `setHeaders`
        // so an immutable-headers clone retry never fires them twice.
        runAfterResponse(enhancedReq, response.status, durMs ?? 0)

        const setHeaders = (h: Headers) => {
          applyRequestedResponseHeaders(enhancedReq, h)

          if (reqId && !frameworkMetadataApplied) h.set('X-Request-ID', reqId)
          if (durMs != null) {
            let timing = `total;dur=${durMs.toFixed(1)}`
            // Append per-middleware timing entries. Chrome's network
            // panel shows these as a stacked timeline under the response.
            for (const t of middlewareTimings) {
              timing += `, mw_${t.name};dur=${t.ms.toFixed(1)}`
            }
            mergeServerTiming(h, timing)
          }
          if (!frameworkMetadataApplied)
            applySecurityHeaders(h)
        }

        const errorMediaType = response.status >= 400
          ? response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
          : undefined

        let headersApplied = false

        // Inject request_id into JSON error bodies for SPA-side correlation.
        // Always overwrite — if upstream code (or a wrapped service) added
        // its own request_id field, the inner-most router is the
        // authoritative source for THIS request's id, so a stale upstream
        // value would just confuse correlation in logs.
        // SCIM clients validate the error envelope; use the header for correlation.
        if (reqId && errorMediaType?.includes('json') && errorMediaType !== 'application/scim+json') {
          try {
            const text = await response.clone().text()
            const parsed = JSON.parse(text)
            // JSON-RPC has its own wire envelope; correlation belongs in headers.
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.jsonrpc !== '2.0') {
              const newHeaders = new Headers(response.headers)
              newHeaders.delete('content-length')
              setHeaders(newHeaders)
              response = new Response(JSON.stringify({ ...parsed, request_id: reqId }), {
                status: response.status,
                statusText: response.statusText,
                headers: newHeaders,
              })
              headersApplied = true
            }
          }
          catch { /* malformed JSON — fall through to header-only rewrite */ }
        }

        if (!headersApplied) {
          try {
            setHeaders(response.headers)
          }
          catch {
            try {
              const cloned = response.clone()
              const newHeaders = new Headers(response.headers)
              setHeaders(newHeaders)
              response = new Response(cloned.body, {
                status: response.status,
                statusText: response.statusText,
                headers: newHeaders,
              })
            }
            catch { /* if cloning also fails, keep the original response */ }
          }
        }
      }

      // Cache headers (stacksjs/stacks#3566): the route's `.cache()` policy,
      // or one an action attached to its response. Before compression, so the
      // ETag describes the body itself and a 304 skips compressing anything.
      const cachePolicy = responseCachePolicyOf(response) ?? routeState?.cache
      if (cachePolicy && response)
        response = await loadCacheControlModule().applyCachePolicy(enhancedReq as unknown as Request, response, cachePolicy)

      // Post-response hook for `.middleware('cache.headers:...')`
      if (response && enhancedReq._cacheHeadersOptions)
        response = await applySetCacheHeadersIfConfigured(enhancedReq, response)

      // RFC 9745 / RFC 8594 deprecation headers for `.deprecate()` routes/groups
      if (response && routeState?.deprecation)
        response = loadVersioningModule().withDeprecationHeaders(response, routeState.deprecation)

      if (response && enhancedReq._pendingFlashInput) {
        response = applyPendingFlashInputCookie(enhancedReq, response)
      }

      // Post-response hook for `.middleware('encrypt.cookies')`
      if (response && enhancedReq._encryptCookiesOptions)
        response = await loadResponseCookiesModule().applyEncryptCookiesIfConfigured(enhancedReq, response)

      // Post-response hook for `.middleware('idempotent')` (strips Set-Cookie from cached entry)
      if (response && enhancedReq._idempotencyContext)
        response = await storeRouterIdempotencyResponse(enhancedReq, response)

      // Compression — runs as a post-action wrapper because the middleware
      // pipeline is pre-action only. The marker stamp (`_compress`) is
      // set by the `compress` middleware's `handle()` when it's in this
      // route's chain. We import lazily so routes that don't use
      // compression don't pay the load cost.
      if (enhancedReq._compress === true && response) {
        try {
          const cache = compressionApplierCache
          const applyCompression = cache.apply ??= (await import(resolveDefaultsPath('app/Middleware/Compress.ts'))).applyCompression
          const bodySizeUpperBound = (response as unknown as Record<symbol, unknown>)[FRAMEWORK_RESPONSE_BODY_SIZE_UPPER_BOUND]
          return await applyCompression(enhancedReq as unknown as Request, response, typeof bodySizeUpperBound === 'number' ? bodySizeUpperBound : undefined)
        }
        catch (err) {
          // Compression failure must NEVER drop the response — log and
          // ship the uncompressed body. A broken compress step taking
          // down the request would be far worse than a missed gzip.
          log.warn(`[router] Compression failed; sending uncompressed response: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      return response
  }

  if (!synchronousInlineHandler || (routeFlags & ROUTE_MAY_HAVE_BODY) !== 0) {
    if ((synchronousInlineHandler || wrappedBase) && (routeFlags & ROUTE_MAY_HAVE_BODY) !== 0) {
      const handleCleanBodyRoute = (req: EnhancedRequest): Response | Promise<Response> => {
        if (routeState) {
          if (routeState.name)
            req._routeName = routeState.name
          if (
            routeState.middleware?.length
            || routeState.rateLimit
            || routeState.cache
            || routeState.deprecation
            || routeState.version
            || routeState.timeoutMs
            || routeState.domainRegex
            || routeState.paramConstraints
            || routeState.parseBody === false
            || ((routeState.paramOrder?.length ?? 0) > 0 && hasRouteModelBindings())
          ) {
            return handleAsyncInContext(req)
          }
        }
        if (
          (globalParamPatterns && globalParamPatterns.size > 0)
          || (routeHasPathParams && hasRouteModelBindings())
          || routeMatchedChannel.hasSubscribers
        ) {
          return handleAsyncInContext(req)
        }

        let needsCsrf = false
        if ((routeFlags & ROUTE_ACCEPTS_CSRF) !== 0) {
          const routeCsrfMode = routeState?.csrfMode ?? CSRF_DEFAULT
          if (routeCsrfMode !== CSRF_SKIPPED) {
            if (handlerKey && actionSkipsCsrfCache.get(handlerKey) === undefined)
              return handleAsyncInContext(req)
            const actionSkipped = (routeFlags & ROUTE_ACTION_SKIPS_CSRF) !== 0
              || (handlerKey ? actionSkipsCsrfCache.get(handlerKey) === true : false)
            needsCsrf = routeCsrfMode === CSRF_REQUIRED || !actionSkipped
          }
          if (needsCsrf && !isBuiltinCsrfOnlyResolved())
            return handleAsyncInContext(req)
        }

        if (req._bodyParsed)
          return handleAsyncInContext(req)

        const contentType = req.headers.get('content-type') || ''
        if (contentType !== 'application/json')
          return handleAsyncInContext(req)

        const declaredLength = req.headers.get('content-length')
        if (declaredLength === null)
          return handleAsyncInContext(req)

        const parsedLength = Number(declaredLength)
        const maxBytes = resolveMaxRequestBodyBytesSync(routeState?.maxBodySize, false)
        if (!Number.isSafeInteger(parsedLength) || parsedLength < 0 || parsedLength > maxBytes)
          return handleAsyncInContext(req)

        const runAfterJsonBody = (raw: string): Response | Promise<Response> => {
          if (raw.length > maxBytes || (raw.length * 3 > maxBytes && Buffer.byteLength(raw) > maxBytes)) {
            return import('@stacksjs/error-handling/http-error').then(({ HttpError }) =>
              createMiddlewareErrorResponse(new HttpError(413, 'Payload Too Large') as Error & { statusCode?: number, status?: number }, req),
            )
          }
          req._bodyParsed = true
          req._rawBody = raw
          req._rawBodyContentType = contentType
          if (raw.length === 0) {
            req.jsonBody = {}
          }
          else {
            try {
              const body = JSON.parse(raw)
              req.jsonBody = body && typeof body === 'object' ? body : {}
            }
            catch (parseErr) {
              const message = parseErr instanceof Error ? parseErr.message : 'Invalid JSON'
              return import('@stacksjs/error-handling/http-error').then(({ HttpError }) =>
                createMiddlewareErrorResponse(new HttpError(400, `Invalid JSON body: ${message}`) as Error & { statusCode?: number, status?: number }, req),
              )
            }
          }

          if (needsCsrf && !isValidCsrfRequest(req as unknown as Request & { _skipCsrf?: boolean, jsonBody?: unknown, formBody?: unknown }))
            return handleAsyncInContext(req)

          if ((routeFlags & ROUTE_FORCES_JSON) !== 0)
            req._forceJson = true
          if (groupValidationResponse)
            req._validationResponse = groupValidationResponse

          let preparedBaseResult: Response | Promise<Response>
          try {
            preparedBaseResult = synchronousInlineHandler
              ? invokeInlineHandler(req, synchronousInlineHandler, undefined)
              : wrappedBase!(req)
          }
          catch (error) {
            preparedBaseResult = createHandlerErrorResponse(error, req, routeKey, router)
          }

          if (preparedBaseResult instanceof Response) {
            if (req._pendingFlashInput)
              preparedBaseResult = applyPendingFlashInputCookie(req, preparedBaseResult)
            if (hasRotatedRememberCookie(req))
              preparedBaseResult = loadResponseCookiesModule().applyRotatedRememberCookie(req, preparedBaseResult)
            const finished = finishSynchronousResult(req, preparedBaseResult, true, false)
            if (finished)
              return finished
          }

          return handleAsyncInContext(req, preparedBaseResult, true)
        }

        return (req as unknown as Request).text().then(runAfterJsonBody, (err) => {
          const error = err instanceof Error ? err : new Error(String(err))
          return createMiddlewareErrorResponse(
            error as Error & { statusCode?: number, status?: number },
            req,
          )
        })
      }

      return rememberStacksRouteHandler((req: EnhancedRequest) => runWithRequestArgument(req, handleCleanBodyRoute, req))
    }

    return rememberStacksRouteHandler(bindAsyncRouteHandler(handleAsyncInContext))
  }

  const handleSynchronous = (req: EnhancedRequest): Response | Promise<Response> => {
    if (routeState) {
      if (routeState.name)
        req._routeName = routeState.name
      if (routeState.version) {
        req.apiVersion = routeState.version
        const ctxStore = getSharedContextStorage().getStore()
        if (ctxStore?.data)
          ctxStore.data.apiVersion = routeState.version
      }
      if (
        routeState.middleware?.length
        || routeState.rateLimit
        || routeState.cache
        || routeState.deprecation
        || routeState.version
        || routeState.domainRegex
        || routeState.paramConstraints
        || routeState.timeoutMs
        || ((routeState.paramOrder?.length ?? 0) > 0 && hasRouteModelBindings())
      ) {
        return runWithRequestArgument(req, handleAsyncInContext, req)
      }
    }
    if (
      (globalParamPatterns && globalParamPatterns.size > 0)
      || (routeHasPathParams && hasRouteModelBindings() && req.params !== undefined && Object.keys(req.params).length > 0)
    ) {
      return runWithRequestArgument(req, handleAsyncInContext, req)
    }

    // Routes that reach the asynchronous handler publish there.
    if (routeMatchedChannel.hasSubscribers)
      publishRouteMatch(req, routeKey, handler)

    const csrfHandledByOuter = (req as unknown as Record<symbol, unknown>)[CSRF_SEEDED_BY_HANDLE_REQUEST] === true
    if ((routeFlags & ROUTE_RENDERS_CSRF) !== 0 && !csrfHandledByOuter && requestMayRenderHtml(req)) {
      const renderTokenSeeding = seedCsrfTokenForRender(req as unknown as Request & { _csrfToken?: string })
      if (renderTokenSeeding)
        return renderTokenSeeding.then(() => runWithRequestArgument(req, handleAsyncInContext, req))
    }

    if ((routeFlags & ROUTE_FORCES_JSON) !== 0)
      req._forceJson = true

    let preparedBaseResult: Response | Promise<Response>
    try {
      preparedBaseResult = runWithRequestArguments(
        req,
        invokeInlineHandler,
        req,
        synchronousInlineHandler,
        undefined,
      )
    }
    catch (error) {
      // Recover into the common finalizer without invoking the handler again.
      preparedBaseResult = createHandlerErrorResponse(error, req, routeKey, router)
    }

    if (preparedBaseResult instanceof Response) {
      if (req._pendingFlashInput)
        preparedBaseResult = applyPendingFlashInputCookie(req, preparedBaseResult)
      if (hasRotatedRememberCookie(req))
        preparedBaseResult = loadResponseCookiesModule().applyRotatedRememberCookie(req, preparedBaseResult)
      const finished = finishSynchronousResult(req, preparedBaseResult, csrfHandledByOuter, (routeFlags & ROUTE_SEEDS_CSRF) !== 0)
      if (finished)
        return finished
    }

    return runWithRequestArguments(req, handleAsyncInContext, req, preparedBaseResult, true)
  }

  return rememberStacksRouteHandler(handleSynchronous)
}

/**
 * Create a chainable route object (for .middleware() support)
 */
/**
 * A chain for a registration that will never serve.
 *
 * Returned instead of the real chain when a duplicate `METHOD:/path` is
 * registered (stacksjs/stacks#2332). Every method is a no-op, so
 * `.middleware('auth')` or `.skipCsrf()` written against a dead duplicate
 * cannot reach the live route's registries. Chainable, so calling code is
 * unchanged.
 */
function createInertRoute(): ChainableRoute {
  // Not cast: the annotation makes TypeScript fail here if `ChainableRoute`
  // grows a member, rather than letting a new one silently reach the live
  // route from a dead duplicate.
  const inert: ChainableRoute = {
    parseBody: () => inert,
    middleware: () => inert,
    name: () => inert,
    skipCsrf: () => inert,
    requireCsrf: () => inert,
    rateLimit: () => inert,
    cache: () => inert,
    monitor: () => inert,
    scopeBindings: () => inert,
    withoutScopedBindings: () => inert,
    withTrashed: () => inert,
    where: () => inert,
    whereNumber: () => inert,
    whereAlpha: () => inert,
    whereAlphaNumeric: () => inert,
    whereUuid: () => inert,
    whereUlid: () => inert,
    whereIn: () => inert,
    maxBodySize: () => inert,
    timeout: () => inert,
    deprecate: () => inert,
  }

  return inert
}

const PARAM_NUMBER_RE = /^\d+$/
const PARAM_ALPHA_RE = /^[A-Za-z]+$/
const PARAM_ALPHANUMERIC_RE = /^[A-Za-z0-9]+$/
const PARAM_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PARAM_ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i

function createChainableRoute(
  routeStates: Map<string, RouteRuntimeState>,
  routeKey: string,
  shadowed = false,
  siblingRouteKeys: string[] = [],
  instanceNamedRoutes?: Map<string, string>,
  namePrefix = '',
): ChainableRoute {
  if (shadowed)
    return createInertRoute()

  // Extract the path from routeKey (format: "METHOD:/path")
  const routePath = routeKey.includes(':') ? routeKey.substring(routeKey.indexOf(':') + 1) : routeKey
  const states = [routeKey, ...siblingRouteKeys].flatMap((key) => {
    const state = routeStates.get(key)
    return state ? [state] : []
  })

  const chain: ChainableRoute = {
    parseBody(enabled: boolean) {
      if (typeof enabled !== 'boolean') throw new TypeError('parseBody() requires a boolean')
      for (const state of states) state.parseBody = enabled
      return chain
    },
    /**
     * Attach one middleware alias, or several.
     *
     * The array form is accepted because it is the obvious way to write a
     * route with two guards, and it used to be a trap: the array was pushed
     * whole, the reference parser found no colon in it, and the failure
     * surfaced at boot as `input.split is not a function` from inside a case
     * converter — an error that names nothing about routes or middleware and
     * sends the reader into the router's internals.
     *
     * A non-string entry throws by name for the same reason. This runs at
     * registration, before anything is served, so a loud throw here is the
     * cheapest possible place to learn about it.
     */
    middleware(name: MiddlewareReference | readonly MiddlewareReference[]) {
      for (const entry of Array.isArray(name) ? name : [name]) {
        if (typeof entry !== 'string') {
          throw new TypeError(
            `[Router] middleware() on ${routeKey} was given a ${typeof entry}; it takes an alias or an array of aliases`,
          )
        }
        for (const state of states)
          (state.middleware ??= []).push(entry)
      }

      return chain
    },

    name(routeName: string) {
      // Pre-compile the placeholder regex once at registration time;
      // every later `url()` call reads from this cached shape.
      const fullRouteName = namePrefix ? `${namePrefix}${routeName}` : routeName
      const registry = namedRouteRegistry ??= new Map()
      registry.set(fullRouteName, compileNamedRoute(routePath))
      instanceNamedRoutes?.set(fullRouteName, routePath)
      for (const state of states)
        state.name = fullRouteName
      return chain
    },

    skipCsrf() {
      // Last call wins, so skip and require remain mutually exclusive.
      for (const state of states)
        state.csrfMode = CSRF_SKIPPED
      return chain
    },

    requireCsrf() {
      // Forced-on mode overrides the action-level skip cache.
      for (const state of states)
        state.csrfMode = CSRF_REQUIRED
      return chain
    },

    cache(policy) {
      loadCacheControlModule().validateCachePolicy(policy)
      for (const state of states)
        state.cache = policy
      return chain
    },

    rateLimit(max, window) {
      // Resolve at registration time so a typo (e.g. .rateLimit(5, 'minutes'))
      // throws on boot, not on the first 429. The check is read once per
      // request in createMiddlewareHandler. The handler retains this state so
      // routes that did not opt in avoid a registry lookup.
      if (!Number.isFinite(max) || max <= 0) {
        throw new Error(`[Router] .rateLimit(): max must be a positive number, got ${String(max)}`)
      }
      const windowSeconds = rateLimitWindowToSeconds(window)
      for (const state of states)
        state.rateLimit = { max: Math.floor(max), windowSeconds }
      return chain
    },

    monitor(option) {
      // Checked at registration, like the options above: a typo should fail
      // the boot, not be found by a monitor that silently checks the default.
      if (option !== false && (typeof option !== 'object' || option === null))
        throw new TypeError(`[Router] .monitor() on ${routeKey} takes false or an object with expect and path`)
      if (option !== false && option.path !== undefined && (typeof option.path !== 'string' || !option.path.startsWith('/')))
        throw new TypeError(`[Router] .monitor() on ${routeKey}: path must start with a slash`)
      for (const state of states)
        state.monitor = option
      return chain
    },

    scopeBindings() {
      for (const state of states)
        state.scopedBindings = true
      return chain
    },

    withoutScopedBindings() {
      for (const state of states)
        state.scopedBindings = false
      return chain
    },

    withTrashed(enabled = true) {
      for (const state of states)
        state.withTrashed = enabled
      return chain
    },

    where(param: string | Record<string, string | RegExp>, regex?: string | RegExp) {
      if (typeof param === 'string') {
        if (regex === undefined)
          throw new TypeError(`[Router] .where('${param}'): regex pattern is required`)
        const compiled = compileParamConstraint(regex)
        for (const state of states) {
          state.paramConstraints ??= {}
          state.paramConstraints[param] = compiled
        }
      }
      else {
        for (const [k, pattern] of Object.entries(param)) {
          const compiled = compileParamConstraint(pattern)
          for (const state of states) {
            state.paramConstraints ??= {}
            state.paramConstraints[k] = compiled
          }
        }
      }
      return chain
    },

    whereNumber(param: string | string[]) {
      for (const name of Array.isArray(param) ? param : [param]) {
        for (const state of states) {
          state.paramConstraints ??= {}
          state.paramConstraints[name] = PARAM_NUMBER_RE
        }
      }
      return chain
    },

    whereAlpha(param: string | string[]) {
      for (const name of Array.isArray(param) ? param : [param]) {
        for (const state of states) {
          state.paramConstraints ??= {}
          state.paramConstraints[name] = PARAM_ALPHA_RE
        }
      }
      return chain
    },

    whereAlphaNumeric(param: string | string[]) {
      for (const name of Array.isArray(param) ? param : [param]) {
        for (const state of states) {
          state.paramConstraints ??= {}
          state.paramConstraints[name] = PARAM_ALPHANUMERIC_RE
        }
      }
      return chain
    },

    whereUuid(param: string | string[]) {
      for (const name of Array.isArray(param) ? param : [param]) {
        for (const state of states) {
          state.paramConstraints ??= {}
          state.paramConstraints[name] = PARAM_UUID_RE
        }
      }
      return chain
    },

    whereUlid(param: string | string[]) {
      for (const name of Array.isArray(param) ? param : [param]) {
        for (const state of states) {
          state.paramConstraints ??= {}
          state.paramConstraints[name] = PARAM_ULID_RE
        }
      }
      return chain
    },

    whereIn(param: string, values: readonly (string | number)[]) {
      const escaped = values.map(v => String(v).replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      const re = escaped.length > 0 ? new RegExp(`^(?:${escaped.join('|')})$`) : /^(?!)$/
      for (const state of states) {
        state.paramConstraints ??= {}
        state.paramConstraints[param] = re
      }
      return chain
    },

    maxBodySize(bytes: number) {
      if (!Number.isSafeInteger(bytes) || bytes < 1)
        throw new RangeError(`[Router] .maxBodySize(): expected a positive integer byte count, got ${String(bytes)}`)
      for (const state of states)
        state.maxBodySize = bytes
      return chain
    },

    timeout(ms: number) {
      if (!Number.isFinite(ms) || ms <= 0)
        throw new RangeError(`[Router] .timeout(): expected a positive finite millisecond duration, got ${String(ms)}`)
      for (const state of states)
        state.timeoutMs = ms
      return chain
    },

    deprecate(options?: RouteDeprecationOptions | true) {
      const normalized = loadVersioningModule().normalizeDeprecation(options)
      for (const state of states)
        state.deprecation = normalized
      return chain
    },
  }
  return chain
}

/**
 * Check if a file exists
 */
async function fileExists(path: string): Promise<boolean> {
  try {
    const file = Bun.file(path)
    return await file.exists()
  }
  catch {
    return false
  }
}

/**
 * Reject handler paths that try to escape their expected root via
 * `..`/absolute paths/null bytes. Route definitions are author-trusted
 * today, but treating them as untrusted at the resolver boundary
 * costs nothing and prevents a future "let users register routes"
 * feature from turning into a path-traversal vector.
 */
function assertSafeHandlerPath(handlerPath: string): void {
  if (typeof handlerPath !== 'string' || handlerPath.length === 0) {
    throw new Error(`[Router] Refusing to resolve handler '${String(handlerPath)}': empty or non-string`)
  }
  if (handlerPath.includes('\0')) {
    throw new Error(`[Router] Refusing to resolve handler with null byte`)
  }
  if (handlerPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(handlerPath)) {
    throw new Error(`[Router] Refusing to resolve absolute handler path '${handlerPath}'`)
  }
  // Disallow `../` segments. We do allow `./` because route definitions
  // sometimes use `./Actions/Foo` style, but climbing out of `app/` is
  // never legitimate.
  const segments = handlerPath.split(/[/\\]/)
  if (segments.some(s => s === '..')) {
    throw new Error(`[Router] Refusing to resolve handler path '${handlerPath}' (contains '..' segment)`)
  }
}

// Cache `import(fullPath)` promises so two routes that point at the
// same action file share one in-flight import. Without this, registering
// the same handler in two route groups (e.g. PostIndexAction under both
// /cms and /blog) causes two parallel imports of the same module — and
// the second one races against the first's mid-evaluation state, which
// Bun surfaces as `Cannot access 'default' before initialization`.
let _moduleImportCache: Map<string, Promise<any>> | undefined
function cachedImport(fullPath: string): Promise<any> {
  const cache = _moduleImportCache ??= new Map()
  let p = cache.get(fullPath)
  if (!p) {
    p = import(fullPath)
    cache.set(fullPath, p)
  }
  return p
}

// Resolved-handler cache. A string handler resolves to an immutable
// RouteHandlerFn (module is import-cached, the action wrapper is rebuilt the
// same way every time), so resolving it once per route and reusing the result
// removes a per-request `fileExists` stat + closure allocation from the single
// hottest path. Shares a promise while loading, then stores the function so
// warm requests need no resolution await. Evicts on rejection for retries.
// Same lifetime as `cachedImport` — a dev hot-reload restarts the process and
// clears both, so this never serves a stale handler.
let _resolvedHandlerCache: Map<string, RouteHandlerFn | Promise<RouteHandlerFn>> | undefined
function resolveStringHandler(handlerPath: string): RouteHandlerFn | Promise<RouteHandlerFn> {
  const cache = _resolvedHandlerCache ??= new Map()
  let resolved = cache.get(handlerPath)
  if (!resolved) {
    resolved = resolveStringHandlerUncached(handlerPath).then((handler) => {
      cache.set(handlerPath, handler)
      return handler
    }, (error) => {
      cache.delete(handlerPath)
      throw error
    })
    cache.set(handlerPath, resolved)
  }
  return resolved
}

/**
 * Resolve a string handler to an actual handler function
 * Supports user overrides: checks user's app/ first, then falls back to defaults
 */
/**
 * The one 422 body a failed `validations:` block produces.
 *
 * This path used to hand-build `{ error: 'Validation failed', errors }`, which
 * made it the only error response in the framework without a `message`. Every
 * other one — `response.error()`, `unauthorized()`, `forbidden()`,
 * `notFound()`, and `validationError()` itself — goes through bun-router's
 * `response.error`, which emits `{ success: false, message, errors }`. So a
 * client correctly reading `data.message` got `undefined` for the one response
 * type forms hit most, and showed its own fallback string instead: a 5-character
 * password on `/login` reported "Invalid email or password" for a 422
 * (stacksjs/stacks#2227).
 *
 * Delegating rather than hand-building is the point: the envelope is defined in
 * exactly one place, so this path cannot drift from it again. A named helper
 * rather than an inline call so `createValidationErrorResponse` in
 * `error-handler.ts` — a third shape, nesting `errors` under `details` — has an
 * obvious thing to be reconciled with.
 */
function validationFailureResponse(errors: Record<string, string[]>): Response {
  return response.validationError(errors) as Response
}

/**
 * The page a form was posted from, as a path this application may send the
 * browser back to, or null when the request does not say or the form was not
 * on a page of this application's own.
 *
 * Only ever the path and query of the `Referer`, so the browser resolves it
 * against the address it posted to: behind the dev proxy and behind a load
 * balancer the router's own idea of its host is the upstream's.
 *
 * And only for a form on this origin. A form on another site that posts here
 * must not be able to choose a page of this one for a visitor to land on,
 * with its own values filled in. The browser says where a form was with
 * `Sec-Fetch-Site`, which no page can set and no proxy changes; a browser
 * too old to send it is held to its `Origin` and to the host the request was
 * made for. A page on a sibling subdomain is not sent back either: the
 * cookie that carries the messages would not reach it. Nor is a page whose
 * path begins with two slashes: as a `Location` that is another host.
 */
function formPage(req: Request): string | null {
  const referer = req.headers.get('referer')
  if (!referer)
    return null
  let page: URL
  try {
    page = new URL(referer)
  }
  catch {
    return null
  }

  const site = req.headers.get('sec-fetch-site')
  if (site) {
    if (site !== 'same-origin')
      return null
  }
  else {
    let host = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() || req.headers.get('host')
    if (!host) {
      try {
        host = new URL(req.url).host
      }
      catch {
        return null
      }
    }
    if (host !== page.host)
      return null
    const origin = req.headers.get('origin')
    if (origin && origin !== page.origin)
      return null
  }
  const target = `${page.pathname}${page.search}`
  if (!isLocalPagePath(target))
    return null
  return target
}

/**
 * Whether this request is a form a browser posted as a page, so whatever
 * comes back is what the person sees.
 *
 * Not a GET, which a browser makes for a page and not for a form. Not a
 * caller that asked for data (`isApiRequest`: a JSON body, `fetch()`'s
 * `Accept: *\/*`, a client that sends no `Accept`). Not an action or route
 * group that answers JSON whoever asks (`apiResponse: true`). And, when the
 * browser says what it is fetching, a document or a frame: a script that
 * fetches with `Accept: text/html` is still a script, and is answered as one.
 */
function isPageFormPost(req: EnhancedRequest): boolean {
  // The Fetch standard upper-cases GET and HEAD however they were written.
  const method = req.method
  if (method === 'GET' || method === 'HEAD' || req._forceJson === true || req._rawBodyContentType === 'application/json')
    return false
  if (isApiRequest(req as unknown as Request))
    return false
  const destination = req.headers.get('sec-fetch-dest')
  return !destination || destination === 'document' || destination === 'iframe' || destination === 'frame'
}

/**
 * Whether `path` is a page of this application a browser may be sent to: one
 * leading `/`, and nothing a browser reads as another host (`//evil`, `/\evil`,
 * a leading space or control character it strips first).
 */
function isLocalPagePath(path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\'))
    return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F\s\\]/.test(path.slice(0, 2)))
    return false
  try {
    return new URL(path, 'http://stacks.invalid').host === 'stacks.invalid'
  }
  catch {
    return false
  }
}

/** Whether the request came over https, directly or through a proxy that says so. */
function requestIsSecure(req: EnhancedRequest): boolean {
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  return forwardedProto === 'https' || req.url.startsWith('https:')
}

/**
 * Send the browser back to `page` with what it should be told, or null when
 * there is no application key to sign it with.
 */
function backToPage(req: EnhancedRequest, page: string, told: { errors?: Record<string, string[]>, old?: Record<string, string | string[]>, notice?: string, formError?: string }): Response | null {
  const flash = requireFormFlash()
  const mark = page.indexOf('?')
  const sealed = flash.sealFormFlash({
    path: mark === -1 ? page : page.slice(0, mark),
    errors: told.errors ?? {},
    old: told.old ?? {},
    notice: told.notice,
    formError: told.formError,
    expires: Date.now() + flash.FORM_FLASH_SECONDS * 1000,
  }, (flash.config as { app?: { key?: string } }).app?.key)
  if (!sealed)
    return null
  return new Response(null, {
    status: 303,
    headers: { 'location': page, 'set-cookie': flash.formFlashCookie(sealed, requestIsSecure(req)), 'cache-control': 'no-store' },
  })
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** A refusal as a page, for a browser with no page to be sent back to. */
function refusedFormDocument(errors: Record<string, string[]>, status = 422): Response {
  const messages = Object.values(errors).flat().map(message => `<li>${escapeHtml(message)}</li>`).join('')
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>This form could not be submitted</title></head><body style="margin:0;font-family:system-ui,sans-serif;background:#fafafa;color:#171717"><main style="max-width:32rem;margin:15vh auto;padding:0 1.5rem"><h1 style="font-size:1.25rem;margin:0 0 .75rem">This form could not be submitted</h1><ul style="margin:0 0 1rem;padding-left:1.25rem;line-height:1.6">${messages}</ul><p style="margin:0;color:#525252">Go back to the form, correct it and send it again.</p></main></body></html>`
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}

/**
 * Answer a request that failed validation (stacksjs/stacks#3309).
 *
 * A caller that asked for data gets the 422 body, as it always has. A browser
 * that posted a form gets its page back: it is sent to the page the form was
 * on, and the messages and what it posted go with it in a cookie that page
 * reads once (`requestContext.errors()`, `.old()`). The 422 body in a browser
 * tab was a page of JSON with the back button as the only way out, and
 * because `validations` run before `handle()`, no action could do anything
 * about it.
 *
 * Which caller this is follows what it asked for (`isApiRequest`), never the
 * endpoint: the same action answers a `fetch()` and a form.
 */
function validationRefusal(req: EnhancedRequest, errors: Record<string, string[]>, responder?: ValidationResponder): Response {
  if (!isPageFormPost(req)) {
    const render = responder ?? req._validationResponse ?? appValidationResponder
    return render ? render(errors, req as unknown as Request) : validationFailureResponse(errors)
  }

  const page = formPage(req as unknown as Request)
  if (!page)
    return refusedFormDocument(errors)

  // No application key, so nothing to sign the cookie with, and an unsigned
  // one is not read. The page saying what was wrong beats a silent redirect.
  return backToPage(req, page, { errors, old: postedInput(req) }) ?? refusedFormDocument(errors)
}

/** What a refused form posted, less what must not travel, or nothing when it cannot be read back. */
function postedInput(req: EnhancedRequest): Record<string, string | string[]> {
  try {
    return requireFormFlash().flashableInput(getAllInputFor(req))
  }
  catch {
    // What was posted could not be read back. The message still goes.
    return {}
  }
}

/**
 * A refusal an action made itself, with `refuse()` (stacksjs/stacks#3311),
 * answered to a browser form: back to its page with the message, by field
 * when it names one and for the whole form when it does not, and with what
 * was posted. The status the action chose is kept for the page drawn when
 * there is nowhere to go back to.
 */
function refusedByAction(req: EnhancedRequest, refusal: FormRefusal): Response {
  const errors = { [refusal.field ?? '']: [refusal.message] }
  const page = formPage(req as unknown as Request)
  if (!page)
    return refusedFormDocument(errors, refusal.status)
  const told = refusal.field
    ? { errors: { [refusal.field]: [refusal.message] } }
    : { formError: refusal.message }
  return backToPage(req, page, { ...told, old: postedInput(req) }) ?? refusedFormDocument(errors, refusal.status)
}

/**
 * What `authorize` or `before` answered, for the request that asked. They
 * stop the action with a `Response` of their own, which is sent as it is,
 * unless it is a `refuse()` and a browser form asked.
 */
function hookAnswer(answer: Response, req: EnhancedRequest): Response {
  const refusal = formRefusalOf(answer)
  return refusal && isPageFormPost(req) ? refusedByAction(req, refusal) : answer
}

/**
 * Whether an action answered with data rather than with something it built
 * for the person to see.
 *
 * Data is a value the router serializes (an object, a list, a string, nothing
 * at all) or a `Response` the action made of JSON. A page it rendered, a
 * redirect, an error, a download and a stream are its own answer: that is
 * how an action that issues a secret shown once (a new API token) answers
 * with a page carrying it, and keeps it out of a redirect.
 */
function answeredWithData(result: unknown): boolean {
  if (!(result instanceof Response))
    return !(result instanceof ReadableStream)
  if (result.status < 200 || result.status > 299 || result.headers.has('content-disposition'))
    return false
  return result.status === 204 || JSON_CONTENT_TYPE.test(result.headers.get('content-type') ?? '')
}

/** A notice as a page, for a browser with no page to be sent back to. */
function noticeDocument(notice: string): Response {
  const text = escapeHtml(notice)
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${text}</title></head><body style="margin:0;font-family:system-ui,sans-serif;background:#fafafa;color:#171717"><main style="max-width:32rem;margin:15vh auto;padding:0 1.5rem"><p role="status" style="font-size:1.25rem;margin:0">${text}</p></main></body></html>`
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}

/**
 * Answer a request an action carried out (stacksjs/stacks#3312).
 *
 * The counterpart of {@link validationRefusal}. A browser form the action
 * answered with data is sent back to the page it was on, with the action's
 * `notice` for that page to show (`requestContext.notice()`). The data itself
 * was a page of JSON with the back button as the only way out, and it said
 * nothing a person could read: "revoked" and "broken" looked the same. Every
 * other caller gets the answer it always got.
 *
 * The words are the action's. With none the browser is still sent back, and
 * the page says nothing: a form that only reads has nothing to announce.
 */
function actionAnswer(result: unknown, req: EnhancedRequest, action: RouterAction): Response {
  if (!isPageFormPost(req))
    return formatResult(result, req)
  const refusal = formRefusalOf(result)
  if (refusal)
    return refusedByAction(req, refusal)
  if (!answeredWithData(result))
    return formatResult(result, req)

  const declared = typeof action.notice === 'function' ? action.notice(result, req) : action.notice
  const notice = typeof declared === 'string' ? declared.trim() : ''
  // Where the action sends the browser next, else back to the form's page.
  const onward = typeof action.next === 'function' ? action.next(result, req) : action.next
  const page = (typeof onward === 'string' && isLocalPagePath(onward) ? onward : null) ?? formPage(req as unknown as Request)
  if (!page)
    return notice ? noticeDocument(notice) : formatResult(result, req)
  if (!notice)
    return new Response(null, { status: 303, headers: { 'location': page, 'cache-control': 'no-store' } })
  // No application key to sign the notice with: say it here instead.
  return backToPage(req, page, { notice }) ?? noticeDocument(notice)
}

let formFlashModule: typeof import('@stacksjs/config') | undefined
/** `@stacksjs/config`, loaded the first time a form is sent back to its page and not before. */
function requireFormFlash(): typeof import('@stacksjs/config') {
  return formFlashModule ??= require('@stacksjs/config') as typeof import('@stacksjs/config')
}

/**
 * Whether this request is asking "would this be accepted?" rather than
 * "do this" (stacksjs/stacks#2226).
 *
 * An Action's `validations:` block was a server-only artifact: nothing could
 * read it from a template or a client script, so every form in every app
 * retyped the rules in the browser and the two copies drifted. The framework's
 * own defaults demonstrated it — the browser refused a 7-character password
 * that `POST /register` would have accepted.
 *
 * Rather than serialise the rules (a `schema.*` chain is a live object with
 * no faithful JSON projection), the client asks the real endpoint to run the
 * real rules and stops short of the side effect. Same shape as Laravel
 * Precognition, and deliberately header-compatible with it.
 *
 * `?_validate=1` is accepted too: a header cannot be set on a plain form
 * submission or a `<script client>` block using a bare fetch shorthand, and
 * requiring one would have put this out of reach of the simplest caller.
 */
export function precognitionRequest(req: EnhancedRequest, knownHeader?: string | null): { only: string[] } | null {
  const header = knownHeader === undefined ? req.headers?.get?.('Precognition') : knownHeader
  const viaHeader = typeof header === 'string' && header.toLowerCase() === 'true'

  let viaQuery = false
  try {
    // Ordinary action requests have no query to inspect. A true header also
    // settles the decision without parsing the URL again.
    if (!viaHeader && req.url.includes('?'))
      viaQuery = new URL(req.url).searchParams.get('_validate') === '1'
  }
  catch {
    viaQuery = false
  }

  if (!viaHeader && !viaQuery)
    return null

  // `Precognition-Validate-Only: email,password` narrows the run to the fields
  // the form has actually touched, which is what makes validate-on-blur usable:
  // without it, blurring the first field reports every later field as empty.
  const only = (req.headers?.get?.('Precognition-Validate-Only') ?? '')
    .split(',')
    .map(field => field.trim())
    .filter(Boolean)

  return { only }
}

/**
 * The "nothing to report" answer to a precognition request. 204 rather than an
 * empty 200 so a client cannot mistake it for the action's real result.
 *
 * `Vary` because the same URL and method now has two different answers
 * depending on a request header — without it a shared cache is entitled to
 * serve this 204 to a caller that meant to submit.
 */
export function precognitionSuccess(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Precognition': 'true',
      'Precognition-Success': 'true',
      'Vary': 'Precognition, Precognition-Validate-Only',
    },
  })
}

let registeredActionResolver: ReturnType<ModuleResolutionModule['loadRegisteredActionResolver']> | undefined

/** Whether a registry entry names a file under the app's own `app/Actions`. */
function isInsideAppActions(file: string): boolean {
  const local = relative(appPath('Actions'), file)
  return Boolean(local) && local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local)
}

const staleRegistryWarned = new Set<string>()

/** Said once per action, since it names a registry to regenerate rather than a request that failed. */
function warnStaleActionRegistry(name: string, registered: string, appFile: string): void {
  if (staleRegistryWarned.has(name))
    return
  staleRegistryWarned.add(name)
  log.warn(`[router] The action registry maps ${name} to ${registered}, but the app has ${appFile}; using the app's. The registry is stale: run \`./buddy generate:auto-imports\` and commit storage/framework/auto-imports if you track it.`)
}

/** Preserve source precedence; native app builds emit colocated .js Actions. */
function appActionModulePath(sourcePath: string): string {
  if (!sourcePath.endsWith('.ts') || lstatSync(sourcePath, { throwIfNoEntry: false }))
    return sourcePath

  const local = relative(appPath('Actions'), sourcePath)
  if (!local || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local))
    return sourcePath

  const emitted = `${sourcePath.slice(0, -3)}.js`
  return statSync(emitted, { throwIfNoEntry: false })?.isFile() ? emitted : sourcePath
}

/**
 * Action modules handed to the router already imported, by handler string.
 *
 * A compiled binary cannot import an action off disk: the file would resolve
 * its own `@stacksjs/*` imports from disk too, which is not where the bundle
 * keeps them. Something that compiles routes into a binary (the desktop agent
 * launcher) imports the actions those routes name statically and registers
 * them here, so `'Actions/SaveTab'` resolves inside the bundle.
 */
const providedActions = new Map<string, () => Promise<{ default?: unknown }>>()

export function provideActions(loaders: Record<string, () => Promise<{ default?: unknown }>>): void {
  for (const [name, load] of Object.entries(loaders))
    providedActions.set(name.endsWith('.ts') ? name.slice(0, -3) : name, load)
}

/**
 * The function a route would run for an action named by its handler string
 * (`'Actions/Orders/ShipOrderAction'`), without a route being registered for
 * it.
 *
 * For code that is given an action by name and has to run it as the router
 * would: the dashboard does, for the actions a model lists under
 * `dashboard.actions`. It is the route's own path, not a second one, so the
 * app's file wins over the framework's, and the action's `validations`,
 * `authorize` and `before` all run before `handle()` and its result comes
 * back as the response the route would have sent. An error `handle()` throws
 * is thrown from here; left alone, the route that called this answers it the
 * way it answers its own.
 *
 * The function takes the request an action is handed, so one action can pass
 * its own on.
 *
 * Only an action: a controller or a path outside `Actions/` is refused, since
 * what names it may be declared a long way from a routes file.
 */
export async function resolveActionHandler(handlerPath: string): Promise<(request: RequestInstance<any, any>) => Response | Promise<Response>> {
  if (typeof handlerPath !== 'string' || !/^Actions\/[\w/-]+(?:\.ts)?$/.test(handlerPath) || handlerPath.includes('Controller'))
    throw new Error(`[Router] '${String(handlerPath)}' does not name an action. An action is named by its path under app/, as in 'Actions/Orders/ShipOrderAction'.`)
  const handler = await resolveStringHandler(handlerPath)
  // What an action is handed as `RequestInstance` is the router's own request
  // object, so the one a caller holds is the one the named action is given.
  return request => handler(request as unknown as EnhancedRequest)
}

/**
 * The action behind each handler string that has been resolved, for
 * {@link resolveActionValidations}. Resolving hands back only the function a
 * route runs, which is right for running one and says nothing about what it
 * takes.
 */
const namedActions = new Map<string, RouterAction>()

/**
 * What an action named by its handler string takes as input: its own
 * `validations`, or nothing when it declares none.
 *
 * For code that has to ask a person for an action's input before running it.
 * The dashboard does, for a model's `dashboard.actions`: an action that
 * validates a `reason` is given a form with a reason in it. The rules are
 * the action's own objects, the ones {@link resolveActionHandler} checks the
 * request against, so what is asked for and what is enforced cannot differ.
 *
 * Route parameters are part of an action's input too. Which of these are
 * parameters depends on the route that runs it, so that is the caller's to
 * leave out.
 */
export async function resolveActionValidations(handlerPath: string): Promise<ActionValidations | undefined> {
  // Resolving loads the action, and refuses anything that is not one.
  await resolveActionHandler(handlerPath)
  return namedActions.get(handlerPath)?.validations
}

async function resolveStringHandlerUncached(handlerPath: string): Promise<RouteHandlerFn> {
  assertSafeHandlerPath(handlerPath)
  let modulePath = handlerPath

  // Remove trailing .ts if present
  modulePath = modulePath.endsWith('.ts') ? modulePath.slice(0, -3) : modulePath

  const provided = providedActions.get(modulePath)
  if (provided) {
    const action = (await provided()).default as RouterAction | undefined
    if (!action || typeof action.handle !== 'function')
      throw new Error(`Action '${handlerPath}' has no default export with a handle() method`)
    namedActions.set(handlerPath, action)
    return wrapAction(action, handlerPath)
  }

  // Handle controller-based routing (e.g., 'Controllers/MyController@method')
  if (modulePath.includes('Controller')) {
    const [controllerPath, methodName = 'index'] = modulePath.split('@')

    // Try user path first, then fall back to defaults
    const userPath = appPath(`${controllerPath}.ts`)
    const defaultPath = resolveDefaultsPath(`app/${controllerPath}.ts`)
    const fullPath = await fileExists(userPath) ? userPath : defaultPath

    try {
      const controller = await cachedImport(fullPath)

      if (!controller.default || typeof controller.default !== 'function') {
        throw new Error(`Controller ${controllerPath} does not export a default class`)
      }

      // eslint-disable-next-line new-cap
      const instance = new controller.default()

      if (typeof instance[methodName] !== 'function') {
        throw new Error(`Method ${methodName} not found in controller ${controllerPath}`)
      }

      return async (req: EnhancedRequest) => {
        const result = await instance[methodName](req)
        return formatResult(result, req)
      }
    }
    catch (error) {
      log.error(`[Router] Failed to load controller '${fullPath}':`, error)
      throw error
    }
  }

  // Handle action-based routing (e.g., 'Actions/MyAction')
  let fullPath: string

  if (modulePath.includes('storage/framework/orm')) {
    fullPath = modulePath
  }
  else if (modulePath.includes('OrmAction')) {
    fullPath = storagePath(`framework/actions/src/${modulePath}.ts`)
  }
  else if (modulePath.includes('Actions')) {
    // The registry first: it already encodes the app-over-defaults override,
    // it is the same list the compiler checked the handler string against, and
    // it works inside a compiled binary where probing source paths does not.
    const resolveRegisteredAction = await (registeredActionResolver ??= loadModuleResolutionModule().then(({ loadRegisteredActionResolver }) => loadRegisteredActionResolver(storagePath('framework/auto-imports'))))
    const registered = resolveRegisteredAction(modulePath)
    const userPath = appActionModulePath(projectPath(`app/${modulePath}.ts`))

    if (registered && !isInsideAppActions(registered) && await fileExists(userPath)) {
      // The app has this action and the registry names another file: the
      // registry predates the app's file. Every other branch here prefers the
      // app, and so does the generator whenever it runs, so the app's file
      // wins. A stale committed registry ran an app on the framework's
      // default auth for a week, with nothing saying so (stacksjs/stacks#2947).
      warnStaleActionRegistry(modulePath, registered, userPath)
      fullPath = userPath
    }
    else if (registered) {
      fullPath = appActionModulePath(registered)
    }
    else {
      // Try user path first, then fall back to defaults
      const defaultPath = resolveDefaultsPath(`app/${modulePath}.ts`)
      fullPath = await fileExists(userPath) ? userPath : defaultPath
    }
  }
  else {
    // Generic app path - try user first, then defaults
    const userPath = appPath(`${modulePath}.ts`)
    const defaultPath = resolveDefaultsPath(`app/${modulePath}.ts`)
    fullPath = await fileExists(userPath) ? userPath : defaultPath
  }


  try {
    const actionModule = await cachedImport(fullPath)
    const action = actionModule.default

    if (!action) {
      throw new Error(`Action '${handlerPath}' has no default export`)
    }

    if (typeof action.handle !== 'function') {
      log.error(`[Router] Action '${handlerPath}' structure:`, Object.keys(action))
      throw new Error(`Action '${handlerPath}' has no handle() method. Got: ${typeof action.handle}`)
    }

    namedActions.set(handlerPath, action)
    return wrapAction(action, handlerPath)
  }
  catch (importError) {
    log.error(`[Router] Failed to import action '${fullPath}':`, importError)
    throw importError
  }
}

/**
 * Anything the router is willing to treat as an action.
 *
 * Structural rather than `instanceof Action`, because an action can also be a
 * plain object with a `handle()` - the framework's own defaults include both
 * shapes - and because a duplicated install would make an `instanceof` check
 * reject a perfectly good action from the other copy of the package.
 */
export interface RouterAction {
  handle: (req: any) => unknown
  validations?: ActionValidations
  authorize?: (req: any) => unknown
  before?: (req: any) => unknown
  skipCsrf?: boolean
  csrf?: boolean
  apiResponse?: boolean
  /** How this action answers a failed `validations` block (stacksjs/stacks#3588). */
  validationResponse?: ValidationResponder
  /** What to tell a person whose browser form this action carried out (stacksjs/stacks#3312). */
  notice?: string | ((result: any, req: any) => string | null | undefined)
  /** Where a browser form this action carried out goes next (stacksjs/stacks#3312). */
  next?: string | ((result: any, req: any) => string | null | undefined)
  model?: unknown
  modelDefinition?: unknown
  name?: string
  responses?: unknown
  responseHeaders?: unknown
  requestHeaders?: unknown
}

/** Whether a route handler is an action rather than a plain function. */
export function isRouterAction(handler: unknown): handler is RouterAction {
  return typeof handler === 'object'
    && handler !== null
    && typeof (handler as RouterAction).handle === 'function'
}

/**
 * Turn a resolved action into the function the route actually runs.
 *
 * Split out of the string-resolution path so registering an action by import
 * (`createTypedRouter().get('/x', ShowAction)`) and registering it by name
 * (`route.get('/x', 'Actions/ShowAction')`) share one runtime path. The two
 * forms differ only in when the module is loaded and in what the compiler can
 * see; everything below - validation, precognition, `authorize`, `before`,
 * result formatting, error reporting - is the same code for both.
 *
 * `handlerKey` identifies the action for the CSRF skip cache and for error
 * labels. It is the handler string when there is one, and the route key
 * otherwise.
 */
export function wrapAction(action: RouterAction, handlerKey: string): RouteHandlerFn {
  // Action-level CSRF opt-out flag. Read once at resolve time and
  // memoize against the original handler path so the CSRF gate can
  // skip lookups without re-importing the action on every request.
  // Accept both spellings: `skipCsrf: true` (intent-explicit) and
  // `csrf: false` (group-config-shaped).
  const actionSkipsCsrf = action.skipCsrf === true || action.csrf === false
  actionSkipsCsrfCache.set(handlerKey, actionSkipsCsrf)

  // Action-level apiResponse: when `true`, force JSON responses for this
  // route regardless of content negotiation. Wins over the group-level
  // flag (which `createMiddlewareHandler` already applied).
  const actionForcesJson = action.apiResponse === true

  // A `next` written as a string is the application's own page or a mistake,
  // and a mistake is said where the route is registered, not on the first
  // shopper to finish the form.
  if (typeof action.next === 'string' && !isLocalPagePath(action.next))
    throw new Error(`Action '${action.name ?? handlerKey}' declares next: '${action.next}', which is not a path of this application. Write a path that starts with one '/'.`)

  /*
   * The rules `request.validate()` falls back to, derived once.
   *
   * An action with a model attached and no explicit `validations` gets its
   * rules by reflecting over `Object.entries(model.attributes)` - and that
   * was happening per request, for an action object that does not change
   * between them. Every default `useApi`-generated CRUD action pays it, on
   * every call, to rebuild the same object.
   */
  const requestValidationRules = action.validations
    ?? modelValidationRules(action.modelDefinition ?? action.model)
  const actionValidationEntries = action.validations
    ? compileActionValidationEntries(action.validations)
    : undefined
  // Rules that need the request's bytes (`file().clean()`, `file().mime()`),
  // run after the synchronous rules pass (stacksjs/stacks#3329). Most actions
  // have none and keep the synchronous fast path.
  const asyncValidationEntries = actionValidationEntries?.filter(
    ([, validation]) => typeof (validation.rule as { validateAsync?: unknown })?.validateAsync === 'function',
  ) ?? []
  const routeSeparator = handlerKey.indexOf(':')
  const actionMayHaveRouteParams = routeSeparator === -1
    || handlerKey.indexOf('{', routeSeparator + 1) !== -1

  const prepareRequest = (req: EnhancedRequest): Response | undefined => {
    // A precognition request answers "would this be accepted?" and must
    // never reach handle(). An action with no validations still returns early:
    // running the handler because there was nothing to check would make
    // the probe itself the side effect (#2226).
    const precognitionHeader = req.headers.get('Precognition')
    const requestHasQuery = req.url.includes('?')
    const precognition = precognitionHeader === null && !requestHasQuery
      ? null
      : precognitionRequest(req, precognitionHeader)
    if (precognition) {
      if (!action.validations)
        return precognitionSuccess()

      const rules = precognition.only.length > 0
        ? Object.fromEntries(
            Object.entries(action.validations).filter(([field]) => precognition.only.includes(field)),
          )
        : action.validations

      const precognitionResult = validateActionInputSync(
        req,
        rules,
        rules === action.validations ? actionValidationEntries : undefined,
        actionMayHaveRouteParams,
        true,
        requestHasQuery,
      )
      return precognitionResult.valid
        ? precognitionSuccess()
        : validationFailureResponse(precognitionResult.errors)
    }

    if (action.validations) {
      const validationResult = validateActionInputSync(req, action.validations, actionValidationEntries, actionMayHaveRouteParams, true, requestHasQuery)
      if (!validationResult.valid)
        return validationRefusal(req, validationResult.errors, action.validationResponse)
    }
  }

  const rethrowActionError = (handleError: unknown): never => {
    report(handleError, { label: `[Router] action.handle() for '${handlerKey}'` })
    throw handleError
  }

  const runAsyncValidations = async (req: EnhancedRequest): Promise<Response | undefined> => {
    const input = getRequestInput(req, asyncValidationEntries, actionMayHaveRouteParams, req.url.includes('?'))
    let errors: Record<string, string[]> | undefined
    for (const entry of asyncValidationEntries) {
      const [field, validation] = entry
      const rule = validation.rule as unknown as { validateAsync: (value: unknown) => Promise<{ valid: boolean, errors?: Array<{ message: string }> }> }
      let result: { valid: boolean, errors?: Array<{ message: string }> }
      try {
        result = await rule.validateAsync(input[field])
      }
      catch {
        result = { valid: false, errors: [{ message: `${field} validation failed` }] }
      }
      if (result.valid) continue
      const { decorate } = entry[2] ??= createValidationFieldLabel(field)
      const messages = typeof validation.message === 'string'
        ? [validation.message]
        : (result.errors ?? [{ message: 'is invalid' }]).map(error => decorate(error.message))
      ;(errors ??= Object.create(null))[field] = messages
    }
    return errors ? validationRefusal(req, errors, action.validationResponse) : undefined
  }

  if (typeof action.authorize !== 'function' && typeof action.before !== 'function' && asyncValidationEntries.length === 0) {
    return (req: EnhancedRequest) => {
      if (actionSkipsCsrf)
        req._skipCsrf = true
      if (actionForcesJson)
        req._forceJson = true
      req._requestValidationRules = requestValidationRules

      try {
        const earlyResponse = prepareRequest(req)
        if (earlyResponse)
          return earlyResponse

        const result = action.handle(req)
        return result instanceof Promise
          ? result.then(
              (value) => {
                try {
                  return actionAnswer(value, req, action)
                }
                catch (error) {
                  return rethrowActionError(error)
                }
              },
              rethrowActionError,
            )
          : actionAnswer(result, req, action)
      }
      catch (handleError) {
        return rethrowActionError(handleError)
      }
    }
  }

  return async (req: EnhancedRequest) => {
    if (actionSkipsCsrf) {
      ;req._skipCsrf = true
    }
    if (actionForcesJson) {
      ;req._forceJson = true
    }
    ;req._requestValidationRules = requestValidationRules
    try {
      const earlyResponse = prepareRequest(req)
      if (earlyResponse)
        return earlyResponse

      if (asyncValidationEntries.length > 0) {
        const refusal = await runAsyncValidations(req)
        if (refusal)
          return refusal
      }

      // Action lifecycle hooks (stacksjs/stacks#1870 R-5).
      // `authorize` runs after validation so the handler can rely on
      // a typed, validated payload when deciding access. A literal
      // `false` short-circuits with a generic 403 (intentionally
      // opaque to avoid info-disclosure); returning a Response lets
      // the caller customise the status/body.
      if (typeof action.authorize === 'function') {
        const pendingAuth = action.authorize(req)
        // Only objects and functions can be thenables. Keep their native
        // await semantics, including a single read of a custom `then` getter,
        // without scheduling a continuation for booleans or void results.
        const auth = pendingAuth !== null && (typeof pendingAuth === 'object' || typeof pendingAuth === 'function')
          ? await pendingAuth
          : pendingAuth
        if (auth instanceof Response) return hookAnswer(auth, req)
        if (auth === false) {
          return Response.json({ error: 'Forbidden' }, { status: 403 })
        }
      }

      // `before` runs after authorize; returning a Response still
      // short-circuits, returning void continues into `handle()`.
      if (typeof action.before === 'function') {
        const pendingBefore = action.before(req)
        const pre = pendingBefore !== null && (typeof pendingBefore === 'object' || typeof pendingBefore === 'function')
          ? await pendingBefore
          : pendingBefore
        if (pre instanceof Response) return hookAnswer(pre, req)
      }

      const pendingResult = action.handle(req)
      const result = pendingResult instanceof Promise ? await pendingResult : pendingResult
      return actionAnswer(result, req, action)
    }
    catch (handleError) {
      return rethrowActionError(handleError)
    }
  }
}

// `ActionValidations` and `ValidationResult` are imported from
// `@stacksjs/actions` — they're a single source of truth, owned by the
// actions package. The previous local copies here drifted out of sync
// during the #1865 typed-request work (stacksjs/stacks#1870 R-3).

/**
 * Run an action's declarative `validations:` against the request.
 *
 * The action path uses this synchronous core because input collection and the
 * validator contract are synchronous. The exported wrapper below stays
 * Promise-based for compatibility with callers that chain or await it.
 */
interface CompiledFastValidator {
  accept: (value: unknown) => boolean
  ruleCount: number
  isRequired: boolean
}

type ActionValidationEntry = [
  string,
  ActionValidations[string],
  ReturnType<typeof createValidationFieldLabel>?,
  CompiledFastValidator?,
]
type CompiledActionValidationEntries = ActionValidationEntry[] & {
  hasConditionals?: boolean
  hasProtoKey?: boolean
  allFastAccept?: boolean
}
const EMPTY_VALIDATION_ERRORS = Object.freeze({}) as Record<string, string[]>
const VALID_ACTION_VALIDATION_RESULT = Object.freeze({
  valid: true,
  errors: EMPTY_VALIDATION_ERRORS,
}) as ValidationResult

const isNonEmptyString = (value: unknown): boolean => typeof value === 'string' && value.length > 0
const isFiniteNumber = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value)
const isBooleanValue = (value: unknown): boolean => typeof value === 'boolean'

interface InspectableValidatorRule {
  name?: string
  isRequired?: boolean
  rules?: Array<{ name?: string, message?: string, params?: Record<string, unknown> }>
  __conditionals?: unknown[]
}

/**
 * Compile a zero-allocation acceptance check for standard primitive
 * ts-validation rules (`string`, `number`, `boolean` with optional length or
 * range bounds). Any failure or unrecognized rule falls back to
 * `rule.validate(value)` so error messages and custom rules stay identical.
 */
function compileFastValidator(rule: unknown): CompiledFastValidator | undefined {
  if (!rule || typeof rule !== 'object')
    return undefined
  const candidate = rule as InspectableValidatorRule
  if (candidate.__conditionals?.length)
    return undefined
  if (Object.hasOwn(candidate, 'validate'))
    return undefined
  const proto = Object.getPrototypeOf(candidate) as object | null
  if (!proto || Object.hasOwn(proto, 'validate'))
    return undefined
  const rules = candidate.rules
  const isRequired = candidate.isRequired
  if (!Array.isArray(rules) || typeof isRequired !== 'boolean' || rules.length === 0)
    return undefined

  if (candidate.name === 'string') {
    let minLen = isRequired ? 1 : 0
    let maxLen = Number.POSITIVE_INFINITY
    let exactLen = -1
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i]!
      if (r.name === 'string')
        continue
      if (r.name === 'min' && typeof r.params?.min === 'number') {
        if (r.params.min > minLen)
          minLen = r.params.min
        continue
      }
      if (r.name === 'max' && typeof r.params?.max === 'number') {
        if (r.params.max < maxLen)
          maxLen = r.params.max
        continue
      }
      if (r.name === 'length' && typeof r.params?.length === 'number') {
        exactLen = r.params.length
        continue
      }
      return undefined
    }
    const accept = isRequired
      ? (exactLen === -1 && minLen === 1 && maxLen === Number.POSITIVE_INFINITY
          ? isNonEmptyString
          : (value: unknown) => typeof value === 'string' && value.length >= minLen && value.length <= maxLen && (exactLen === -1 || value.length === exactLen))
      : (exactLen === -1 && minLen === 0 && maxLen === Number.POSITIVE_INFINITY
          ? (value: unknown) => value === undefined || value === null || typeof value === 'string'
          : (value: unknown) => value === undefined || value === null || value === '' || (typeof value === 'string' && value.length >= minLen && value.length <= maxLen && (exactLen === -1 || value.length === exactLen)))
    return { accept, ruleCount: rules.length, isRequired }
  }

  if (candidate.name === 'number') {
    let minVal = Number.NEGATIVE_INFINITY
    let maxVal = Number.POSITIVE_INFINITY
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i]!
      if (r.name === 'number')
        continue
      if (r.name === 'custom' && r.message === 'Must be a finite number')
        continue
      if (r.name === 'min' && typeof r.params?.min === 'number') {
        if (r.params.min > minVal)
          minVal = r.params.min
        continue
      }
      if (r.name === 'max' && typeof r.params?.max === 'number') {
        if (r.params.max < maxVal)
          maxVal = r.params.max
        continue
      }
      return undefined
    }
    const accept = isRequired
      ? (minVal === Number.NEGATIVE_INFINITY && maxVal === Number.POSITIVE_INFINITY
          ? isFiniteNumber
          : (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= minVal && value <= maxVal)
      : (minVal === Number.NEGATIVE_INFINITY && maxVal === Number.POSITIVE_INFINITY
          ? (value: unknown) => value === undefined || value === null || value === '' || (typeof value === 'number' && Number.isFinite(value))
          : (value: unknown) => value === undefined || value === null || value === '' || (typeof value === 'number' && Number.isFinite(value) && value >= minVal && value <= maxVal))
    return { accept, ruleCount: rules.length, isRequired }
  }

  if (candidate.name === 'boolean' && rules.length === 1 && rules[0]!.name === 'boolean') {
    const accept = isRequired
      ? isBooleanValue
      : (value: unknown) => value === undefined || value === null || value === '' || typeof value === 'boolean'
    return { accept, ruleCount: 1, isRequired }
  }

  return undefined
}

/** Cache route entries; predicates run through validate exactly once, including failures. */
function compileActionValidationEntries(validations: ActionValidations): CompiledActionValidationEntries {
  const entries = Object.entries(validations).map(([field, validation]) => [
    field,
    validation,
    undefined,
    compileFastValidator(validation.rule),
  ] as ActionValidationEntry) as CompiledActionValidationEntries
  let hasConditionals = false
  let hasProtoKey = false
  let allFastAccept = entries.length > 0
  for (let i = 0; i < entries.length; i++) {
    const [field, validation, , fast] = entries[i]!
    if (field === '__proto__')
      hasProtoKey = true
    if ((validation.rule as { __conditionals?: unknown[] }).__conditionals?.length)
      hasConditionals = true
    if (!fast)
      allFastAccept = false
  }
  entries.hasConditionals = hasConditionals
  entries.hasProtoKey = hasProtoKey
  entries.allFastAccept = allFastAccept
  return entries
}

function createValidationFieldLabel(field: string): { label: string, decorate: (message: string) => string } {
  const label = field
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, c => c.toUpperCase())
  const lowerField = field.toLowerCase()
  return {
    label,
    decorate: (message: string) => {
      if (message.toLowerCase().startsWith(lowerField) || message.includes(label))
        return message
      // ts-validation's messages are sentences of their own ("This field is
      // required", "Must be at least 18"), so prefixing the label gave "Title
      // This field is required" and "Age Must be at least 18". The label takes
      // the place of "This field", and the word after it loses its capital
      // unless it is an acronym ("URL").
      if (message.startsWith('This field '))
        return `${label} ${message.slice('This field '.length)}`
      return `${label} ${/^[A-Z][a-z]/.test(message) ? message[0]!.toLowerCase() + message.slice(1) : message}`
    },
  }
}

function validateActionInputSync(
  req: EnhancedRequest,
  validations: ActionValidations,
  compiledEntries?: CompiledActionValidationEntries,
  mayHaveRouteParams = true,
  reuseSuccessResult = false,
  requestHasQuery = req.url.includes('?'),
): ValidationResult {
  let errors: Record<string, string[]> | undefined
  const entries: CompiledActionValidationEntries = compiledEntries ?? Object.entries(validations)
  const validated: Record<string, unknown> = compiledEntries && !compiledEntries.hasProtoKey
    ? {}
    : newInput()
  let valid = true

  const directJsonBody = !requestHasQuery
    && !mayHaveRouteParams
    && !req.formBody
    && !req.files
    && !(compiledEntries ? compiledEntries.hasConditionals : true)
    && req.jsonBody
    && typeof req.jsonBody === 'object'
    && !Array.isArray(req.jsonBody)
    ? req.jsonBody as Record<string, unknown>
    : undefined

  if (directJsonBody && compiledEntries?.allFastAccept) {
    let allPassed = true
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      const field = entry[0]
      const rule = entry[1].rule as unknown as InspectableValidatorRule
      const fast = entry[3]!
      if (rule.rules?.length !== fast.ruleCount || rule.isRequired !== fast.isRequired) {
        allPassed = false
        break
      }
      const value = Object.hasOwn(directJsonBody, field) ? directJsonBody[field] : undefined
      if (!fast.accept(value)) {
        allPassed = false
        break
      }
      if (value !== undefined)
        validated[field] = value
    }
    if (allPassed) {
      ;(req as EnhancedRequest & { _validatedInput?: Record<string, unknown> })._validatedInput = validated
      return reuseSuccessResult
        ? VALID_ACTION_VALIDATION_RESULT
        : { valid: true, errors: {} }
    }
  }

  // Pass `validations` so wire-stringified path/query values get coerced
  // to the type the rule expects before they're tested. Without this,
  // `schema.number()` on a path-param `id` 422s on every request because
  // the URL delivers `"1"` not `1` and ts-validation's NumberValidator is
  // a strict `typeof value === 'number'` check. See stacksjs/stacks#1865.
  const input = directJsonBody ?? getRequestInput(req, entries, mayHaveRouteParams, requestHasQuery)

  for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
    const entry = entries[entryIndex]!
    const field = entry[0]
    const validation = entry[1]
    const value = directJsonBody
      ? (Object.hasOwn(directJsonBody, field) ? directJsonBody[field] : undefined)
      : input[field]
    let rule = validation.rule
    const fast = entry[3]
    if (fast) {
      const inspectable = rule as unknown as InspectableValidatorRule
      if (inspectable.rules?.length === fast.ruleCount && inspectable.isRequired === fast.isRequired && fast.accept(value)) {
        if (value !== undefined)
          validated[field] = value
        continue
      }
    }
    let result: { valid: boolean, errors?: Array<{ message: string }> | Record<string, Array<{ message: string }>>, value?: unknown } | undefined

    try {
      if ((compiledEntries === undefined || compiledEntries.hasConditionals) && (rule as { __conditionals?: unknown[] }).__conditionals?.length)
        rule = (require('@stacksjs/validation/conditional') as typeof import('@stacksjs/validation/conditional')).applyConditionals(rule, input)
      result = validation.message && typeof validation.message === 'object'
        ? validationMessages().validateRule(rule, value) as typeof result
        : rule.validate(value)
    }
    catch {
      result = { valid: false, errors: [{ message: `${field} validation failed` }] }
    }

    if (result && !result.valid) {
      valid = false
      const fieldErrors: string[] = []
      // Friendlier label: snake_case → "snake case", camelCase → "camel case",
      // capitalized so messages read naturally (`"Email is invalid"` rather
      // than the bare `"is invalid"` clients used to receive).
      // Compiled entries belong to the route. Cache only their fixed label
      // and formatter, lazily, so accepted fields need no extra metadata.
      const { label, decorate } = entry[2] ??= createValidationFieldLabel(field)

      const reported = Array.isArray(result.errors) ? result.errors : Object.values(result.errors ?? {}).flat()
      if (reported.length > 0) {
        // A custom message if provided, otherwise the validator's own,
        // decorated with the field label. A message object is keyed by rule
        // name (`{ min: ... }`), as models and the actions guide write it,
        // with a key named after the field answering for the rest; it used to
        // be looked up by field name only, so a per-rule message never showed.
        if (validation.message && typeof validation.message === 'object')
          fieldErrors.push(...validationMessages().fieldErrorMessages(rule, value, reported, validation.message, field, decorate))
        else if (validation.message)
          fieldErrors.push(validation.message)
        else
          reported.forEach(err => fieldErrors.push(decorate(err.message)))
      }
      else {
        fieldErrors.push(validation.message ? (typeof validation.message === 'string' ? validation.message : `${label} is invalid`) : `${label} is invalid`)
      }

      ;(errors ??= Object.create(null))[field] = fieldErrors
    }
    else if (value !== undefined) {
      validated[field] = result && Object.hasOwn(result, 'value') ? result.value : value
    }
  }

  /*
   * Record what passed, so `request.getValidated()` and `request.safe()` have
   * something to return.
   *
   * They are Laravel's `$request->validated()` under different names, and they
   * returned `{}` after a request the router had just validated: the only way
   * to populate them was to call `request.validate()` again inside the handler,
   * redoing work that had already been done a few frames up. Meanwhile the
   * declared return type promised the validated fields, so a handler reading
   * `getValidated().email` type-checked and got `undefined`.
   *
   * Only the declared fields, and only the ones actually present - an absent
   * optional field is absent here too, which matches both Laravel and the
   * optional keys the inferred type now produces. The values are the coerced
   * ones the rules were tested against, not the raw wire strings.
   */
  if (valid) {
    ;(req as EnhancedRequest & { _validatedInput?: Record<string, unknown> })._validatedInput = validated
  }

  if (valid && reuseSuccessResult)
    return VALID_ACTION_VALIDATION_RESULT

  return {
    valid,
    errors: errors ?? {},
  }
}

export async function validateActionInput(req: EnhancedRequest, validations: ActionValidations): Promise<ValidationResult> {
  const syncResult = validateActionInputSync(req, validations)
  if (!syncResult.valid)
    return syncResult

  const asyncEntries = Object.entries(validations).filter(([, validation]) =>
    typeof (validation.rule as { validateAsync?: unknown })?.validateAsync === 'function',
  )
  if (asyncEntries.length === 0)
    return syncResult

  const compiledEntries = compileActionValidationEntries(validations)
  const input = getRequestInput(req, compiledEntries, true, req.url.includes('?'))
  let errors: Record<string, string[]> | undefined
  for (const [field, validation] of asyncEntries) {
    const rule = validation.rule as unknown as { validateAsync: (value: unknown) => Promise<{ valid: boolean, errors?: Array<{ message: string }> }> }
    let result: { valid: boolean, errors?: Array<{ message: string }> }
    try {
      result = await rule.validateAsync(input[field])
    }
    catch {
      result = { valid: false, errors: [{ message: `${field} validation failed` }] }
    }
    if (result.valid) continue
    const { decorate } = createValidationFieldLabel(field)
    const messages = typeof validation.message === 'string'
      ? [validation.message]
      : (result.errors ?? [{ message: 'is invalid' }]).map(error => decorate(error.message))
    ;(errors ??= Object.create(null))[field] = messages
  }
  if (errors) {
    delete (req as EnhancedRequest & { _validatedInput?: Record<string, unknown> })._validatedInput
    return { valid: false, errors }
  }
  return syncResult
}

function modelValidationRules(model: any): ActionValidations | undefined {
  if (!model?.attributes || typeof model.attributes !== 'object')
    return

  const rules: ActionValidations = {}
  for (const [field, attribute] of Object.entries(model.attributes)) {
    const validation = (attribute as { validation?: ActionValidations[string] } | null | undefined)?.validation
    if (validation?.rule)
      rules[field] = validation
  }
  return Object.keys(rules).length > 0 ? rules : undefined
}

/**
 * Get all input data from request (body + query params + path params).
 *
 * When `validations` is supplied, any string-valued field whose rule
 * expects a non-string primitive (number / boolean) is coerced before
 * validation runs. Wire formats deliver path and query params as
 * strings even when they "look like" numbers, and ts-validation's
 * `NumberValidator`/`BooleanValidator` are strict `typeof` checks —
 * without this coercion, `schema.number()` on a path-param id 422s on
 * every request. Body fields are left untouched because the JSON
 * parser already gave them their proper JS types
 * (see stacksjs/stacks#1865).
 */
/**
 * A merged-input object with no prototype.
 *
 * Input was built on `{}` with `Object.assign`, and `JSON.parse` keeps a
 * `"__proto__"` key as an own property - which `Object.assign` then writes
 * through the `__proto__` setter. A body of `{"__proto__":{"isAdmin":true}}`
 * made `req.get('isAdmin')` true while `all()` and `keys()` showed nothing,
 * and `has('constructor')` was true for every request. With no prototype,
 * every key is just a key.
 */
function newInput(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>
}

/** Copy `source`'s own keys onto a {@link newInput} object. */
function assignInput(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(source))
    target[key] = source[key]
  return target
}

function getRequestInput(
  req: EnhancedRequest,
  validationEntries?: ActionValidationEntry[],
  mayHaveRouteParams = true,
  requestHasQuery = req.url.includes('?'),
): Record<string, unknown> {
  let input: Record<string, unknown> | undefined
  let mayNeedCoercion = false

  // Query, then body, then route params, later sources winning - the order
  // `getAllInputFor()` uses, so validation checks the values the handler
  // reads. The body used to win over route params here and lose to them
  // there: `PATCH /items/abc` with `{ "id": 5 }` validated `id` as 5 while
  // `req.get('id')` returned 'abc'. Built on a null-prototype object (see
  // `newInput`).
  //
  // Leave bun-router's lazy query accessor untouched when the URL has no query
  // string. When one is present, reuse the parsed `req.query`; only fall back
  // to `new URL()` if this runs before enhancement.
  if (requestHasQuery) {
    const q = req.query
    if (q) {
      for (const key in q) {
        ;(input ??= newInput())[key] = q[key]
        mayNeedCoercion = true
      }
    }
    else {
      const url = new URL(req.url)
      url.searchParams.forEach((value, key) => {
        ;(input ??= newInput())[key] = value
        mayNeedCoercion = true
      })
    }
  }

  // Use already-parsed body (from parseRequestBody) if available
  if (req.jsonBody && typeof req.jsonBody === 'object' && !Array.isArray(req.jsonBody)) {
    input = assignInput(input ?? newInput(), req.jsonBody as Record<string, unknown>)
  }
  else if (req.formBody && typeof req.formBody === 'object') {
    input = assignInput(input ?? newInput(), req.formBody as Record<string, unknown>)
    mayNeedCoercion = true
  }

  // Route params (strings too - bun-router doesn't know the pattern's types).
  let hasRouteParams = false
  if (mayHaveRouteParams && req.params) {
    for (const key in req.params) {
      if (!Object.hasOwn(req.params, key)) continue
      ;(input ??= newInput())[key] = req.params[key]
      hasRouteParams = true
      mayNeedCoercion = true
    }
  }

  // A static JSON action has already produced the exact merged input object
  // that request.get()/all() would build again in the handler. Reuse it when
  // no query, path, form, or file source can change precedence or contents.
  if (
    !requestHasQuery
    && !mayHaveRouteParams
    && req.jsonBody
    && typeof req.jsonBody === 'object'
    && !Array.isArray(req.jsonBody)
    && !req.formBody
    && !req.files
  ) {
    req._allInputCache = input
  }

  // Merge multipart files so file-shaped validations
  // (`schema.file().image().maxBytes(...)`) see the `UploadedFile`
  // instance under its field name. Body wins on collision — text
  // fields and file uploads sharing a name is a pathological case the
  // caller should disambiguate, and silently overwriting the body
  // value with the file would be more surprising than the reverse.
  // (stacksjs/stacks#1856)
  if (req.files && typeof req.allFiles === 'function') {
    try {
      const files = req.allFiles() as Record<string, unknown>
      for (const key of Object.keys(files ?? {})) {
        const values = input ??= newInput()
        if (!(key in values)) values[key] = files[key]
      }
    }
    catch {
      // allFiles() reads parsed multipart state — if parsing failed,
      // skip file merge rather than fail the whole validation pass.
    }
  }

  if (!validationEntries)
    return input ?? {}

  input ??= {}

  // Coerce string values when the rule expects a non-string primitive.
  // Path/query params are always strings on the wire; body-sourced
  // values were already typed by the JSON parser, so `typeof value !==
  // 'string'` skips them naturally. Form-body fields are still strings
  // (multipart wire format) — same code path covers them.
  let coerced = false
  if (mayNeedCoercion) {
    for (const [field, validation] of validationEntries) {
      const value = input[field]
      if (typeof value !== 'string') continue

      const validatorName = (validation.rule as { name?: string })?.name
      if (validatorName === 'number') {
        // Require a finite decimal literal so empty/whitespace strings (`""`,
        // `"   "`) and malformed inputs (`"abc"`, `"NaN"`, `"Infinity"`) stay
        // as strings instead of silently coercing to `0` via `Number("")`.
        const trimmed = value.trim()
        if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) {
          const n = Number(trimmed)
          if (Number.isFinite(n)) {
            input[field] = n
            coerced = true
          }
        }
      }
      else if (validatorName === 'boolean') {
        // `on` is what a ticked checkbox with no `value` sends, so a plain
        // `<input type="checkbox">` could never satisfy a boolean rule
        // (stacksjs/stacks#3311). An unticked one sends nothing at all.
        if (value === 'true' || value === '1' || value === 'on') {
          input[field] = true
          coerced = true
        }
        else if (value === 'false' || value === '0') {
          input[field] = false
          coerced = true
        }
      }
      else if (validatorName === 'array') {
        // A form and a query string say a list by repeating a name. Two
        // occurrences arrive as an array and one as a string, so a rule that
        // asks for an array refused every list of one (stacksjs/stacks#3309).
        // One value is a list of one, and an empty field is an empty list.
        // Not split on commas: a value may hold one.
        input[field] = value === '' ? [] : [value]
        coerced = true
      }
    }
  }

  if (
    !coerced
    && !req.formBody
    && !req.files
    && !hasRouteParams
  ) {
    ;req._allInputCache = input
  }

  return input
}

/**
 * Format an action's return value into a Response.
 *
 * JSON-first: any caller that looks like an API client (per
 * `isApiRequest()`) gets JSON for every shape — primitives become
 * JSON-encoded scalars, `null`/`undefined` becomes `204 No Content`. Only
 * top-level browser navigations fall back to `text/plain` / empty 200,
 * keeping the obvious dev-mode "open this URL in a browser" path readable.
 *
 * Forced override: when an Action or route group sets `apiResponse: true`,
 * the resolver flips `req._forceJson` and we skip the negotiation. Useful
 * for endpoints that should never serve HTML even if a browser navigates
 * to them by mistake.
 */
function formatResult(result: unknown, req: EnhancedRequest): Response {
  if (result instanceof Response) {
    return result
  }

  // Streaming returns: an action that yields a `ReadableStream` (or an
  // async generator wrapped via `stream(...)`) gets piped straight back
  // to the client. Use `application/octet-stream` as a neutral default;
  // SSE / chunked-JSON callers should reach for the `stream(...)` helper
  // which sets the right Content-Type. The router preserves the stream
  // verbatim — no buffering, no Content-Length precomputation — so
  // backpressure and cancellation propagate end-to-end.
  // See stacksjs/stacks#1870 R-4.
  if (result instanceof ReadableStream) {
    return new Response(result, {
      headers: { 'Content-Type': 'application/octet-stream' },
    })
  }

  // Objects + arrays always serialize as JSON regardless of negotiation —
  // there's no reasonable HTML representation of `{id: 1}`, and userland
  // that wants HTML should return a `new Response(html, …)` directly.
  if (result !== null && typeof result === 'object') {
    // Paginator auto-serialize (stacksjs/stacks#1908 P4). When the
    // action returns a canonical Paginator / SimplePaginator /
    // CursorPaginator, emit `Link: <prev>; rel="prev", <next>; rel="next"`
    // alongside the JSON body — HATEOAS for REST clients + crawlers
    // who'd otherwise have to dig through the body to find next/prev.
    const linkHeader = 'data' in result ? buildPaginatorLinkHeader(result) : null
    return formatJsonResult(result, req, linkHeader)
  }

  const forceJson = req._forceJson === true
  const apiShaped = forceJson || isApiRequest(req as unknown as Request)

  // Null / undefined → 204 No Content for API requests; empty 200 for the
  // browser-nav case (returning a literal `'null'` string was a bug; the
  // old behaviour serialized it as text/plain).
  if (result === null || result === undefined) {
    return apiShaped
      ? new Response(null, { status: 204 })
      : new Response('', { status: 200 })
  }

  // Primitives: JSON-encode for API requests so a string return lands as
  // `"ok"` with `application/json`, not `ok` with `text/plain`.
  if (apiShaped) {
    if (typeof result === 'string' || typeof result === 'number' || typeof result === 'boolean')
      return formatJsonResult(result, req)
    return serializedResponse(JSON.stringify(result) ?? '', 'application/json;charset=utf-8')
  }

  return serializedResponse(String(result), 'text/plain; charset=utf-8')
}

/**
 * A response whose length is stated, because this function just measured it.
 *
 * `formatJsonResult` hands the compression layer a size bound so it can reject
 * a small body without opening its stream. These branches had neither a bound
 * nor a `Content-Length`, so every primitive and text return was read back
 * through a stream reader before it could be declined for compression - which
 * costs several times more than building the response did.
 */
function serializedResponse(body: string, contentType: string): Response {
  return new Response(body, {
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(Buffer.byteLength(body)),
    },
  })
}

/** Serialize JSON once and make a safe size bound available to compression. */
function formatJsonResult(result: unknown, req: EnhancedRequest, linkHeader?: string | null): Response {
  const canPreapplyMetadata = !req._responseHeaders

  // The downstream compression layer can reject sub-threshold bodies from an
  // explicit byte length without opening and draining the response stream.
  // JSON.stringify emits UTF-16, so calculate the transport length once here
  // while the serialized body is already available.
  const body = JSON.stringify(result) ?? ''
  const requestMarkers = req as unknown as Record<symbol, unknown>
  // Native direct dispatch supplies its size bound to the finalizer below.
  // Generic dispatch needs the exact standard header so bun-router can
  // reject small bodies without opening their streams.
  const directNativeRequest = typeof requestMarkers[CSRF_SECURE_TRANSPORT] === 'boolean'
    || requestMarkers[NATIVE_DIRECT_ROUTE_REQUEST] === true
  const bodyLength = canPreapplyMetadata && directNativeRequest
    ? undefined
    : Buffer.byteLength(body)
  const nativeColdRequest = requestMarkers[CSRF_SEEDED_BY_HANDLE_REQUEST] !== true
    && requestMarkers[SHARED_CACHE_ROUTE] !== true
    && typeof requestMarkers[CSRF_SECURE_TRANSPORT] === 'boolean'
  const csrf = nativeColdRequest ? loadCsrfModule() : null
  const csrfCookie = canPreapplyMetadata && csrf && !(csrf instanceof Promise) && typeof csrf.createCsrfCookie === 'function'
    ? csrf.createCsrfCookie(req as unknown as Request, (req as unknown as { _csrfToken?: string })._csrfToken)
    : undefined
  const response = canPreapplyMetadata
    ? secureSerializedJsonResponse(body, bodyLength, req._requestId, csrfCookie)
    : new Response(body, { headers: createJsonSecurityHeaders() })
  if (!canPreapplyMetadata)
    response.headers.set('Content-Length', String(bodyLength!))
  if (linkHeader)
    response.headers.set('Link', linkHeader)
  if (canPreapplyMetadata) {
    const frameworkResponse = response as unknown as Record<symbol, unknown>
    // Count native UTF-8 bytes only when the default compression threshold
    // falls between the possible sizes. Other native bodies need no scan.
    frameworkResponse[FRAMEWORK_RESPONSE_BODY_SIZE_UPPER_BOUND] = bodyLength
      ?? (body.length * 3 >= 1024 && body.length < 1024 ? Buffer.byteLength(body) : body.length * 3)
  }
  if (csrfCookie)
    requestMarkers[CSRF_SEEDED_BY_HANDLE_REQUEST] = true
  return response
}

/**
 * Build the RFC 5988 `Link` header from a paginator return value, or
 * return `null` when the value isn't paginator-shaped (so the caller
 * skips the header entirely). stacksjs/stacks#1908 P4.
 *
 * Both `prev_page_url` and `next_page_url` are surfaced when present —
 * matches what REST clients (jsonapi.org consumers, HAL, openapi-fetch)
 * expect from a paginated collection.
 */
function buildPaginatorLinkHeader(value: unknown): string | null {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { data?: unknown }).data))
    return null
  const candidate = value as Record<string, unknown>
  if (!('next_page_url' in candidate) && !('prev_page_url' in candidate))
    return null
  const { isPaginator, isSimplePaginator, isCursorPaginator } = loadPaginationModule()
  if (!isPaginator(value) && !isSimplePaginator(value) && !isCursorPaginator(value))
    return null
  const v = value as { prev_page_url?: string | null, next_page_url?: string | null, first_page_url?: string, last_page_url?: string }
  const parts: string[] = []
  if (v.prev_page_url) parts.push(`<${v.prev_page_url}>; rel="prev"`)
  if (v.next_page_url) parts.push(`<${v.next_page_url}>; rel="next"`)
  if (v.first_page_url) parts.push(`<${v.first_page_url}>; rel="first"`)
  if (v.last_page_url) parts.push(`<${v.last_page_url}>; rel="last"`)
  return parts.length > 0 ? parts.join(', ') : null
}

/**
 * Helper for streaming responses — wraps a `ReadableStream` or async
 * generator with the right headers for the chosen content type.
 *
 * Common shapes:
 *
 *   ```ts
 *   // Server-Sent Events
 *   return stream(async function* () {
 *     for await (const evt of source) yield `data: ${JSON.stringify(evt)}\n\n`
 *   }, { type: 'sse' })
 *
 *   // Chunked JSON (NDJSON) — one JSON object per line
 *   return stream(async function* () {
 *     for await (const row of rows) yield `${JSON.stringify(row)}\n`
 *   }, { type: 'ndjson' })
 *
 *   // Raw bytes — caller supplies a ReadableStream of Uint8Array chunks
 *   return stream(myReadable, { contentType: 'application/octet-stream' })
 *   ```
 *
 * The wrapper sets `Cache-Control: no-cache` and `Connection: keep-alive`
 * for SSE — the two headers a sane proxy / browser pair won't ignore — and
 * leaves backpressure / cancellation to the underlying stream.
 *
 * See stacksjs/stacks#1870 R-4.
 */
export interface StreamOptions {
  /**
   * Preset for common stream shapes. `'sse'` sets
   * `text/event-stream` + no-cache + keep-alive. `'ndjson'` sets
   * `application/x-ndjson`. Falls back to `contentType` (or
   * `application/octet-stream`) when omitted.
   */
  type?: 'sse' | 'ndjson'
  /** Explicit Content-Type, ignored when `type` is set. */
  contentType?: string
  /** Extra headers merged after the preset. Last wins. */
  headers?: HeadersInit
  /** HTTP status, defaults to 200. */
  status?: number
}

function iterableToStream(source: AsyncIterable<string | Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let iterator: AsyncIterator<string | Uint8Array> | undefined
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      iterator ??= source[Symbol.asyncIterator]()
      try {
        const { value, done } = await iterator.next()
        if (done)
          controller.close()
        else
          controller.enqueue(typeof value === 'string' ? encoder.encode(value) : value)
      }
      catch (err) {
        controller.error(err)
      }
    },
    async cancel(reason) {
      await iterator?.return?.(reason)
    },
  }, { highWaterMark: 1 })
}

export function stream(
  source: ReadableStream | AsyncIterable<string | Uint8Array>,
  options: StreamOptions = {},
): Response {
  const baseHeaders: Record<string, string> = {}
  if (options.type === 'sse') {
    baseHeaders['Content-Type'] = 'text/event-stream; charset=utf-8'
    baseHeaders['Cache-Control'] = 'no-cache'
    baseHeaders['Connection'] = 'keep-alive'
  }
  else if (options.type === 'ndjson') {
    baseHeaders['Content-Type'] = 'application/x-ndjson; charset=utf-8'
  }
  else {
    baseHeaders['Content-Type'] = options.contentType ?? 'application/octet-stream'
  }

  // Async-iterable (incl. generator) → ReadableStream, pulled: the next
  // chunk is asked for only when the consumer wants one, so a slow or paused
  // client paces the generator. It used to drain the whole iterable into the
  // stream's queue from `start()`, so a generator producing faster than the
  // client read grew the queue without bound - 130,000 chunks and 2.3 GB in
  // 300ms with nobody reading. A cancelled response ends the generator.
  const body: ReadableStream = source instanceof ReadableStream
    ? source
    : iterableToStream(source)

  const merged = new Headers(baseHeaders)
  if (options.headers) {
    const extra = new Headers(options.headers)
    extra.forEach((value, key) => merged.set(key, value))
  }
  return new Response(body, { status: options.status ?? 200, headers: merged })
}

// Per-request merged input: query + JSON body + form body + route params, in
// that precedence order (later sources win). Memoized on the request via
// `_allInputCache` so repeated `req.all()/get()/input()` calls don't re-merge.
// A standalone function (not a per-request closure) so the request helpers
// below can be shared module-level functions rather than re-allocated per
// request.
function getAllInputFor(req: EnhancedRequest): Record<string, unknown> {
  const cached = req._allInputCache as Record<string, unknown> | undefined
  if (cached)
    return cached

  const input = newInput()
  const query = req.query as Record<string, unknown> | undefined
  if (query) {
    for (const key in query) input[key] = query[key]
  }
  if (req.jsonBody && typeof req.jsonBody === 'object' && !Array.isArray(req.jsonBody))
    assignInput(input, req.jsonBody as Record<string, unknown>)
  if (req.formBody && typeof req.formBody === 'object')
    assignInput(input, req.formBody as Record<string, unknown>)
  if (req.params && typeof req.params === 'object')
    assignInput(input, req.params as Record<string, unknown>)

  ;req._allInputCache = input
  return input
}

function flashInputFor(req: EnhancedRequest, keys?: string[]): void {
  const input = getAllInputFor(req)
  const snapshot = keys
    ? Object.fromEntries(keys.filter(key => key in input).map(key => [key, input[key]]))
    : { ...input }
  ;req._oldInput = snapshot
  ;req._pendingFlashInput = snapshot
}

function readOldInputFromCookie(req: EnhancedRequest): Record<string, unknown> | undefined {
  const cookieHeader = req.headers?.get?.('cookie')
  if (!cookieHeader) return undefined
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const name = part.slice(0, eq).trim()
    if (name !== FLASH_OLD_INPUT_COOKIE) continue
    const rawVal = part.slice(eq + 1).trim()
    if (!rawVal) return undefined
    try {
      const parsed = JSON.parse(decodeURIComponent(rawVal))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        return parsed as Record<string, unknown>
    }
    catch {
      return undefined
    }
  }
  return undefined
}

function parseFormattedDate(raw: string, format: string): Date | null {
  const tokens: string[] = []
  let regexStr = '^'
  for (let i = 0; i < format.length;) {
    const rest = format.slice(i)
    if (rest.startsWith('YYYY')) {
      tokens.push('YYYY')
      regexStr += '(\\d{4})'
      i += 4
    }
    else if (rest.startsWith('MM')) {
      tokens.push('MM')
      regexStr += '(\\d{2})'
      i += 2
    }
    else if (rest.startsWith('DD')) {
      tokens.push('DD')
      regexStr += '(\\d{2})'
      i += 2
    }
    else if (rest.startsWith('HH')) {
      tokens.push('HH')
      regexStr += '(\\d{2})'
      i += 2
    }
    else if (rest.startsWith('mm')) {
      tokens.push('mm')
      regexStr += '(\\d{2})'
      i += 2
    }
    else if (rest.startsWith('ss')) {
      tokens.push('ss')
      regexStr += '(\\d{2})'
      i += 2
    }
    else {
      regexStr += format[i]!.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      i += 1
    }
  }
  regexStr += '$'
  const match = new RegExp(regexStr).exec(raw.trim())
  if (!match)
    return null

  let year = 1970
  let month = 1
  let day = 1
  let hour = 0
  let minute = 0
  let second = 0

  for (let idx = 0; idx < tokens.length; idx++) {
    const val = Number.parseInt(match[idx + 1]!, 10)
    switch (tokens[idx]) {
      case 'YYYY': year = val; break
      case 'MM': month = val; break
      case 'DD': day = val; break
      case 'HH': hour = val; break
      case 'mm': minute = val; break
      case 'ss': second = val; break
    }
  }

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59)
    return null

  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  if (
    Number.isNaN(date.getTime())
    || date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return null
  }
  return date
}

function wildcardMatch(pattern: string, value: string): boolean {
  if (pattern === '*')
    return true
  let pIdx = 0
  let vIdx = 0
  let starIdx = -1
  let matchIdx = 0
  const pLen = pattern.length
  const vLen = value.length

  while (vIdx < vLen) {
    if (pIdx < pLen && pattern[pIdx] === '*') {
      starIdx = pIdx
      matchIdx = vIdx
      pIdx++
    }
    else if (pIdx < pLen && pattern[pIdx] === value[vIdx]) {
      pIdx++
      vIdx++
    }
    else if (starIdx !== -1) {
      pIdx = starIdx + 1
      matchIdx++
      vIdx = matchIdx
    }
    else {
      return false
    }
  }

  while (pIdx < pLen && pattern[pIdx] === '*')
    pIdx++

  return pIdx === pLen
}

function normalizeMimeShorthand(type: string): string {
  const lower = type.trim().toLowerCase()
  if (lower === 'json') return 'application/json'
  if (lower === 'html') return 'text/html'
  if (lower === 'xml') return 'application/xml'
  if (lower === 'text' || lower === 'txt') return 'text/plain'
  return lower
}

function fallbackVerifySignedUrl(urlStr: string, options?: { absolute?: boolean }): boolean {
  const secret = process.env.APP_KEY || process.env.STACKS_SIGNED_URL_SECRET
  if (!secret || secret.length < 16)
    return false
  let parsed: URL
  try {
    parsed = new URL(urlStr, process.env.APP_URL || 'https://localhost')
  }
  catch {
    return false
  }
  const sigs = parsed.searchParams.getAll('signature')
  if (sigs.length !== 1 || !sigs[0])
    return false
  const presented = sigs[0].toLowerCase()
  const expVals = parsed.searchParams.getAll('expires')
  if (expVals.length > 1) return false
  if (expVals.length === 1) {
    if (!/^\d+$/.test(expVals[0]!)) return false
    if (Date.now() / 1000 > Number.parseInt(expVals[0]!, 10)) return false
  }
  const stripped = new URL(parsed.toString())
  stripped.searchParams.delete('signature')
  stripped.searchParams.sort()
  const checkPayload = (payload: string) => {
    const expected = new Bun.CryptoHasher('sha256', secret).update(payload).digest('hex').toLowerCase()
    if (expected.length !== presented.length) return false
    let diff = 0
    for (let i = 0; i < expected.length; i++)
      diff |= expected.charCodeAt(i) ^ presented.charCodeAt(i)
    return diff === 0
  }
  if (options?.absolute === false)
    return checkPayload(`${stripped.pathname}${stripped.search}`)
  return checkPayload(stripped.toString())
}

const nativeRequestText = Request.prototype.text
const nativeRequestJson = Request.prototype.json
const nativeRequestBytes = Request.prototype.bytes
const nativeRequestArrayBuffer = Request.prototype.arrayBuffer
const nativeRequestBlob = Request.prototype.blob
const nativeRequestClone = Request.prototype.clone
let requestBodyEncoder: TextEncoder | undefined
let requestValidationModule: typeof import('@stacksjs/validation/request-validator') | undefined
let validationMessagesModule: typeof import('@stacksjs/validation/messages') | undefined

/** The custom-message helper, loaded the first time a field has a message object. */
function validationMessages(): typeof import('@stacksjs/validation/messages') {
  return validationMessagesModule ??= require('@stacksjs/validation/messages') as typeof import('@stacksjs/validation/messages')
}

let UploadedFileConstructor: typeof import('@stacksjs/storage/uploaded-file').UploadedFile | undefined
// Keep the module, not authorization decisions: gate definitions remain live.
let requestGateModule: typeof import('@stacksjs/auth/gate') | undefined

function createUploadedFile(file: File): UploadedFile {
  UploadedFileConstructor ??= (require('@stacksjs/storage/uploaded-file') as typeof import('@stacksjs/storage/uploaded-file')).UploadedFile
  return new UploadedFileConstructor(file)
}

// Shared implementations of the Laravel-style request helpers. Assigned onto
// each request by a single `Object.assign` (reference copy) instead of
// allocating ~25 fresh closures per request — all per-request state lives on
// the request object, so each method reads it through `this`. `ThisType`
// types `this` as the request inside every method.
const REQUEST_METHODS: Record<string, (...args: any[]) => any> & ThisType<EnhancedRequest> = {
  text() {
    return this._rawBody === undefined
      ? nativeRequestText.call(this)
      : Promise.resolve(this._rawBody)
  },
  json() {
    if (this._rawBody === undefined)
      return nativeRequestJson.call(this)
    try {
      return Promise.resolve(this._rawBody.length === 0 ? null : JSON.parse(this._rawBody))
    }
    catch (error) {
      return Promise.reject(error)
    }
  },
  bytes() {
    return this._rawBody === undefined
      ? nativeRequestBytes.call(this)
      : Promise.resolve((requestBodyEncoder ??= new TextEncoder()).encode(this._rawBody))
  },
  arrayBuffer() {
    if (this._rawBody === undefined)
      return nativeRequestArrayBuffer.call(this)
    const bytes = (requestBodyEncoder ??= new TextEncoder()).encode(this._rawBody)
    return Promise.resolve(bytes.buffer)
  },
  blob() {
    return this._rawBody === undefined
      ? nativeRequestBlob.call(this)
      : Promise.resolve(new Blob([this._rawBody], { type: this._rawBodyContentType }))
  },
  clone() {
    if (this._rawBody === undefined)
      return nativeRequestClone.call(this)
    return new Request(this.url, {
      method: this.method,
      headers: this.headers,
      body: this._rawBody,
    })
  },
  get(key: string, defaultValue?: any) {
    const input = getAllInputFor(this)
    const value = input[key]
    return value !== undefined ? value : defaultValue
  },
  input(key: string, defaultValue?: any) {
    const input = getAllInputFor(this)
    const value = input[key]
    return value !== undefined ? value : defaultValue
  },
  all() {
    return getAllInputFor(this)
  },
  only(keys: string[]) {
    const input = getAllInputFor(this)
    const result: Record<string, unknown> = {}
    for (const key of keys) {
      if (key in input)
        result[key] = input[key]
    }
    return result
  },
  except(keys: string[]) {
    const input = getAllInputFor(this)
    const result: Record<string, unknown> = { ...input }
    for (const key of keys) delete result[key]
    return result
  },
  has(key: string | string[]) {
    const input = getAllInputFor(this)
    if (Array.isArray(key))
      return key.every(k => k in input && input[k] !== undefined)
    return key in input && input[key] !== undefined
  },
  hasAny(keys: string[]) {
    const input = getAllInputFor(this)
    return keys.some(k => k in input && input[k] !== undefined)
  },
  filled(key: string | string[]) {
    const input = getAllInputFor(this)
    const isFilled = (k: string): boolean => {
      const value = input[k]
      return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)
    }
    if (Array.isArray(key))
      return key.every(isFilled)
    return isFilled(key)
  },
  missing(key: string | string[]) {
    const input = getAllInputFor(this)
    if (Array.isArray(key))
      return key.every(k => !(k in input) || input[k] === undefined)
    return !(key in input) || input[key] === undefined
  },
  merge(data: Record<string, unknown>) {
    Object.assign(getAllInputFor(this), data)
  },
  mergeIfMissing(data: Record<string, unknown>) {
    const input = getAllInputFor(this)
    for (const [k, v] of Object.entries(data)) {
      if (!(k in input) || input[k] === undefined)
        input[k] = v
    }
  },
  isNotFilled(key: string | string[]) {
    const input = getAllInputFor(this)
    const notFilled = (k: string): boolean => {
      const value = input[k]
      return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)
    }
    if (Array.isArray(key))
      return key.every(notFilled)
    return notFilled(key)
  },
  anyFilled(keys: string[]) {
    const input = getAllInputFor(this)
    return keys.some((k) => {
      const value = input[k]
      return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)
    })
  },
  whenMissing(key: string, callback: () => void, defaultCallback?: (value: unknown) => void) {
    const input = getAllInputFor(this)
    if (!(key in input) || input[key] === undefined)
      callback()
    else
      defaultCallback?.(input[key])
  },
  keys() {
    return Object.keys(getAllInputFor(this))
  },
  string(key: string, defaultValue: string = '') {
    const input = getAllInputFor(this)
    const value = input[key]
    return value !== undefined && value !== null ? String(value) : defaultValue
  },
  // Strict numeric parsing: `Number.parseInt('123abc')` returns 123 silently,
  // so we require the entire string to be a valid number — trailing garbage
  // falls through to `defaultValue`.
  integer(key: string, defaultValue: number = 0) {
    const input = getAllInputFor(this)
    const value = input[key]
    if (value === undefined || value === null || value === '')
      return defaultValue
    if (typeof value === 'number')
      return Number.isFinite(value) ? Math.trunc(value) : defaultValue
    const str = String(value).trim()
    if (!/^-?\d+$/.test(str))
      return defaultValue
    const parsed = Number.parseInt(str, 10)
    return Number.isFinite(parsed) ? parsed : defaultValue
  },
  float(key: string, defaultValue: number = 0) {
    const input = getAllInputFor(this)
    const value = input[key]
    if (value === undefined || value === null || value === '')
      return defaultValue
    if (typeof value === 'number')
      return Number.isFinite(value) ? value : defaultValue
    const str = String(value).trim()
    if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(str))
      return defaultValue
    const parsed = Number.parseFloat(str)
    return Number.isFinite(parsed) ? parsed : defaultValue
  },
  boolean(key: string, defaultValue: boolean = false) {
    const input = getAllInputFor(this)
    const value = input[key]
    if (value === undefined || value === null)
      return defaultValue
    if (typeof value === 'boolean')
      return value
    if (typeof value === 'number') {
      if (value === 1) return true
      if (value === 0) return false
      return defaultValue
    }
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase()
      if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes')
        return true
      if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no')
        return false
    }
    return defaultValue
  },
  array(key: string) {
    const input = getAllInputFor(this)
    const value = input[key]
    if (Array.isArray(value))
      return value
    return value !== undefined && value !== null ? [value] : []
  },
  date(key: string, format?: string) {
    const value = getAllInputFor(this)[key]
    if (value === undefined || value === null || value === '')
      return null
    if (value instanceof Date)
      return Number.isNaN(value.getTime()) ? null : value
    if (format && typeof value === 'string')
      return parseFormattedDate(value, format)
    const parsed = new Date(value as string | number | Date)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  },
  enum(key: string, enumType: Record<string, string | number>) {
    const value = getAllInputFor(this)[key]
    if (value === undefined || value === null)
      return null
    if (Object.values(enumType).includes(value as string | number))
      return value
    const enumKey = String(value)
    return enumKey in enumType ? enumType[enumKey] : null
  },
  collect(key: string) {
    const { collect } = require('@stacksjs/collections') as typeof import('@stacksjs/collections')
    const value = getAllInputFor(this)[key]
    if (Array.isArray(value))
      return collect(value)
    return collect(value === undefined || value === null ? [] : [value])
  },
  whenHas(key: string, callback: (value: unknown) => void, defaultCallback?: () => void) {
    const input = getAllInputFor(this)
    if (key in input && input[key] !== undefined)
      callback(input[key])
    else
      defaultCallback?.()
  },
  whenFilled(key: string, callback: (value: unknown) => void, defaultCallback?: () => void) {
    const input = getAllInputFor(this)
    const value = input[key]
    const filled = value !== undefined
      && value !== null
      && value !== ''
      && !(Array.isArray(value) && value.length === 0)
    if (filled)
      callback(value)
    else
      defaultCallback?.()
  },
  isValue(key: string, value: unknown) {
    return getAllInputFor(this)[key] === value
  },
  getJsonBody<T = Record<string, unknown>>(): T {
    if (this.jsonBody && typeof this.jsonBody === 'object' && !Array.isArray(this.jsonBody))
      return { ...(this.jsonBody as Record<string, unknown>) } as T
    return {} as T
  },
  async validate(rules?: Record<string, any>, messages: Record<string, string> = {}) {
    const selectedRules = rules ?? (this)._requestValidationRules
    if (!selectedRules || Object.keys(selectedRules).length === 0) {
      const input = getAllInputFor(this)
      ;(this)._validatedInput = input
      return input
    }

    const entries = Object.entries(selectedRules)
    let normalized: Record<string, any> = selectedRules
    for (let index = 0; index < entries.length; index++) {
      const [field, definition] = entries[index]!
      if (typeof definition === 'string') {
        throw new TypeError(`String validation rules are not supported for "${field}". Use schema validators.`)
      }

      if (definition && typeof definition === 'object' && 'rule' in definition) {
        const message = messages[field]
        if (message) {
          if (normalized === selectedRules) {
            normalized = {}
            for (let previousIndex = 0; previousIndex < index; previousIndex++) {
              const [previousField, previousDefinition] = entries[previousIndex]!
              normalized[previousField] = previousDefinition
            }
          }
          normalized[field] = { ...definition, message }
          continue
        }
      }

      if (normalized !== selectedRules)
        normalized[field] = definition
    }

    const { validate } = requestValidationModule ??= await import('@stacksjs/validation/request-validator')
    const validated = await validate(this, normalized)
    ;(this)._validatedInput = validated
    return validated
  },
  getValidated() {
    return (this)._validatedInput ?? {}
  },
  safe() {
    // The marker is `unknown` by design; this accessor is what gives the
    // validated payload a shape callers can read.
    const data = (this._validatedInput ?? {}) as Record<string, unknown>
    return {
      all: () => ({ ...data }),
      get: (key: string, defaultValue?: any) => key in data ? data[key] : defaultValue,
      only: (keys: string[]) => Object.fromEntries(keys.filter(key => key in data).map(key => [key, data[key]])),
      except: (keys: string[]) => Object.fromEntries(Object.entries(data).filter(([key]) => !keys.includes(key))),
    }
  },
  old(key: string, defaultValue?: unknown) {
    if (this._oldInput === undefined) {
      const fromCookie = readOldInputFromCookie(this)
      if (fromCookie)
        this._oldInput = fromCookie
    }
    const oldInput = (this)._oldInput as Record<string, unknown> | undefined
    return oldInput?.[key] ?? defaultValue
  },
  flashInput(keys?: string[]) {
    flashInputFor(this, keys)
  },
  flashInputOnly(keys: string[]) {
    flashInputFor(this, keys)
  },
  flashInputExcept(keys: string[]) {
    const input = getAllInputFor(this)
    const snapshot = Object.fromEntries(
      Object.entries(input).filter(([key]) => !keys.includes(key)),
    )
    ;(this)._oldInput = snapshot
    ;(this)._pendingFlashInput = snapshot
  },
  ajax() {
    return (this.headers.get('x-requested-with') ?? '').toLowerCase() === 'xmlhttprequest'
  },
  wantsJson() {
    const accept = (this.headers.get('accept') ?? '').toLowerCase()
    return accept.includes('application/json') || accept.includes('+json')
  },
  expectsJson() {
    const isAjax = (this.headers.get('x-requested-with') ?? '').toLowerCase() === 'xmlhttprequest'
    const isPjax = this.headers.get('x-pjax') === 'true'
    const accept = (this.headers.get('accept') ?? '').toLowerCase()
    const acceptsAny = !accept || accept.includes('*/*')
    return (isAjax && !isPjax && acceptsAny) || accept.includes('application/json') || accept.includes('+json')
  },
  accepts(contentTypes: string | string[]) {
    const acceptHeader = (this.headers.get('accept') ?? '').trim().toLowerCase()
    if (!acceptHeader || acceptHeader === '*/*')
      return true
    const offered = acceptHeader
      .split(',')
      .map(part => part.split(';')[0]!.trim())
      .filter(Boolean)
    const candidates = (Array.isArray(contentTypes) ? contentTypes : [contentTypes]).map(normalizeMimeShorthand)
    return candidates.some((candidate) => {
      const [candType] = candidate.split('/')
      return offered.some(entry =>
        entry === '*/*'
        || entry === candidate
        || (candType && entry === `${candType}/*`),
      )
    })
  },
  is(...patterns: string[]) {
    let pathname = '/'
    try {
      pathname = new URL(this.url).pathname
    }
    catch {
      pathname = this.url
    }
    const cleanPath = pathname.replace(/^\/+/, '')
    return patterns.some((pattern) => {
      const cleanPattern = pattern.replace(/^\/+/, '')
      return wildcardMatch(cleanPattern, cleanPath) || wildcardMatch(pattern, pathname)
    })
  },
  routeIs(...patterns: string[]) {
    const currentName = this._routeName
    if (!currentName)
      return false
    return patterns.some(pattern => wildcardMatch(pattern, currentName))
  },
  fullUrlWithQuery(query: Record<string, unknown>) {
    const parsed = new URL(this.url)
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) {
        parsed.searchParams.delete(k)
      }
      else if (Array.isArray(v)) {
        parsed.searchParams.delete(k)
        for (const item of v)
          parsed.searchParams.append(k, String(item))
      }
      else {
        parsed.searchParams.set(k, String(v))
      }
    }
    return parsed.toString()
  },
  fullUrlWithoutQuery(keys: string | string[]) {
    const parsed = new URL(this.url)
    for (const key of Array.isArray(keys) ? keys : [keys])
      parsed.searchParams.delete(key)
    return parsed.toString()
  },
  hasValidSignature(options?: { absolute?: boolean }) {
    const verifier = (globalThis as Record<symbol, unknown>)[Symbol.for('stacks.router.verifySignedUrl')] as
      | ((input: string | URL, opts?: { absolute?: boolean }) => { valid: boolean })
      | undefined
    if (typeof verifier === 'function')
      return verifier(this.url, options).valid
    return fallbackVerifySignedUrl(this.url, options)
  },
  // File handling — returns UploadedFile with store/storeAs methods.
  file(key: string) {
    const files = this.files as Record<string, File | File[]> | undefined
    if (!files || !Object.hasOwn(files, key))
      return null
    const file = files[key]
    if (!file)
      return null
    const rawFile = Array.isArray(file) ? file[0] : file
    return rawFile ? createUploadedFile(rawFile) : null
  },
  getFiles(key: string) {
    const files = this.files as Record<string, File | File[]> | undefined
    if (!files || !Object.hasOwn(files, key))
      return []
    const file = files[key]
    if (!file)
      return []
    const fileArray = Array.isArray(file) ? file : [file]
    return fileArray.map(createUploadedFile)
  },
  hasFile(key: string) {
    const files = this.files as Record<string, File | File[]> | undefined
    return !!files && Object.hasOwn(files, key) && files[key] !== undefined
  },
  allFiles() {
    const files = (this.files || {}) as Record<string, File | File[]>
    const result: Record<string, UploadedFile | UploadedFile[]> = {}
    for (const [key, value] of Object.entries(files)) {
      if (Array.isArray(value))
        result[key] = value.map(f => createUploadedFile(f as File))
      else
        result[key] = createUploadedFile(value as File)
    }
    return result
  },
  getParams() {
    return { ...this.params }
  },
  isEmpty() {
    return Object.keys(getAllInputFor(this)).length === 0
  },
  browser() {
    return this.headers.get('sec-ch-ua') || this.headers.get('user-agent')
  },
  ipForRateLimit() {
    const ip = (this).ip
    if (typeof ip === 'function')
      return ip.call(this) || null
    return typeof ip === 'string' && ip ? ip : null
  },
  getMethod() {
    return this.method.toUpperCase()
  },
  // Auth — returns the authenticated user/token set by middleware.
  async user() {
    return this._authenticatedUser
  },
  async userToken() {
    return this._currentAccessToken
  },
  // Strict: a missing token, a token without a `scopes` array, or a
  // non-string ability all fail closed.
  async tokenCan(ability: string) {
    if (typeof ability !== 'string' || ability.length === 0)
      return false
    const token = this._currentAccessToken
    if (!token || typeof token !== 'object')
      return false

    // `scopes`, which every token row carries. The Auth middleware stamps a
    // `PersonalAccessToken`, whose `abilities` copy them; `currentAccessToken()`
    // in `@stacksjs/auth` stamps the plain row, which has no `abilities`.
    const abilities: unknown = token.scopes

    if (!Array.isArray(abilities))
      return false
    if (abilities.includes('*'))
      return true
    return abilities.includes(ability)
  },
  async tokenCant(ability: string) {
    return !(await this.tokenCan!(ability))
  },
  // Gate / Policy macros (stacksjs/stacks#1874 F-9). Load the gate entrypoint
  // on first use; resolve the user from `_authenticatedUser`,
  // passing `null` when missing so public-read policies still get a chance.
  async can(ability: string, ...args: unknown[]) {
    if (typeof ability !== 'string' || ability.length === 0)
      return false
    const { Gate } = requestGateModule ??= await import('@stacksjs/auth/gate')
    return Gate.allows(ability, this._authenticatedUser ?? null, ...args)
  },
  async cannot(ability: string, ...args: unknown[]) {
    return !(await this.can!(ability, ...args))
  },
  // Throw-on-deny variant (Laravel's `$this->authorize(...)`). Throws
  // AuthorizationException (403) on deny.
  async authorize(ability: string, ...args: unknown[]) {
    const { Gate } = requestGateModule ??= await import('@stacksjs/auth/gate')
    await Gate.authorize(ability, this._authenticatedUser ?? null, ...args)
  },
  // Retrieve a route-model-bound instance by parameter name.
  getModel<T = unknown>(name: string): T | undefined {
    return this.boundModels?.[name] as T | undefined
  },
}

const stacksRequestPrototypes = new WeakMap<object, object>()
const STACKS_REQUEST_ENHANCED = Symbol.for('stacks.router.requestEnhanced')

/**
 * Let bun-router install its macros and the Stacks helpers as one cached
 * prototype. The first request for a base prototype discovers the combined
 * shape through the normal paths; later requests attach that finished shape
 * directly, avoiding a second `Object.setPrototypeOf` on every dispatch.
 */
function fuseRequestEnhancements(router: Router, initializeRequestIds = true): void {
  const original = router.enhanceRequest.bind(router)
  const combinedPrototypes = new WeakMap<object, object>()

  router.enhanceRequest = (request: Request, params: Record<string, string> = {}): EnhancedRequest => {
    const basePrototype = Object.getPrototypeOf(request) as object
    const combined = combinedPrototypes.get(basePrototype)
    if (combined) {
      const enhanced = request as EnhancedRequest
      if (enhanced.params !== params) {
        if ('params' in request) {
          Object.defineProperty(enhanced, 'params', {
            value: params,
            writable: true,
            configurable: true,
            enumerable: false,
          })
        }
        else {
          enhanced.params = params
        }
      }
      Object.setPrototypeOf(enhanced, combined)
      if (initializeRequestIds && !enhanced._requestId)
        enhanced._requestId = incomingRequestId(enhanced) ?? generateRequestId()
      return enhanced
    }

    const enhanced = enhanceRequest(original(request, params), initializeRequestIds)
    combinedPrototypes.set(basePrototype, Object.getPrototypeOf(enhanced) as object)
    return enhanced
  }
}

// Decorate the incoming request with the helpers the framework's middleware
// and actions assume are always available. Names follow Laravel's convention
// because that's the API surface Stacks userland expects.
/**
 * Put a CSRF token where a server-rendered page can find it.
 *
 * The router seeds the cookie on the way *out*, which is fine for a
 * single-page app - it reads the cookie on its next request and echoes the
 * header. It is too late for a page that renders forms, because the page is
 * what has to embed the token and, on a visitor's very first request, it
 * renders before any cookie exists. Their first submit then fails CSRF, which
 * is the submit most likely to belong to somebody trying the product out.
 *
 * So a token is created here and appended to the request's own `cookie`
 * header, which is where a template reads cookies from. It is also recorded on
 * the request so the response seeding reuses this exact value: two independent
 * `randomBytes` calls would embed one token in the page and store a different
 * one in the browser, which fails in a way that looks identical to no token at
 * all.
 *
 * Safe methods only, and only when the request carries no token already.
 * Anything else is somebody's live session and must not have its token
 * rotated mid-flight.
 */
/**
 * The CSRF middleware module, resolved once.
 *
 * It used to be a `await import()` on the request path - three of them per GET,
 * counting the two response-side seedings - and while the module cache makes
 * the second import cheap, the promise, the property lookups and the
 * `resolveDefaultsPath` stat in front of it were all being paid per request for
 * a module whose identity is fixed at boot.
 *
 * Three states, and the distinction matters: `undefined` means nobody has
 * looked yet, `null` means this project ships no CSRF middleware and never
 * will, and a module means the fast path is available synchronously. Only the
 * first request through here awaits anything.
 */
interface CsrfModule {
  generateCsrfToken: () => string
  CSRF_COOKIE_NAME: string
  csrfCookieToken: (req: Request) => string
  createCsrfCookie?: (req: Request, token?: string) => string
  seedCsrfCookieIfMissing: (req: Request, res: Response, token?: string, responseHasNoCookies?: boolean) => Response
}

const BUILTIN_CSRF_MODULE: CsrfModule = {
  generateCsrfToken,
  CSRF_COOKIE_NAME,
  csrfCookieToken,
  createCsrfCookie,
  seedCsrfCookieIfMissing,
}

function loadCsrfModule(): CsrfModule | null | Promise<CsrfModule | null> {
  return BUILTIN_CSRF_MODULE
}

/** Test / hot-reload seam: kept for compatibility with callers that reset middleware caches. */
export function clearCsrfModuleCache(): void {
  // Built-in CSRF helpers are statically bound from `./csrf`; nothing to clear.
}

function applyCsrfRenderToken(req: Request & { _csrfToken?: string }, cookieHeader: string, mod: CsrfModule): void {
  const token = mod.generateCsrfToken()
  req._csrfToken = token

  // Headers on an incoming Request are immutable in some runtimes, so a
  // failure here is not fatal: the response still seeds the cookie and the
  // next page load carries it. It only costs the very first submit.
  try {
    const merged = cookieHeader
      ? `${cookieHeader}; ${mod.CSRF_COOKIE_NAME}=${token}`
      : `${mod.CSRF_COOKIE_NAME}=${token}`
    req.headers.set('cookie', merged)
  }
  catch {
    // Immutable headers; the response seeding below still applies.
  }
}

/** Only browser-shaped safe requests need a token before their handler renders. */
function requestMayRenderHtml(req: Request): boolean {
  const accept = req.headers.get('accept')
  return accept?.includes('text/html') === true
    || req.headers.get('sec-fetch-dest') === 'document'
}

/**
 * Whether the jar holds a cookie called exactly `name`.
 *
 * Found by its name at the start of the header or after a `;` (and any
 * spaces), never anywhere inside another cookie's name.
 */
const CSRF_COOKIE_NEEDLE = 'X-CSRF-Token='
const LEGACY_CSRF_COOKIE_NEEDLE = 'csrf-token='

function cookieHeaderHasNeedle(cookieHeader: string, needle: string): boolean {
  let at = cookieHeader.indexOf(needle)
  while (at !== -1) {
    let before = at - 1
    while (before >= 0 && cookieHeader.charCodeAt(before) === 32)
      before--
    if (before < 0 || cookieHeader.charCodeAt(before) === 59)
      return true
    at = cookieHeader.indexOf(needle, at + 1)
  }
  return false
}

/**
 * Whether the request already carries the CSRF cookie, by its exact name.
 *
 * This was a substring test, so any cookie whose name ENDED in `csrf-token`
 * counted - NextAuth's `next-auth.csrf-token`, which a developer running both
 * on localhost carries everywhere, since cookies are not port-scoped. The
 * router then never set the real cookie, the token read back empty, and every
 * form post failed with 403.
 */
function hasCsrfCookie(cookieHeader: string): boolean {
  if (cookieHeader.length === 0)
    return false
  if (cookieHeader.startsWith(CSRF_COOKIE_NEEDLE))
    return true
  return cookieHeaderHasNeedle(cookieHeader, CSRF_COOKIE_NEEDLE)
    || cookieHeaderHasNeedle(cookieHeader, LEGACY_CSRF_COOKIE_NEEDLE)
}

/**
 * Returns a promise ONLY when it has to wait for the module's first load.
 * Every other call - the overwhelming majority - finishes synchronously, so
 * callers write `const seeding = seedCsrfTokenForRender(req); if (seeding) await seeding`
 * and a request that has nothing to seed never allocates a promise at all.
 */
function seedCsrfTokenForRender(req: Request & { _csrfToken?: string }, cookieHeader = req.headers?.get?.('cookie') ?? ''): void | Promise<void> {
  const mod = loadCsrfModule()
  if (mod === null)
    return
  if (mod instanceof Promise) {
    return mod.then((resolved) => {
      if (!resolved)
        return
      if (hasCsrfCookie(cookieHeader)) {
        req._csrfToken = resolved.csrfCookieToken(req) || undefined
        return
      }
      applyCsrfRenderToken(req, cookieHeader, resolved)
    })
  }

  if (hasCsrfCookie(cookieHeader)) {
    req._csrfToken = mod.csrfCookieToken(req) || undefined
    return
  }
  applyCsrfRenderToken(req, cookieHeader, mod)
}

export function enhanceRequest(req: EnhancedRequest, initializeRequestId = true): EnhancedRequest {
  /*
   * Params arrive decoded. This used to decode them here, because the router
   * handed back the raw path segment - so `/users/{name}` given `caf%C3%A9`
   * reached a handler as `caf%C3%A9` unless something in between fixed it.
   *
   * bun-router 0.1.6 decodes at the two places it assigns a path param, which
   * is where it belongs: every consumer gets it, not just the ones that
   * remembered. Keeping this layer as well would mean decoding TWICE, and
   * `%2520` arriving as a space - a double decode is how a filter that rejects
   * `../` gets walked past. So the correct amount of work here is none.
   */
  const routeParams: Record<string, string> = req.params ?? {}

  req.params = routeParams

  /*
   * Every request gets an id.
   *
   * The router already echoed `X-Request-ID`, stitched it into JSON error
   * bodies, and used it as the implicit trace for downstream work - all of it
   * guarded on `_requestId` being set, and **nothing ever set it.** A complete
   * read path with no writer: the header never appeared, error bodies carried
   * no id, and every queued job logged under an id of its own.
   *
   * An inbound value is honoured, because correlating a request across a proxy
   * and two services is the entire point of having one. It is bounded and
   * filtered first: this string goes into log lines, and an unbounded one from
   * a stranger is log injection with extra steps.
   */
  if (initializeRequestId && !req._requestId)
    req._requestId = incomingRequestId(req) ?? generateRequestId()

  if ((req as unknown as Record<symbol, unknown>)[STACKS_REQUEST_ENHANCED] === true)
    return req

  applyRequestEnhancements(req as unknown as Request, routeParams)

  /*
   * `query` comes from the router (bun-router 0.1.7), as a lazy accessor that
   * parses on first access and caches - so a request that never reads it still
   * costs nothing, which is what the fallback that used to live here was for.
   *
   * Keeping the fallback would be worse than redundant. It built a
   * `Record<string, string>` where a repeated key kept only the LAST value,
   * while the router collects `?a=1&a=2` into `['1', '2']` as the declared type
   * has always promised - so the shape of `req.query` would have depended on
   * which layer happened to fill it in.
   */

  // Put the shared Laravel-style helpers on one derived prototype instead of
  // copying every method onto every request. Keep bun-router's own shared
  // prototype untouched so code using it directly does not gain Stacks APIs.
  const routerPrototype = Object.getPrototypeOf(req) as object
  let stacksPrototype = stacksRequestPrototypes.get(routerPrototype)
  if (!stacksPrototype) {
    stacksPrototype = Object.assign(Object.create(routerPrototype) as object, REQUEST_METHODS)
    Object.defineProperty(stacksPrototype, STACKS_REQUEST_ENHANCED, { value: true })
    stacksRequestPrototypes.set(routerPrototype, stacksPrototype)
  }
  Object.setPrototypeOf(req, stacksPrototype)

  return req
}

/**
 * A request id supplied by the caller, if it is one we are willing to repeat.
 *
 * Accepted so a trace survives a proxy or a sibling service. Constrained
 * because it is written into logs verbatim: 8 to 200 characters of the
 * alphabet ids actually use. Anything else is ignored rather than rejected -
 * refusing a request over a malformed diagnostic header would turn a header
 * nobody needs into an outage.
 */
/**
 * Put the router's `Server-Timing` entries (`total`, per-middleware) on a
 * response, keeping the ones the handler set. A handler that reports its own
 * stages (a search pipeline's parse, query, rank) is saying the most useful
 * thing about where its time went; replacing the header threw that away.
 * The router's entries come first, so `total` reads first in a browser's
 * timing panel.
 */
export function mergeServerTiming(headers: Headers, routerTiming: string): void {
  const own = headers.get('Server-Timing')?.trim()
  headers.set('Server-Timing', own ? `${routerTiming}, ${own}` : routerTiming)
}

const INVALID_REQUEST_ID_CHARACTER = /[^\w.:-]/

function incomingRequestId(req: EnhancedRequest): string | undefined {
  const headers = req.headers
  if (!headers)
    return undefined
  let raw: string | null
  try {
    raw = headers.get('x-request-id')
  }
  catch {
    return undefined
  }
  if (!raw)
    return undefined
  const supplied = raw.trim()
  if (supplied.length >= 8 && supplied.length <= 200 && !INVALID_REQUEST_ID_CHARACTER.test(supplied))
    return supplied
  return undefined
}

// A random process prefix plus a monotonic sequence is globally unique for
// request-correlation purposes without asking the system RNG for every request.
// Index the low base36 digit directly: only the block counter needs
// number-to-string conversion, once per 36 requests instead of once per
// request. The block's
// safe integer range still lasts for thousands of years at current throughput.
const REQUEST_ID_DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz'
const REQUEST_ID_SUFFIX_COUNT = 36
function createRequestIdGenerator(): () => string {
  const prefix = crypto.randomUUID().replaceAll('-', '').slice(0, 16)
  let block = 0
  let suffix = 0
  let blockPrefix = `${prefix}-0`

  return () => {
    suffix++
    if (suffix === REQUEST_ID_SUFFIX_COUNT) {
      suffix = 0
      blockPrefix = `${prefix}-${(++block).toString(36)}`
    }
    return blockPrefix + REQUEST_ID_DIGITS[suffix]
  }
}

let generateRequestId = (): string => {
  generateRequestId = createRequestIdGenerator()
  return generateRequestId()
}

/** The `{ field: messages[] }` map a validation error carries, if it carries one. */
function validationFieldErrors(error: unknown): Record<string, string[]> | undefined {
  const errors = ((error as { details?: unknown })?.details as { errors?: unknown } | undefined)?.errors
  if (!errors || typeof errors !== 'object' || Array.isArray(errors))
    return undefined
  const entries = Object.entries(errors as Record<string, unknown>)
  if (entries.length === 0 || !entries.every(([, messages]) => Array.isArray(messages) && messages.every(m => typeof m === 'string')))
    return undefined
  return errors as Record<string, string[]>
}

/** Share action error status validation and redaction with inline handlers. */
function createHandlerErrorResponse(error: unknown, req: EnhancedRequest, handlerPath: string, router?: Router): Promise<Response> {
  // Explicit bun-router error handlers own the response. Let the dispatcher
  // invoke them, as it did before inline errors gained a framework default.
  if ((router as unknown as NativeRouterInternals | undefined)?.errorHandler)
    return Promise.reject(error)
  // 4xx stays out of the error stream; unexpected errors retain their stack.
  report(error, { label: `[Router] ${handlerPath}` })
  const rawStatus = (error as { statusCode?: unknown, status?: unknown })?.statusCode
    ?? (error as { status?: unknown })?.status
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600
    ? rawStatus
    : undefined
  // `request.validate()` inside a handler throws its field map on the error.
  // Answer the way a `validations:` block does, so the caller reads `errors`
  // either way: the generic path nested it under `details` in production and
  // dropped it in development (stacksjs/stacks#3012).
  const fieldErrors = status === 422 ? validationFieldErrors(error) : undefined
  if (fieldErrors)
    return Promise.resolve(validationRefusal(req, fieldErrors))
  return createErrorResponse(
    error instanceof Error ? error : new Error(String(error)),
    req,
    { handlerPath, status },
  )
}

function wrapHandler(handler: StacksHandler, skipParsing = false, handlerKey = ''): RouteHandlerFn {
  // An action handed over directly is already resolved; there is nothing to
  // import and nothing to wait for.
  if (isRouterAction(handler))
    return wrapAction(handler, handlerKey)

  if (typeof handler === 'string') {
    const handlerPath = handler // capture for error messages
    return async (req: EnhancedRequest) => {
      try {
        // Skip parsing if already done (e.g., by createMiddlewareHandler)
        if (!skipParsing) {
          // Parse JSON body BEFORE enhancing with Laravel methods
          await parseRequestBody(req)

          // Enhance request with Laravel-style methods
          req = enhanceRequest(req)
        }

        const pending = resolveStringHandler(handlerPath)
        const resolvedHandler = pending instanceof Promise ? await pending : pending
        // Must await to catch async errors in try-catch
        return await resolvedHandler(req)
      }
      catch (error) {
        return await createHandlerErrorResponse(error, req, handlerPath)
      }
    }
  }
  // Inline function handler. Route the return value through
  // `formatResult` so a `() => 'ok'` handler gets the same JSON-first
  // negotiation as a string-resolved action — same null → 204, same
  // primitive → JSON-encoded scalar, same Response passthrough.
  // Without this wrapper, function handlers would return strings to
  // bun-router and end up as `text/plain` regardless of the client.
  const fn = handler as InlineRouteHandler
  return (req: EnhancedRequest) => {
    const result = fn(req)
    if (result instanceof Promise)
      return result.then(value => formatResult(value, req))
    return formatResult(result, req)
  }
}

/**
 * Add one form field to the parsed body. A key sent more than once - a
 * multi-select, a set of checkboxes, `tags=a&tags=b` - becomes an array of
 * every value, as the same keys in a query string do. It was assigned, so
 * only the last value survived and the rest were dropped without a word.
 */
function addFormValue(body: Record<string, unknown>, key: string, value: unknown): void {
  if (!Object.hasOwn(body, key))
    body[key] = value
  else if (Array.isArray(body[key]))
    (body[key] as unknown[]).push(value)
  else
    body[key] = [body[key], value]
}

const DEFAULT_MAX_TEXT_BODY_BYTES = 10 * 1024 * 1024 // 10 MiB
const DEFAULT_MAX_MULTIPART_BODY_BYTES = 50 * 1024 * 1024 // 50 MiB
const UTF8_DECODER = new TextDecoder()

let cachedConfiguredMaxBodyBytes: number | null | undefined

function setRuntimeMaxRequestBodySize(value: unknown): void {
  const limit = Number(value)
  cachedConfiguredMaxBodyBytes = Number.isSafeInteger(limit) && limit > 0 ? limit : null
}

function resolveMaxRequestBodyBytesSync(routeMaxBodySize?: number, isMultipart = false): number {
  if (typeof routeMaxBodySize === 'number' && Number.isSafeInteger(routeMaxBodySize) && routeMaxBodySize > 0)
    return routeMaxBodySize

  if (cachedConfiguredMaxBodyBytes === undefined) {
    const envLimit = Number(process.env.MAX_REQUEST_BODY_SIZE)
    if (Number.isSafeInteger(envLimit) && envLimit > 0) {
      cachedConfiguredMaxBodyBytes = envLimit
    }
    else {
      const overrides = (globalThis as Record<symbol, unknown>)[Symbol.for('@stacksjs/config:overrides')] as
        { server?: { maxRequestBodySize?: unknown } } | undefined
      const cfgLimit = Number(overrides?.server?.maxRequestBodySize)
      cachedConfiguredMaxBodyBytes = Number.isSafeInteger(cfgLimit) && cfgLimit > 0 ? cfgLimit : null
    }
  }

  return cachedConfiguredMaxBodyBytes ?? (isMultipart ? DEFAULT_MAX_MULTIPART_BODY_BYTES : DEFAULT_MAX_TEXT_BODY_BYTES)
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declaredLength = request.headers.get('content-length')
  if (declaredLength) {
    const parsedLength = Number(declaredLength)
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      const { HttpError } = routerHttpErrorModule ??= await import('@stacksjs/error-handling/http-error')
      throw new HttpError(413, 'Payload Too Large')
    }
  }

  const stream = request.body
  if (!stream || typeof stream.getReader !== 'function') {
    const buf = new Uint8Array(await request.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      const { HttpError } = routerHttpErrorModule ??= await import('@stacksjs/error-handling/http-error')
      throw new HttpError(413, 'Payload Too Large')
    }
    return buf
  }

  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        const { HttpError } = routerHttpErrorModule ??= await import('@stacksjs/error-handling/http-error')
        throw new HttpError(413, 'Payload Too Large')
      }
      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]!
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

async function readBoundedTextBody(request: Request, maxBytes = DEFAULT_MAX_TEXT_BODY_BYTES): Promise<string> {
  const bytes = await readBoundedBytes(request, maxBytes)
  if (bytes.byteLength === 0) return ''
  return UTF8_DECODER.decode(bytes)
}

/**
 * Parse request body and attach to request object
 */
async function parseRequestBody(req: EnhancedRequest, routeMaxBodySize?: number): Promise<void> {
  // Skip if body was already parsed (avoid double-parsing)
  if (req._bodyParsed) return
  ;req._bodyParsed = true

  const contentType = req.headers.get('content-type') || ''
  const isExactJson = contentType === 'application/json'
  const isJson = isExactJson || JSON_CONTENT_TYPE.test(contentType)
  // Media types are case-insensitive: `Application/X-WWW-Form-Urlencoded` is
  // a form. Only lowercase when not already matched as exact `application/json`.
  const mediaType = isJson ? '' : contentType.toLowerCase()
  const isMultipart = !isJson && mediaType.includes('multipart/form-data')
  const maxBytes = resolveMaxRequestBodyBytesSync(routeMaxBodySize, isMultipart)

  try {
    // Reject any request whose declared Content-Length exceeds the cap early.
    const declaredLength = req.headers.get('content-length')
    let safeKnownLength = false
    if (declaredLength !== null) {
      const parsedLength = Number(declaredLength)
      if (Number.isFinite(parsedLength)) {
        if (parsedLength > maxBytes) {
          const { HttpError } = routerHttpErrorModule ??= await import('@stacksjs/error-handling/http-error')
          throw new HttpError(413, 'Payload Too Large')
        }
        safeKnownLength = Number.isSafeInteger(parsedLength) && parsedLength >= 0
      }
    }

    if (isJson) {
      // When Content-Length is known and within cap, Bun's native `req.text()`
      // avoids allocating a JS ReadableStream + reader + TextDecoder per request.
      // Still verify actual byte length afterward to guard synthetic Request objects
      // whose header may disagree with the body.
      let raw: string
      if (safeKnownLength) {
        raw = await (req as unknown as Request).text()
        if (raw.length > maxBytes || (raw.length * 3 > maxBytes && Buffer.byteLength(raw) > maxBytes)) {
          const { HttpError } = routerHttpErrorModule ??= await import('@stacksjs/error-handling/http-error')
          throw new HttpError(413, 'Payload Too Large')
        }
      }
      else {
        raw = await readBoundedTextBody(req as unknown as Request, maxBytes)
      }
      ;req._rawBody = raw
      ;req._rawBodyContentType = contentType
      if (raw.length === 0) {
        ;req.jsonBody = {}
      }
      else {
        try {
          const body = JSON.parse(raw)
          ;req.jsonBody = body && typeof body === 'object' ? body : {}
        }
        catch (parseErr) {
          const message = parseErr instanceof Error ? parseErr.message : 'Invalid JSON'
          const { HttpError } = routerHttpErrorModule ??= await import('@stacksjs/error-handling/http-error')
          throw new HttpError(400, `Invalid JSON body: ${message}`)
        }
      }
    }
    else if (mediaType.includes('application/x-www-form-urlencoded')) {
      // Read a clone, so the request keeps its body. Handlers that own a form
      // protocol read the wire body again after this: the OAuth token,
      // introspection and revocation endpoints through `rawBody()`, the
      // consent endpoint through `readTextBody(request)`, and form-encoded
      // webhooks whose signature covers the raw body. Reading the request
      // itself left all of them an empty body. A form is small and capped by
      // `maxBytes`, so the second copy costs little.
      const text = await readBoundedTextBody(req.clone(), maxBytes)
      const params = new URLSearchParams(text)
      const formBody = Object.create(null) as NonNullable<EnhancedRequest['formBody']>
      params.forEach((value, key) => {
        addFormValue(formBody, key, value)
      })
      ;req.formBody = formBody
    }
    else if (mediaType.includes('multipart/form-data')) {
      // Read directly from req without req.clone() or bytes.slice().buffer to avoid 4x memory amplification on uploads.
      const bytes = await readBoundedBytes(req as unknown as Request, maxBytes)
      let formData: FormData
      try {
        const boundedReq = new Request(req.url, {
          method: req.method,
          headers: req.headers,
          body: bytes as unknown as BodyInit,
        })
        formData = await boundedReq.formData()
      }
      catch (parseErr) {
        const message = parseErr instanceof Error ? parseErr.message : 'Invalid multipart body'
        const { HttpError } = routerHttpErrorModule ??= await import('@stacksjs/error-handling/http-error')
        throw new HttpError(400, `Invalid multipart body: ${message}`)
      }
      const formBody: Record<string, unknown> = Object.create(null)
      const files: Record<string, File | File[]> = Object.create(null)
      const MAX_MULTIPART_PARTS = 1000
      let partCount = 0

      formData.forEach((value, key) => {
        partCount++
        if (partCount > MAX_MULTIPART_PARTS)
          return
        if (value instanceof File) {
          if (Object.hasOwn(files, key) && files[key]) {
            if (Array.isArray(files[key])) {
              (files[key] as File[]).push(value)
            }
            else {
              files[key] = [files[key] as File, value]
            }
          }
          else {
            files[key] = value
          }
        }
        else {
          addFormValue(formBody, key, value)
        }
      })

      if (partCount > MAX_MULTIPART_PARTS) {
        const { HttpError } = routerHttpErrorModule ??= await import('@stacksjs/error-handling/http-error')
        throw new HttpError(413, `Multipart form exceeds maximum of ${MAX_MULTIPART_PARTS} parts`)
      }

      Reflect.set(req, 'formBody', formBody)
      Reflect.set(req, 'files', files)
    }
    else if (routeMaxBodySize !== undefined && req.body !== null) {
      // Enforce explicit `.maxBodySize()` even for text/plain or binary payloads
      await readBoundedBytes(req.clone(), maxBytes)
    }
  }
  catch (e) {
    // HttpError thrown by the malformed-JSON path is an intentional
    // signal — let it propagate so the handler wrapper can turn it
    // into a 400 response. Everything else is best-effort body
    // parsing (e.g. multipart with weird shape) where falling
    // through to a `{}` body keeps the request alive for the
    // action / validator to surface a clearer error.
    const status = (e as { status?: number, statusCode?: number })?.status
      ?? (e as { status?: number, statusCode?: number })?.statusCode
    if (typeof status === 'number') throw e
    log.debug('[stacks-router] Body parsing failed:', e)
  }
}

let signedStorageModule: typeof import('@stacksjs/storage') | undefined

/** Whether a response of this type can run script when a browser renders it. */
function isActiveContentType(contentType: string): boolean {
  const type = contentType.split(';')[0]!.trim().toLowerCase()
  return type === 'text/html'
    || type === 'application/xhtml+xml'
    || type === 'image/svg+xml'
    || type === 'text/xml'
    || type === 'application/xml'
    || type.endsWith('+xml')
    || type === 'text/javascript'
    || type === 'application/javascript'
    || type === 'application/ecmascript'
}

/** `attachment`, naming the file as stored (RFC 6266, with a UTF-8 form). */
function attachmentDisposition(path: string): string {
  const name = path.split('/').pop() || 'download'
  const ascii = name.replace(/[^\x20-\x7E]|["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

/**
 * Answer a CORS preflight for a path with no OPTIONS route of its own with the
 * app's `config/cors.ts` policy - the Cors middleware's own preflight.
 *
 * bun-router answered these itself, reflecting any Origin with
 * `Access-Control-Allow-Credentials: true` whatever the app configured, and
 * the Cors middleware never ran because there was no route: a browser would
 * send credentialed requests from any site. A policy that cannot be loaded
 * answers with no CORS headers, which the browser treats as a refusal.
 */
type CorsPreflightModule = {
  buildPreflightResponse: (request: Request, cfg: unknown) => Response
  getResolvedCorsConfig: () => unknown
}
let cachedCorsPreflightModule: CorsPreflightModule | null = null

async function answerPreflight(req: Request): Promise<Response> {
  try {
    const cors = cachedCorsPreflightModule ??= await import(resolveDefaultsPath('app/Middleware/Cors.ts')) as CorsPreflightModule
    return cors.buildPreflightResponse(req, cors.getResolvedCorsConfig())
  }
  catch (error) {
    log.warn('[router] CORS preflight could not load the CORS policy; answering without CORS headers', { error })
    return new Response(null, { status: 204 })
  }
}

type ScopeRunner = <T>(fn: () => T) => T
type AsyncScopeRunner = <T>(fn: () => T | Promise<T>) => Promise<T>

interface PulseRequestRecorderLike {
  readonly enabled?: boolean
  isEnabled?: () => boolean
  recordRequest?: (input: { method: string, path: string, status: number, durationMs: number, userId?: string | number }) => void
  recordException?: (input: { name: string, message: string, file?: string, line?: number }) => void
}

const DB_SLOW_QUERY_REGISTRY_KEY = Symbol.for('stacks.database.slowQueryRegistry')

let resolvedCacheMemoRunner: ScopeRunner | null | undefined
let pendingCacheMemoRunner: Promise<ScopeRunner | null> | undefined
let resolvedFeatureCacheRunner: ScopeRunner | null | undefined
let pendingFeatureCacheRunner: Promise<ScopeRunner | null> | undefined
let resolvedPulseRecorder: PulseRequestRecorderLike | null | undefined
let pendingPulseRecorder: Promise<PulseRequestRecorderLike | null> | undefined
let resolvedQueryDurationBudgetRunner: AsyncScopeRunner | null | undefined
let pendingQueryDurationBudgetRunner: Promise<AsyncScopeRunner | null> | undefined

function isEnvExplicitlyDisabled(raw: string | undefined): boolean {
  if (!raw) return false
  const norm = raw.trim().toLowerCase()
  return norm === 'false' || norm === '0' || norm === 'off'
}

function isPulseActive(pulse: PulseRequestRecorderLike | null | undefined): boolean {
  if (!pulse) return false
  if (typeof pulse.isEnabled === 'function')
    return pulse.isEnabled() === true
  if (typeof pulse.enabled === 'boolean')
    return pulse.enabled
  return true
}

function hasQueryDurationBudgetListeners(): boolean {
  const reg = (globalThis as Record<symbol, { listeners?: { size?: number } } | undefined>)[DB_SLOW_QUERY_REGISTRY_KEY]
  return (reg?.listeners?.size ?? 0) > 0
}

function getCacheMemoRunner(): ScopeRunner | null | Promise<ScopeRunner | null> {
  if (resolvedCacheMemoRunner !== undefined)
    return resolvedCacheMemoRunner
  if (isEnvExplicitlyDisabled(process.env.STACKS_CACHE_MEMO_SCOPE))
    return null
  if (!pendingCacheMemoRunner) {
    const spec = '@stacksjs/cache'
    pendingCacheMemoRunner = import(spec)
      .then((mod: Record<string, unknown>) => {
        resolvedCacheMemoRunner = typeof mod?.runWithCacheMemoScope === 'function'
          ? mod.runWithCacheMemoScope as ScopeRunner
          : null
        return resolvedCacheMemoRunner
      })
      .catch(() => {
        resolvedCacheMemoRunner = null
        return null
      })
  }
  return pendingCacheMemoRunner
}

function getFeatureCacheRunner(): ScopeRunner | null | Promise<ScopeRunner | null> {
  if (resolvedFeatureCacheRunner !== undefined)
    return resolvedFeatureCacheRunner
  if (isEnvExplicitlyDisabled(process.env.STACKS_FEATURE_CACHE_SCOPE))
    return null
  if (!pendingFeatureCacheRunner) {
    const spec = '@stacksjs/feature-flags'
    pendingFeatureCacheRunner = import(spec)
      .then((mod: Record<string, unknown>) => {
        resolvedFeatureCacheRunner = typeof mod?.runWithFeatureCache === 'function'
          ? mod.runWithFeatureCache as ScopeRunner
          : null
        return resolvedFeatureCacheRunner
      })
      .catch(() => {
        resolvedFeatureCacheRunner = null
        return null
      })
  }
  return pendingFeatureCacheRunner
}

function getPulseRecorder(): PulseRequestRecorderLike | null | Promise<PulseRequestRecorderLike | null> {
  if (resolvedPulseRecorder !== undefined)
    return resolvedPulseRecorder
  if (isEnvExplicitlyDisabled(process.env.PULSE_ENABLED))
    return null
  if (!pendingPulseRecorder) {
    const spec = '@stacksjs/debugbar'
    pendingPulseRecorder = import(spec)
      .then((mod: Record<string, unknown>) => {
        const pulse = mod?.Pulse as PulseRequestRecorderLike | undefined
        resolvedPulseRecorder = pulse && typeof pulse.recordRequest === 'function' ? pulse : null
        return resolvedPulseRecorder
      })
      .catch(() => {
        resolvedPulseRecorder = null
        return null
      })
  }
  return pendingPulseRecorder
}

function getQueryDurationBudgetRunner(): AsyncScopeRunner | null | Promise<AsyncScopeRunner | null> {
  if (resolvedQueryDurationBudgetRunner !== undefined)
    return resolvedQueryDurationBudgetRunner
  if (!pendingQueryDurationBudgetRunner) {
    const spec = '@stacksjs/database/slow-query'
    pendingQueryDurationBudgetRunner = import(spec)
      .then((mod: Record<string, unknown>) => {
        resolvedQueryDurationBudgetRunner = typeof mod?.runWithQueryDurationBudget === 'function'
          ? mod.runWithQueryDurationBudget as AsyncScopeRunner
          : null
        return resolvedQueryDurationBudgetRunner
      })
      .catch(() => {
        resolvedQueryDurationBudgetRunner = null
        return null
      })
  }
  return pendingQueryDurationBudgetRunner
}

const FORBIDDEN_VIEW_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

function escapeViewHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

function resolveViewExpr(data: Record<string, unknown>, expr: string): string {
  const parts = expr.split('.')
  let cur: unknown = data
  for (const p of parts) {
    if (!p || FORBIDDEN_VIEW_PATH_SEGMENTS.has(p))
      return ''
    if (cur === null || cur === undefined || typeof cur !== 'object')
      return ''
    if (!Object.hasOwn(cur, p))
      return ''
    cur = (cur as Record<string, unknown>)[p]
  }
  return cur === undefined || cur === null ? '' : String(cur)
}

function normalizeRoutePrefix(prefix: string, fallback: string): string {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, '')
  return trimmed ? `/${trimmed}` : fallback
}

function createFastUpResponse(): Response {
  return Response.json(
    {
      ok: true,
      status: 'up',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
    },
    {
      status: 200,
      headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
    },
  )
}

function resolveGroupControllerHandler(handler: StacksHandler, controller: ControllerReference | undefined): StacksHandler {
  if (!controller || typeof handler !== 'string')
    return handler

  if (typeof controller === 'string') {
    if (handler.includes('/') || handler.includes('@'))
      return handler
    if (controller.endsWith('/'))
      return `${controller}${handler}` as ActionPath
    if (handler.endsWith('Action'))
      return `${controller}${handler}` as ActionPath
    return `${controller}@${handler}` as ActionPath
  }

  // Class constructor or object instance
  let cachedInstance: Record<string, any> | undefined
  const methodName = handler
  return (req: EnhancedRequest) => {
    if (typeof controller === 'function') {
      const staticMethod = (controller as unknown as Record<string, unknown>)[methodName]
      if (typeof staticMethod === 'function')
        return (staticMethod as (r: EnhancedRequest) => unknown).call(controller, req)
      const instance = cachedInstance ?? (cachedInstance = new (controller as ControllerClass)())
      const method = instance[methodName]
      if (typeof method !== 'function')
        throw new TypeError(`[Router] Controller '${controller.name || 'Anonymous'}' has no method '${methodName}'`)
      return method.call(instance, req)
    }
    const method = controller[methodName]
    if (typeof method !== 'function')
      throw new TypeError(`[Router] Controller object has no method '${methodName}'`)
    return method.call(controller, req)
  }
}

function resolveResourceHandlerBase(handler: string): string {
  const stripped = handler.replace(/Action$/, '')
  return stripped.startsWith('Actions/') ? stripped : `Actions/${stripped}`
}

function registerOnBunRouter(bunRouter: Router, method: string, fullPath: string, handler: RouteHandlerFn): void {
  switch (method) {
    case 'GET':
      bunRouter.get(fullPath, handler)
      break
    case 'POST':
      bunRouter.post(fullPath, handler)
      break
    case 'PUT':
      bunRouter.put(fullPath, handler)
      break
    case 'PATCH':
      bunRouter.patch(fullPath, handler)
      break
    case 'DELETE':
      bunRouter.delete(fullPath, handler)
      break
    case 'OPTIONS':
      bunRouter.options(fullPath, handler)
      break
  }
}

/**
 * Create a Stacks-enhanced router
 */
export function createStacksRouter(config: StacksRouterConfig = {}): StacksRouterInstance {
  const bunRouter = new Router({
    verbose: config.verbose ?? false,
    preflight: answerPreflight,
  })
  if (config.autoDiscoverRoutes === false) {
    // bun-router performs route-directory discovery inside `serve()`. Marking
    // that phase complete is its internal opt-out seam; keeping this detail in
    // the Stacks adapter gives programmatic servers a stable public option and
    // keeps callers away from private router fields.
    ;(bunRouter as Router & { _apiRoutesInitialized: boolean })._apiRoutesInitialized = true
  }
  // Process-wide, like the storage it controls. Set before any route is
  // registered so a handler never sees the scope change under it.
  const requestContextEnabled = config.requestContext !== false
  setAmbientRequestContext(requestContextEnabled)
  if (!requestContextEnabled)
    routersWithoutRequestContext.add(bunRouter)
  const csrfEnabled = config.csrf !== false
  if (csrfEnabled)
    csrfEnabledNativeRouteRouters.add(bunRouter)
  fuseRequestEnhancements(bunRouter, config.requestIds !== false)

  let currentPrefix = ''
  let currentGroupMiddleware: string[] = []
  let currentGroupApiResponse = false
  let currentGroupValidationResponse: ValidationResponder | undefined
  let currentGroupDomain: string | undefined
  let currentGroupNamePrefix = ''
  let currentGroupController: ControllerReference | undefined
  let currentGroupDeprecation: ResolvedRouteDeprecation | undefined
  let currentGroupVersion: string | undefined

  /** Mutable policy and duplicate detection for this router's routes. */
  const routeStates = new Map<string, RouteRuntimeState>()
  const instanceNamedRoutes = new Map<string, string>()
  const instanceRedirects = new Map<string, RedirectRoute>()
  const globalParamPatterns = new Map<string, RegExp>()
  const domainDispatchers = new Map<string, Array<{
    domainRegex: RegExp
    domainParams: string[]
    handler: RouteHandlerFn
  }>>()
  let fallbackRouteHandler: RouteHandlerFn | null = null
  let defaultUpHandlerRegistered = false
  let userUpHandler: RouteHandlerFn | null = null

  const cacheMemoEnabled = config.cacheMemoScope !== false
  const featureCacheEnabled = config.featureCacheScope !== false
  const pulseEnabled = config.pulse !== false
  let composedScopeRunner: ScopeRunner | null | undefined

  async function resolveComposedScopeRunner(): Promise<ScopeRunner | null> {
    if (composedScopeRunner !== undefined)
      return composedScopeRunner

    const cacheMaybe = cacheMemoEnabled ? getCacheMemoRunner() : null
    const featureMaybe = featureCacheEnabled ? getFeatureCacheRunner() : null
    const [cacheRunner, featureRunner] = (cacheMaybe instanceof Promise || featureMaybe instanceof Promise)
      ? await Promise.all([cacheMaybe, featureMaybe])
      : [cacheMaybe, featureMaybe]

    if (cacheRunner && featureRunner) {
      composedScopeRunner = <T>(fn: () => T): T => cacheRunner(() => featureRunner(fn))
    }
    else {
      composedScopeRunner = cacheRunner ?? featureRunner ?? null
    }
    return composedScopeRunner
  }

  // Wrap bunRouter.handleRequest once per router instance so every request
  // (both `router.handleRequest()` and `router.serve()`) gets:
  //   1. Consolidated per-request cache memo & feature cache scope (cached once, skipped if disabled)
  //   2. Isolated per-request unified `Context` scope (`Symbol.for('stacks.utils.contextStorage')`)
  //   3. Per-request `defer()` scope tracked for graceful drain via `drainDeferredCallbacks()`
  //   4. Optional per-request cumulative query duration budget when slow-query listeners are active
  //   5. `route.fallback(handler)` dispatch on unmatched routes
  //   6. Optional non-blocking `Pulse` request & exception telemetry (skipped before URL parsing when disabled)
  const rawHandleRequest = bunRouter.handleRequest.bind(bunRouter)
  bunRouter.handleRequest = async (req: Request): Promise<Response> => {
    const scopeRunner = composedScopeRunner !== undefined
      ? composedScopeRunner
      : await resolveComposedScopeRunner()

    const contextStorage = getSharedContextStorage()
    const contextStore: RouterContextStore = { data: {}, hidden: {} }
    const shouldCheckPulse = pulseEnabled && resolvedPulseRecorder !== null
    const startedAt = shouldCheckPulse && (resolvedPulseRecorder === undefined || isPulseActive(resolvedPulseRecorder))
      ? performance.now()
      : 0

    const executeRequest = (): Promise<Response> => {
      const { runDeferredCallbacksFromScope, runWithDeferredScope, trackDeferredPromise } = loadDeferModule()
      return contextStorage.run(contextStore, () =>
        runWithDeferredScope(async (deferredScope) => {
          let hadError = false
          let responseStatus = 500
          try {
            let res = await rawHandleRequest(req)

            if (fallbackRouteHandler && await isUnmatchedRouteResponse(res, req)) {
              const enhanced = bunRouter.enhanceRequest(req, {})
              res = await fallbackRouteHandler(enhanced)
            }
            else if (res.status === 404 || res.status === 405) {
              const isUnmatched404 = res.status === 404 ? await isUnmatchedRouteResponse(res, req) : false
              const custom = await renderRouterRefusalResponse(res, req, { isUnmatched404 })
              if (custom)
                res = custom
            }

            responseStatus = res.status
            if (res.status >= 500)
              hadError = true

            return res
          }
          catch (err) {
            hadError = true
            if (shouldCheckPulse) {
              try {
                const maybePulse = getPulseRecorder()
                const pulse = maybePulse instanceof Promise ? await maybePulse : maybePulse
                if (pulse?.recordException && isPulseActive(pulse)) {
                  const errorObj = err instanceof Error ? err : new Error(String(err))
                  pulse.recordException({
                    name: errorObj.name || 'Error',
                    message: errorObj.message || 'Unknown error',
                  })
                }
              }
              catch { /* telemetry is optional */ }
            }
            throw err
          }
          finally {
            if (shouldCheckPulse) {
              try {
                const maybePulse = getPulseRecorder()
                const pulse = maybePulse instanceof Promise ? await maybePulse : maybePulse
                if (pulse?.recordRequest && isPulseActive(pulse)) {
                  const durationMs = startedAt > 0 ? performance.now() - startedAt : 0
                  let pathname = '/'
                  try {
                    pathname = new URL(req.url).pathname
                  }
                  catch {
                    pathname = req.url
                  }
                  const userId = (req as EnhancedRequest)._authenticatedUser?.id
                  pulse.recordRequest({
                    method: req.method,
                    path: pathname,
                    status: responseStatus,
                    durationMs,
                    ...(userId !== undefined ? { userId } : {}),
                  })
                }
              }
              catch { /* telemetry is optional */ }
            }

            if (deferredScope.callbacks.length > 0) {
              const errorFlag = hadError
              const scheduled = new Promise<void>((resolve) => {
                setTimeout(() => {
                  contextStorage.run(contextStore, () => {
                    void runDeferredCallbacksFromScope(deferredScope, errorFlag).finally(resolve)
                  })
                }, 0)
              })
              trackDeferredPromise(scheduled)
            }
          }
        }))
    }

    const incomingTraceparent = req.headers.get('traceparent')
    const shouldTrace = Boolean(incomingTraceparent) || isTracingConfiguredFast()

    const executeMaybeTraced = (): Promise<Response> => {
      if (!shouldTrace)
        return executeRequest()

      const { formatTraceparent, parseTraceparent, runWithTraceContext, withSpan } = loadTracingModule()
      const parentTrace = parseTraceparent(incomingTraceparent, req.headers.get('tracestate'))
      let pathname = '/'
      try {
        pathname = new URL(req.url).pathname
      }
      catch {
        pathname = req.url
      }

      const runSpan = (): Promise<Response> => withSpan(
        `HTTP ${req.method.toUpperCase()} ${pathname}`,
        {
          'kind': 'server',
          'http.request.method': req.method.toUpperCase(),
          'url.path': pathname,
        },
        async (span) => {
          const res = await executeRequest()
          span.setAttribute('http.response.status_code', res.status)
          if (res.status >= 500)
            span.setStatus('error', `HTTP ${res.status}`)

          const traceparentHeader = formatTraceparent(span.context)
          if (!res.headers.has('traceparent')) {
            try {
              res.headers.set('traceparent', traceparentHeader)
              return res
            }
            catch {
              const headers = new Headers(res.headers)
              headers.set('traceparent', traceparentHeader)
              return new Response(res.body, {
                status: res.status,
                statusText: res.statusText,
                headers,
              })
            }
          }
          return res
        },
      )

      return parentTrace ? runWithTraceContext(parentTrace, runSpan) : runSpan()
    }

    if (hasQueryDurationBudgetListeners()) {
      const maybeBudget = getQueryDurationBudgetRunner()
      const budgetRunner = maybeBudget instanceof Promise ? await maybeBudget : maybeBudget
      if (budgetRunner) {
        return scopeRunner
          ? scopeRunner(() => budgetRunner(executeMaybeTraced))
          : budgetRunner(executeMaybeTraced)
      }
    }

    return scopeRunner ? scopeRunner(executeMaybeTraced) : executeMaybeTraced()
  }

  // Helper to register a route with group middleware, domain, and controller applied
  function registerRoute(method: string, path: string, rawHandler: StacksHandler | Response) {
    const _handler = rawHandler instanceof Response
      ? rawHandler
      : resolveGroupControllerHandler(rawHandler, currentGroupController)
    const rawFullPath = currentPrefix + braceParams(path)
    const { normalizedPath: fullPath, paramOrder, paramColumns } = parseRouteParamBindings(rawFullPath)
    const baseKey = `${method}:${fullPath}`
    const routeKey = currentGroupDomain ? `${method}@${currentGroupDomain}:${fullPath}` : baseKey
    const handlerKind = _handler instanceof Response
      ? 'static response'
      : typeof _handler === 'string' ? _handler : 'function'
    log.debug(`[router] ${method} ${currentGroupDomain ? `[${currentGroupDomain}] ` : ''}${fullPath} → ${handlerKind}`)

    const withheldBecause = routeAdmission && typeof _handler === 'string' ? routeAdmission(_handler) : undefined
    if (withheldBecause) {
      withheldRoutes.push({ method, path: fullPath, handler: _handler as string, reason: withheldBecause })
      return { fullPath, baseKey, routeKey, handler: _handler, shadowed: true, withheld: true, domain: currentGroupDomain }
    }

    const shadowed = routeStates.has(routeKey)
      || clearedRouteKeysByRegistry.get(routeStates)?.has(routeKey) === true

    if (!shadowed) {
      const routeState: RouteRuntimeState = { csrfMode: CSRF_DEFAULT }
      if (currentGroupMiddleware.length > 0)
        routeState.middleware = [...currentGroupMiddleware]
      if (paramOrder.length > 0)
        routeState.paramOrder = paramOrder
      if (Object.keys(paramColumns).length > 0) {
        routeState.paramColumns = paramColumns
        for (const [paramName, colName] of Object.entries(paramColumns)) {
          registerRouteModelColumn(paramName, colName)
        }
      }
      if (currentGroupDomain) {
        const compiledDomain = compileDomainPattern(currentGroupDomain)
        routeState.domain = currentGroupDomain
        routeState.domainRegex = compiledDomain.regex
        routeState.domainParams = compiledDomain.params
      }
      if (currentGroupDeprecation) {
        routeState.deprecation = currentGroupDeprecation
      }
      if (currentGroupVersion) {
        routeState.version = currentGroupVersion
      }
      if (typeof _handler === 'string') {
        routeState.handlerKey = _handler
      }
      else if (typeof _handler === 'function') {
        routeState.isClosure = true
      }
      routeStates.set(routeKey, routeState)
      routeStateRegistries.add(routeStates)
    }

    if (!shadowed && currentGroupApiResponse) {
      const registry = routeApiResponseRegistry ??= new Set()
      registry.add(routeKey)
    }
    if (!shadowed && currentGroupValidationResponse) {
      const registry = routeValidationResponseRegistry ??= new Map()
      registry.set(routeKey, currentGroupValidationResponse)
    }
    if (!shadowed && typeof _handler === 'string') {
      routeHandlerKeyRegistry.set(routeKey, _handler)
    }
    if (!shadowed && isRouterAction(_handler)) {
      const registry = routeActionRegistry ??= new Map()
      registry.set(routeKey, _handler)
    }

    return { fullPath, baseKey, routeKey, handler: _handler, shadowed, withheld: false, domain: currentGroupDomain }
  }

  function mountRouteHandler(method: string, fullPath: string, baseKey: string, routeKey: string, handler: StacksHandler, domain?: string): void {
    const wrapped = createMiddlewareHandler(bunRouter, routeStates, routeKey, handler, csrfEnabled, globalParamPatterns)
    if (!domain) {
      if (method === 'GET' && fullPath === '/up' && defaultUpHandlerRegistered) {
        userUpHandler = wrapped
        return
      }
      registerOnBunRouter(bunRouter, method, fullPath, wrapped)
      return
    }

    const state = routeStates.get(routeKey)
    const domainRegex = state?.domainRegex ?? compileDomainPattern(domain).regex
    const domainParams = state?.domainParams ?? compileDomainPattern(domain).params

    let entries = domainDispatchers.get(baseKey)
    if (!entries) {
      entries = []
      domainDispatchers.set(baseKey, entries)
      const list = entries
      const dispatcher: RouteHandlerFn = async (req: EnhancedRequest) => {
        const hostname = extractRequestHostname(req as unknown as Request)
        for (const entry of list) {
          const match = entry.domainRegex.exec(hostname)
          if (!match)
            continue
          if (entry.domainParams.length > 0) {
            req.params ??= {}
            for (let i = 0; i < entry.domainParams.length; i++) {
              req.params[entry.domainParams[i]!] = match[i + 1] ?? ''
            }
          }
          return await entry.handler(req)
        }
        return await createNotFoundErrorResponse(new URL(req.url).pathname, req)
      }
      registerOnBunRouter(bunRouter, method, fullPath, rememberStacksRouteHandler(dispatcher))
    }
    entries.push({ domainRegex, domainParams, handler: wrapped })
  }

  const stacksRouter: StacksRouterInstance = {
    // Access underlying bun-router
    bunRouter,

    // Get all routes
    get routes(): Route[] {
      return bunRouter.routes
    },

    staticResponse(method: StaticResponseMethod, path: string, response: Response) {
      if (!STATIC_RESPONSE_METHODS.has(method)) {
        throw new TypeError(`[Router] staticResponse(): unsupported HTTP method '${String(method)}'`)
      }
      if (!(response instanceof Response)) {
        throw new TypeError('[Router] staticResponse(): response must be a prebuilt Response')
      }
      if (currentGroupMiddleware.length > 0) {
        throw new Error('[Router] staticResponse() cannot be registered inside a group with middleware because static responses bypass middleware')
      }
      if (currentGroupApiResponse) {
        throw new Error('[Router] staticResponse() cannot be registered inside a group with apiResponse because static responses bypass response formatting')
      }

      const { fullPath, shadowed } = registerRoute(method, path, response)
      if (!shadowed) {
        switch (method) {
          case 'GET': bunRouter.get(fullPath, response); break
          case 'POST': bunRouter.post(fullPath, response); break
          case 'PUT': bunRouter.put(fullPath, response); break
          case 'PATCH': bunRouter.patch(fullPath, response); break
          case 'DELETE': bunRouter.delete(fullPath, response); break
          case 'OPTIONS': bunRouter.options(fullPath, response); break
        }
      }
      return stacksRouter
    },

    // HTTP methods with string handler support
    get(path: string, handler: StacksHandler) {
      const { fullPath, baseKey, routeKey, handler: resolvedHandler, shadowed, withheld, domain } = registerRoute('GET', path, handler)
      if (!withheld && !shadowed)
        mountRouteHandler('GET', fullPath, baseKey, routeKey, resolvedHandler as StacksHandler, domain)
      return createChainableRoute(routeStates, routeKey, shadowed, [], instanceNamedRoutes, currentGroupNamePrefix)
    },

    post(path: string, handler: StacksHandler) {
      const { fullPath, baseKey, routeKey, handler: resolvedHandler, shadowed, withheld, domain } = registerRoute('POST', path, handler)
      if (!withheld && !shadowed)
        mountRouteHandler('POST', fullPath, baseKey, routeKey, resolvedHandler as StacksHandler, domain)
      return createChainableRoute(routeStates, routeKey, shadowed, [], instanceNamedRoutes, currentGroupNamePrefix)
    },

    put(path: string, handler: StacksHandler) {
      const { fullPath, baseKey, routeKey, handler: resolvedHandler, shadowed, withheld, domain } = registerRoute('PUT', path, handler)
      if (!withheld && !shadowed)
        mountRouteHandler('PUT', fullPath, baseKey, routeKey, resolvedHandler as StacksHandler, domain)
      return createChainableRoute(routeStates, routeKey, shadowed, [], instanceNamedRoutes, currentGroupNamePrefix)
    },

    patch(path: string, handler: StacksHandler) {
      const { fullPath, baseKey, routeKey, handler: resolvedHandler, shadowed, withheld, domain } = registerRoute('PATCH', path, handler)
      if (!withheld && !shadowed)
        mountRouteHandler('PATCH', fullPath, baseKey, routeKey, resolvedHandler as StacksHandler, domain)
      return createChainableRoute(routeStates, routeKey, shadowed, [], instanceNamedRoutes, currentGroupNamePrefix)
    },

    delete(path: string, handler: StacksHandler) {
      const { fullPath, baseKey, routeKey, handler: resolvedHandler, shadowed, withheld, domain } = registerRoute('DELETE', path, handler)
      if (!withheld && !shadowed)
        mountRouteHandler('DELETE', fullPath, baseKey, routeKey, resolvedHandler as StacksHandler, domain)
      return createChainableRoute(routeStates, routeKey, shadowed, [], instanceNamedRoutes, currentGroupNamePrefix)
    },

    options(path: string, handler: StacksHandler) {
      const { fullPath, baseKey, routeKey, handler: resolvedHandler, shadowed, withheld, domain } = registerRoute('OPTIONS', path, handler)
      if (!withheld && !shadowed)
        mountRouteHandler('OPTIONS', fullPath, baseKey, routeKey, resolvedHandler as StacksHandler, domain)
      return createChainableRoute(routeStates, routeKey, shadowed, [], instanceNamedRoutes, currentGroupNamePrefix)
    },

    // Laravel's Route::view(path, viewName, data?)
    view(path: string, viewName: string, data: Record<string, unknown> = {}) {
      const normalizedView = viewName.replace(/\./g, '/').replace(/^\/+/, '').replace(/\.(?:stx|html)$/, '')
      const hasUnsafeSegment = normalizedView.includes('\0') || normalizedView.includes('\\') || normalizedView.split('/').some(seg => seg === '..')
      const candidates = hasUnsafeSegment
        ? []
        : [
            projectPath(`resources/views/${normalizedView}.stx`),
            projectPath(`resources/views/${normalizedView}.html`),
            projectPath(`resources/views/${normalizedView}/index.stx`),
            projectPath(`resources/views/${normalizedView}/index.html`),
          ]
      // eslint-disable-next-line no-control-regex
      const safeHeaderView = viewName.replace(/[\r\n\x00-\x1F\x7F]/g, '')
      const fallbackHtml = `<!-- view:${escapeViewHtml(viewName)} -->`
      const isProd = (process.env.APP_ENV ?? process.env.NODE_ENV ?? '').toLowerCase() === 'production'
      let cachedTemplate: { path: string | null, raw: string | null } | undefined

      const loadViewRaw = async (): Promise<string | null> => {
        if (cachedTemplate !== undefined && isProd)
          return cachedTemplate.raw
        if (cachedTemplate?.path) {
          const file = Bun.file(cachedTemplate.path)
          if (await file.exists())
            return await file.text()
          cachedTemplate = undefined
        }
        for (const filePath of candidates) {
          const file = Bun.file(filePath)
          if (await file.exists()) {
            const raw = await file.text()
            cachedTemplate = { path: filePath, raw }
            return raw
          }
        }
        if (isProd)
          cachedTemplate = { path: null, raw: null }
        return null
      }

      const viewHandler = async (req: EnhancedRequest) => {
        const raw = await loadViewRaw()
        if (raw !== null) {
          const mergedData: Record<string, unknown> = { ...data, ...(req.params ?? {}) }
          const rendered = raw.replace(
            /\{\{\{\s*([A-Za-z0-9_$.]+)\s*\}\}\}|\{\{\s*([A-Za-z0-9_$.]+)\s*\}\}/g,
            // eslint-disable-next-line pickier/no-unused-vars
            (match, rawExpr: string | undefined, escapedExpr: string | undefined) => {
              if (rawExpr !== undefined)
                return resolveViewExpr(mergedData, rawExpr)
              return escapeViewHtml(resolveViewExpr(mergedData, escapedExpr!))
            },
          )
          return new Response(rendered, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        }
        // Fallback when no template file exists on disk (e.g. unit tests or virtual views)
        return new Response(fallbackHtml, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'X-Stacks-View': safeHeaderView,
          },
        })
      }
      return stacksRouter.get(path, viewHandler)
    },

    // Register a route matching all standard HTTP methods
    any(path: string, handler: StacksHandler) {
      return stacksRouter.match(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], path, handler)
    },

    // Register global parameter regex constraint(s)
    pattern(param: string, regex: string | RegExp) {
      globalParamPatterns.set(param, compileParamConstraint(regex))
      return stacksRouter
    },

    patterns(map: Record<string, string | RegExp>) {
      for (const [param, regex] of Object.entries(map))
        globalParamPatterns.set(param, compileParamConstraint(regex))
      return stacksRouter
    },

    // Convenience domain group
    domain(pattern: string, callback: () => void | Promise<void>) {
      return stacksRouter.group({ domain: pattern }, callback)
    },

    // Convenience controller group
    controller(controller: ControllerReference, callback: () => void | Promise<void>) {
      return stacksRouter.group({ controller }, callback)
    },

    // Laravel's Route::redirect. The query string travels with the request,
    // as it does for `config/server.ts` redirects, so a moved page keeps the
    // attribution on the link that reached it.
    redirect(from: string, to: string, status: RedirectStatus = 302) {
      if (!REDIRECT_STATUSES.has(status))
        throw new TypeError(`[Router] redirect(): ${status} is not a redirect status (use 301, 302, 303, 307 or 308)`)
      if (!to)
        throw new TypeError(`[Router] redirect(): '${from}' needs somewhere to go`)
      // eslint-disable-next-line no-control-regex
      if (/[\x00-\x1F\x7F]/.test(to))
        throw new TypeError(`[Router] redirect(): target '${to}' must not contain control characters`)
      if (to.startsWith('//') || to.startsWith('/\\'))
        throw new TypeError(`[Router] redirect(): protocol-relative target '${to}' is not allowed`)
      if (/^[a-z][a-z0-9+.-]*:/i.test(to) && !/^https?:/i.test(to))
        throw new TypeError(`[Router] redirect(): unsupported target scheme in '${to}' (only http/https or relative paths allowed)`)
      const handler = (request: Request) => {
        const search = new URL(request.url).search
        const location = search
          ? (to.includes('?') ? `${to}&${search.slice(1)}` : `${to}${search}`)
          : to
        return new Response(null, { status, headers: { Location: location } })
      }
      const { fullPath, baseKey, routeKey, shadowed, domain } = registerRoute('GET', from, handler)
      if (!shadowed)
        mountRouteHandler('GET', fullPath, baseKey, routeKey, handler, domain)
      if (!shadowed) {
        const redirectEntry: RedirectRoute = { path: fullPath, to, status }
        ;(redirectRouteRegistry ??= new Map()).set(fullPath, redirectEntry)
        instanceRedirects.set(fullPath, redirectEntry)
      }
      return createChainableRoute(routeStates, routeKey, shadowed, [], instanceNamedRoutes, currentGroupNamePrefix)
    },

    // Laravel's Route::permanentRedirect: a 301, for a page that has moved for good.
    permanentRedirect(from: string, to: string) {
      return stacksRouter.redirect(from, to, 301)
    },

    // Route grouping with prefix, middleware, domain, name prefix (`as`), and controller support
    group(options: GroupOptions, callback: () => void | Promise<void>): StacksRouterInstance | Promise<StacksRouterInstance> {
      const previousPrefix = currentPrefix
      const previousMiddleware = [...currentGroupMiddleware]
      const previousApiResponse = currentGroupApiResponse
      const previousValidationResponse = currentGroupValidationResponse
      const previousDomain = currentGroupDomain
      const previousNamePrefix = currentGroupNamePrefix
      const previousController = currentGroupController
      const previousDeprecation = currentGroupDeprecation
      const previousVersion = currentGroupVersion
      const restoreGroupState = () => {
        currentPrefix = previousPrefix
        currentGroupMiddleware = previousMiddleware
        currentGroupApiResponse = previousApiResponse
        currentGroupValidationResponse = previousValidationResponse
        currentGroupDomain = previousDomain
        currentGroupNamePrefix = previousNamePrefix
        currentGroupController = previousController
        currentGroupDeprecation = previousDeprecation
        currentGroupVersion = previousVersion
      }

      // Apply prefix
      if (options.prefix) {
        currentPrefix = previousPrefix + braceParams(options.prefix)
      }

      // Apply middleware (can be string or array)
      const middlewareList = options.middleware
        ? (Array.isArray(options.middleware) ? options.middleware : [options.middleware])
        : undefined
      if (middlewareList) {
        currentGroupMiddleware = [...currentGroupMiddleware, ...middlewareList]
      }

      if (options.domain) {
        currentGroupDomain = options.domain
      }

      if (options.as) {
        currentGroupNamePrefix = previousNamePrefix + options.as
      }

      if (options.controller !== undefined) {
        currentGroupController = options.controller
      }

      // Inherit apiResponse from the enclosing group; an inner `false`
      // cannot un-force JSON once an outer group opted in (groups stack
      // additively, same as middleware).
      if (options.apiResponse === true) {
        currentGroupApiResponse = true
      }
      if (options.validationResponse)
        currentGroupValidationResponse = options.validationResponse
      if (options.deprecate)
        currentGroupDeprecation = loadVersioningModule().normalizeDeprecation(options.deprecate)
      if (options.version)
        currentGroupVersion = options.version

      log.debug(`[router] Entering group: prefix=${options.prefix || '/'} middleware=[${middlewareList?.join(', ') || ''}]${currentGroupDomain ? ` domain=${currentGroupDomain}` : ''}${currentGroupNamePrefix ? ` as=${currentGroupNamePrefix}` : ''}${currentGroupApiResponse ? ' apiResponse=true' : ''}`)

      let result: void | Promise<void>
      try {
        result = callback()
      }
      catch (error) {
        restoreGroupState()
        throw error
      }

      if (result instanceof Promise) {
        return result.then(() => stacksRouter).finally(restoreGroupState)
      }

      restoreGroupState()
      return stacksRouter
    },

    // Versioned API route group: `route.version('v1', () => { ... })` or `route.version('v1', { deprecate: { sunset: '...' } }, () => { ... })`
    version(
      version: string,
      optionsOrCallback: Omit<GroupOptions, 'version'> | (() => void | Promise<void>),
      maybeCallback?: () => void | Promise<void>,
    ): StacksRouterInstance | Promise<StacksRouterInstance> {
      const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!
      const extraOptions = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
      const versionPrefix = loadVersioningModule().normalizeVersionPrefix(version)
      const combinedPrefix = extraOptions.prefix
        ? `${versionPrefix}${extraOptions.prefix.startsWith('/') ? extraOptions.prefix : `/${extraOptions.prefix}`}`
        : versionPrefix

      return stacksRouter.group(
        {
          ...extraOptions,
          prefix: combinedPrefix,
          version: version.trim(),
        },
        callback,
      )
    },

    // Resource route helper - generates standard CRUD routes like Laravel's Route::resource()
    resource(name: string, handler: string, options?: ResourceRouteOptions) {
      const actions: ResourceAction[] = ['index', 'store', 'show', 'update', 'destroy']

      const activeActions = options?.only
        ? actions.filter(a => options.only!.includes(a))
        : options?.except
          ? actions.filter(a => !options.except!.includes(a))
          : actions

      const handlerBase = resolveResourceHandlerBase(handler)
      log.debug(`[router] Resource: /${name} → ${handlerBase}*Action [${activeActions.join(', ')}]`)

      const sibling = (suffix: string): ActionPath => `${handlerBase}${suffix}` as ActionPath

      const registerResourceRoutes = () => {
        for (const action of activeActions) {
          switch (action) {
            case 'index':
              stacksRouter.get(`/${name}`, sibling('IndexAction')).name(`${name}.index`)
              break
            case 'store':
              stacksRouter.post(`/${name}`, sibling('StoreAction')).name(`${name}.store`)
              break
            case 'show':
              stacksRouter.get(`/${name}/:id`, sibling('ShowAction')).name(`${name}.show`)
              break
            case 'update':
              stacksRouter.put(`/${name}/:id`, sibling('UpdateAction')).name(`${name}.update`)
              break
            case 'destroy':
              stacksRouter.delete(`/${name}/:id`, sibling('DestroyAction')).name(`${name}.destroy`)
              break
          }
        }
      }

      if (options?.middleware) {
        stacksRouter.group({ middleware: options.middleware }, registerResourceRoutes)
      }
      else {
        registerResourceRoutes()
      }

      return stacksRouter
    },

    // API resource route helper (excludes HTML `create` / `edit` form routes, supports PUT & PATCH update)
    apiResource(name: string, handler: string, options?: ResourceRouteOptions) {
      const actions: ResourceAction[] = ['index', 'store', 'show', 'update', 'destroy']
      const activeActions = options?.only
        ? actions.filter(a => options.only!.includes(a))
        : options?.except
          ? actions.filter(a => !options.except!.includes(a))
          : actions

      const cleanName = name.replace(/^\/+/, '')
      const handlerBase = resolveResourceHandlerBase(handler)
      const sibling = (suffix: string): ActionPath => `${handlerBase}${suffix}` as ActionPath

      const registerApiResourceRoutes = () => {
        for (const action of activeActions) {
          switch (action) {
            case 'index':
              stacksRouter.get(`/${cleanName}`, sibling('IndexAction')).name(`${cleanName}.index`)
              break
            case 'store':
              stacksRouter.post(`/${cleanName}`, sibling('StoreAction')).name(`${cleanName}.store`)
              break
            case 'show':
              stacksRouter.get(`/${cleanName}/:id`, sibling('ShowAction')).name(`${cleanName}.show`)
              break
            case 'update':
              stacksRouter.match(['PUT', 'PATCH'], `/${cleanName}/:id`, sibling('UpdateAction')).name(`${cleanName}.update`)
              break
            case 'destroy':
              stacksRouter.delete(`/${cleanName}/:id`, sibling('DestroyAction')).name(`${cleanName}.destroy`)
              break
          }
        }
      }

      if (options?.middleware) {
        stacksRouter.group({ middleware: options.middleware }, registerApiResourceRoutes)
      }
      else {
        registerApiResourceRoutes()
      }

      return stacksRouter
    },

    apiResources(map: Record<string, string>, options?: ResourceRouteOptions) {
      for (const [name, handler] of Object.entries(map)) {
        stacksRouter.apiResource(name, handler, options)
      }
      return stacksRouter
    },

    // Singleton resource routes (without `{id}`): show, edit, update (+ optional creatable/destroyable)
    singleton(name: string, handler: string, options: SingletonRouteOptions = {}) {
      const baseActions: SingletonAction[] = ['show', 'edit', 'update']
      if (options.creatable)
        baseActions.push('create', 'store')
      if (options.destroyable)
        baseActions.push('destroy')

      const activeActions = options.only
        ? baseActions.filter(a => options.only!.includes(a))
        : options.except
          ? baseActions.filter(a => !options.except!.includes(a))
          : baseActions

      const cleanName = name.replace(/^\/+/, '')
      const handlerBase = resolveResourceHandlerBase(handler)
      const sibling = (suffix: string): ActionPath => `${handlerBase}${suffix}` as ActionPath

      const registerSingletonRoutes = () => {
        for (const action of activeActions) {
          switch (action) {
            case 'create':
              stacksRouter.get(`/${cleanName}/create`, sibling('CreateAction')).name(`${cleanName}.create`)
              break
            case 'store':
              stacksRouter.post(`/${cleanName}`, sibling('StoreAction')).name(`${cleanName}.store`)
              break
            case 'show':
              stacksRouter.get(`/${cleanName}`, sibling('ShowAction')).name(`${cleanName}.show`)
              break
            case 'edit':
              stacksRouter.get(`/${cleanName}/edit`, sibling('EditAction')).name(`${cleanName}.edit`)
              break
            case 'update':
              stacksRouter.match(['PUT', 'PATCH'], `/${cleanName}`, sibling('UpdateAction')).name(`${cleanName}.update`)
              break
            case 'destroy':
              stacksRouter.delete(`/${cleanName}`, sibling('DestroyAction')).name(`${cleanName}.destroy`)
              break
          }
        }
      }

      if (options.middleware) {
        stacksRouter.group({ middleware: options.middleware }, registerSingletonRoutes)
      }
      else {
        registerSingletonRoutes()
      }

      return stacksRouter
    },

    // API singleton resource routes (excludes `create` / `edit` HTML routes)
    apiSingleton(name: string, handler: string, options: SingletonRouteOptions = {}) {
      const baseActions: SingletonAction[] = ['show', 'update']
      if (options.creatable)
        baseActions.push('store')
      if (options.destroyable)
        baseActions.push('destroy')

      const activeActions = options.only
        ? baseActions.filter(a => options.only!.includes(a))
        : options.except
          ? baseActions.filter(a => !options.except!.includes(a))
          : baseActions

      const cleanName = name.replace(/^\/+/, '')
      const handlerBase = resolveResourceHandlerBase(handler)
      const sibling = (suffix: string): ActionPath => `${handlerBase}${suffix}` as ActionPath

      const registerApiSingletonRoutes = () => {
        for (const action of activeActions) {
          switch (action) {
            case 'store':
              stacksRouter.post(`/${cleanName}`, sibling('StoreAction')).name(`${cleanName}.store`)
              break
            case 'show':
              stacksRouter.get(`/${cleanName}`, sibling('ShowAction')).name(`${cleanName}.show`)
              break
            case 'update':
              stacksRouter.match(['PUT', 'PATCH'], `/${cleanName}`, sibling('UpdateAction')).name(`${cleanName}.update`)
              break
            case 'destroy':
              stacksRouter.delete(`/${cleanName}`, sibling('DestroyAction')).name(`${cleanName}.destroy`)
              break
          }
        }
      }

      if (options.middleware) {
        stacksRouter.group({ middleware: options.middleware }, registerApiSingletonRoutes)
      }
      else {
        registerApiSingletonRoutes()
      }

      return stacksRouter
    },

    // Match multiple HTTP methods for a single route
    match(methods: string[], path: string, handler: StacksHandler) {
      log.debug(`[router] Match: [${methods.join(', ')}] ${path} → ${typeof handler === 'string' ? handler : 'function'}`)
      const routeKeys: string[] = []
      for (const method of methods) {
        const m = method.toUpperCase()
        const { fullPath, baseKey, routeKey, handler: resolvedHandler, shadowed, withheld, domain } = registerRoute(m, path, handler)
        if (withheld)
          continue
        if (!shadowed) {
          routeKeys.push(routeKey)
          mountRouteHandler(m, fullPath, baseKey, routeKey, resolvedHandler as StacksHandler, domain)
        }
      }
      return createChainableRoute(routeStates, routeKeys[0] ?? '', routeKeys.length === 0, routeKeys.slice(1), instanceNamedRoutes, currentGroupNamePrefix)
    },

    // Register a fallback handler invoked whenever no explicit route matches
    fallback(handler: StacksHandler) {
      const fallbackKey = 'FALLBACK:*'
      const state: RouteRuntimeState = {
        csrfMode: CSRF_SKIPPED,
        ...(currentGroupMiddleware.length > 0 ? { middleware: [...currentGroupMiddleware] } : {}),
        ...(typeof handler === 'string' ? { handlerKey: handler } : typeof handler === 'function' ? { isClosure: true } : {}),
      }
      routeStates.set(fallbackKey, state)
      fallbackRouteHandler = createMiddlewareHandler(bunRouter, routeStates, fallbackKey, handler, csrfEnabled)
      return createChainableRoute(routeStates, fallbackKey, false, [], instanceNamedRoutes)
    },

    // Explicit route model binding (Laravel's Route::model / Route::bind)
    model(param: string, resolver: RouteModelResolver | BindableModelLike) {
      defineRouteModelBinding(param, resolver)
      return stacksRouter
    },

    bind(param: string, resolver: RouteModelResolver | BindableModelLike) {
      defineRouteModelBinding(param, resolver)
      return stacksRouter
    },

    // Health check route — probes critical dependencies and returns
    // 503 if any of them fail. Returning 200 unconditionally (the old
    // behavior) defeats the purpose: load balancers and uptime checks
    // happily kept routing traffic to a server with a dead database.
    //
    // Each probe is wrapped in a 1.5s timeout because a hung dependency
    // would otherwise stall the health check itself, and the LB health
    // check would time out at the LB layer instead of seeing a clean
    // 503 from the app.
    //
    // Registered at `/api/health` rather than `/health` so it doesn't
    // collide with a userland `health/index.stx` page (the dev dashboard
    // ships one).
    //
    // Two questions, two endpoints (stacksjs/stacks#3569):
    //   /api/health/live   the process answers; no dependency is touched, so
    //                      a restart policy never kills a box for a database
    //                      outage it cannot fix by restarting.
    //   /api/health/ready  every required probe passes (database, cache, the
    //                      queue when configured, and whatever the app
    //                      registered); gate traffic on this one.
    // `/api/health` stays as an alias of ready.
    health(options?: HealthRouteOptions) {
      const hasGetRoute = (p: string): boolean =>
        routeStates.has(`GET:${p}`)
        || bunRouter.routes.some(r => (r.method === 'GET' || r.method === 'ALL') && r.path === p)

      const ready = async () => {
        const { checkReadiness, healthReportStatusCode } = await import('./health')
        const report = await checkReadiness()
        const extra = typeof options?.extra === 'function' ? await options.extra() : options?.extra
        const body = {
          ...(options?.app ? { app: options.app } : {}),
          ...report,
          ...(extra ?? {}),
        }
        return Response.json(body, { status: healthReportStatusCode(report), headers: { 'Cache-Control': 'no-store' } })
      }
      if (!hasGetRoute('/api/health/live')) {
        bunRouter.get('/api/health/live', async () => {
          const { livenessReport } = await import('./health')
          const report = livenessReport()
          return Response.json(options?.app ? { app: options.app, ...report } : report, { headers: { 'Cache-Control': 'no-store' } })
        })
      }
      if (!hasGetRoute('/api/health/ready'))
        bunRouter.get('/api/health/ready', ready)
      if (!hasGetRoute('/api/health'))
        bunRouter.get('/api/health', ready)
      if (options?.aliasPaths) {
        for (const aliasPath of options.aliasPaths) {
          if (aliasPath && !hasGetRoute(aliasPath))
            bunRouter.get(aliasPath, ready)
        }
      }

      // Fast `/up` liveness endpoint (Laravel 11/12 parity). Never clobbers a
      // user-defined `GET /up` registered before or after `health()`.
      const hasUpRoute = hasGetRoute('/up')
      if (!hasUpRoute) {
        defaultUpHandlerRegistered = true
        bunRouter.get('/up', (req: EnhancedRequest) => {
          if (userUpHandler)
            return userUpHandler(req)
          return createFastUpResponse()
        })
      }
      // Internal route-introspection endpoint. Powers `buddy dev` route
      // listing on startup and future `buddy route:list` consumers.
      //
      // Access semantics for `STACKS_EXPOSE_ROUTES` env:
      //   - unset / empty   → endpoint is 404 outside dev
      //   - "1"             → endpoint is open in non-prod, 404 in prod
      //   - any other value → that value is a required token; the request
      //                       must echo it as `X-Stacks-Routes-Token`
      //                       (header) OR `?token=` query param. Works in
      //                       any environment, prod included.
      //
      // The token mode closes stacksjs/stacks#1859 R-4: the previous
      // implementation accepted `STACKS_EXPOSE_ROUTES=1` in prod with
      // no auth gate, publishing the full route table + action paths
      // to anyone who learned the URL.
      if (!hasGetRoute('/__routes')) {
        bunRouter.get('/__routes', (req: Request) => {
          if (!isExposeRoutesAuthorized(req)) return Response.json({ error: 'disabled' }, { status: 404 })
          return Response.json(listRegisteredRoutes())
        })
      }

      // Signed-URL file server for the local disk. Pairs with
      // `Storage.disk('local').signedUrl(...)`. Always-on (no env gate)
      // because the URL itself is unguessable — without a valid HMAC
      // token, every response is 403. The token is verified against
      // both the path AND the expiry, so a leaked URL stops working
      // at `exp` regardless of who holds it.
      if (!hasGetRoute('/__storage/{path}')) {
        bunRouter.get('/__storage/{path}', async (req: Request) => {
        const url = new URL(req.url)
        const token = url.searchParams.get('token')
        // Route parameters are already decoded. Decode only the URL
        // fallback so literal percent signs and encoded-looking filenames
        // retain the same path that was signed.
        const params = (req as Request & { params?: Record<string, string> }).params
        let rawPath: string
        if (params?.path) {
          rawPath = params.path
        }
        else {
          try {
            rawPath = decodeURIComponent(url.pathname.replace(/^\/__storage\//, ''))
          }
          catch {
            return new Response('Bad Request', { status: 400 })
          }
        }

        if (!token || typeof rawPath !== 'string' || rawPath.length === 0) {
          return new Response('Forbidden', { status: 403 })
        }

        const { verifySignedStorageToken, Storage } = signedStorageModule ??= await import('@stacksjs/storage')
        const v = verifySignedStorageToken(token, rawPath)
        if (!v.valid) {
          // Differentiated body for dev visibility, generic for prod —
          // we DON'T reveal the reason to the client (a malicious
          // probe could differentiate "expired" vs "tampered" and
          // refine attacks). 403 is intentionally opaque.
          return new Response('Forbidden', { status: 403 })
        }

        try {
          // The disk the token names, else the default disk: tokens minted
          // before they carried one, or by createSignedStorageToken() directly.
          // A disk that no longer exists is a 404, not a fall back to another.
          let adapter: ReturnType<typeof Storage.disk>
          if (v.claims?.disk) {
            try {
              adapter = Storage.disk(v.claims.disk)
            }
            catch {
              return new Response('Not Found', { status: 404 })
            }
          }
          else {
            adapter = Storage.disk()
          }
          const exists = await adapter.fileExists(rawPath)
          if (!exists) return new Response('Not Found', { status: 404 })
          // Read as a Buffer (Node-style) which Response accepts as
          // body input cleanly — Bun's `Uint8Array<ArrayBufferLike>` union
          // sometimes doesn't widen to `BodyInit`.
          const buf = await adapter.readToBuffer(rawPath)
          const mime = await adapter.mimeType(rawPath).catch(() => 'application/octet-stream')
          const headers: Record<string, string> = {
            'Content-Type': mime,
            // Files behind a signed URL are intentionally short-lived;
            // tell intermediate caches not to keep a copy past the
            // token's lifetime. `private, max-age=60` is a compromise
            // between request rate to the storage backend and the risk
            // of stale responses if a file is updated mid-window.
            'Cache-Control': 'private, max-age=60',
            'X-Content-Type-Options': 'nosniff',
          }
          // A document that can run script - HTML, SVG, XML, JavaScript - is
          // downloaded, never rendered, and sandboxed if it is. Served inline
          // from the app's own origin, an uploaded `.svg` or `.html` ran its
          // script with the app's cookies and storage: stored XSS for anyone
          // handed the link.
          if (isActiveContentType(mime)) {
            headers['Content-Disposition'] = attachmentDisposition(rawPath)
            headers['Content-Security-Policy'] = 'sandbox'
          }
          return new Response(buf as unknown as Blob, { status: 200, headers })
        }
        catch (err) {
          log.error('[storage] signed-url fetch failed:', err)
          return new Response('Internal Error', { status: 500 })
        }
        })
      }

      // OpenAPI spec — live, regenerated on each hit. Same env gate as
      // /__routes because exposing the full schema is implicitly
      // exposing the route table. SwaggerUI/Insomnia/Postman can point
      // straight at this URL in dev for instant docs.
      if (!hasGetRoute('/__openapi.json')) {
        bunRouter.get('/__openapi.json', async (req: Request) => {
        if (!isExposeRoutesAuthorized(req)) return Response.json({ error: 'disabled' }, { status: 404 })
        try {
          const { generateOpenApi } = await import('@stacksjs/api')
          // `write: false` because this route SERVES a spec, it does not
          // produce the committed artifact. Called bare, `options.write` is
          // undefined and the generator's `write !== false` test treated that
          // as yes, so every hit on this route overwrote the tracked
          // storage/framework/api/openapi.json with whatever that machine's
          // APP_NAME happened to be.
          //
          // `portable: false` keeps the app's own name in the served document,
          // which is the one place that is genuinely wanted.
          const spec = await (generateOpenApi as (o: { write: boolean, portable: boolean }) => Promise<unknown>)({
            write: false,
            portable: false,
          })
          return Response.json(spec)
        }
        catch (err) {
          return Response.json(
            { error: 'OpenAPI generation failed', message: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          )
        }
        })
      }

      // Interactive Scalar API Reference UI — shares the same authorization
      // gate as /__openapi.json and /__routes, lazily importing @stacksjs/api
      // so router startup never eagerly pulls in the API docs generator.
      if (!hasGetRoute('/docs/api')) {
        bunRouter.get('/docs/api', async (req: Request) => {
        if (!isExposeRoutesAuthorized(req)) return Response.json({ error: 'disabled' }, { status: 404 })
        try {
          const { createApiDocsResponse } = await import('@stacksjs/api')
          return createApiDocsResponse({ specUrl: '/__openapi.json' })
        }
        catch (err) {
          return Response.json(
            { error: 'API docs rendering failed', message: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          )
        }
        })
      }
      return stacksRouter
    },

    imageTransform(prefix = '/_img', options: ImageTransformRouteOptions = {}) {
      const normalizedPrefix = normalizeRoutePrefix(prefix, '/_img')
      let cachedHandler: ((request: Request) => Promise<Response>) | undefined

      const handleImageRequest = async (req: Request): Promise<Response> => {
        if (!cachedHandler) {
          const secret = options.secret ?? process.env.IMAGE_SIGNING_SECRET ?? process.env.IMAGE_TRANSFORM_SECRET ?? process.env.APP_KEY ?? ''
          if (!secret)
            return new Response('Image transform signing secret is not configured', { status: 503 })

          const imageSpec = '@stacksjs/image'
          const imageMod = await import(imageSpec) as {
            createImageTransformHandler: (opts: Record<string, unknown>) => (request: Request) => Promise<Response>
          }

          const resolveSource = options.resolveSource ?? (async (safePath: string) => {
            const { Storage } = signedStorageModule ??= await import('@stacksjs/storage')
            const adapter = options.disk ? Storage.disk(options.disk) : Storage.disk()
            if (!await adapter.fileExists(safePath))
              return null
            const buf = await adapter.readToBuffer(safePath)
            return new Uint8Array(buf)
          })

          cachedHandler = imageMod.createImageTransformHandler({
            secret,
            prefix: normalizedPrefix,
            resolveSource,
            ...(options.transform ? { transform: options.transform } : {}),
            ...(options.cacheControl !== undefined ? { cacheControl: options.cacheControl } : {}),
            ...(options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
            ...(options.maxHeight !== undefined ? { maxHeight: options.maxHeight } : {}),
            ...(options.now ? { now: options.now } : {}),
          })
        }

        return await cachedHandler(req)
      }

      bunRouter.get(`${normalizedPrefix}/*`, handleImageRequest)
      bunRouter.head(`${normalizedPrefix}/*`, handleImageRequest)
      return stacksRouter
    },

    tus(prefix = '/tus', options: TusRouteOptions = {}) {
      const normalizedPrefix = normalizeRoutePrefix(prefix, '/tus')
      let cachedHandler: ((request: Request) => Promise<Response>) | undefined

      const handleTusRequest = async (req: Request): Promise<Response> => {
        if (!cachedHandler) {
          const storageSpec = '@stacksjs/storage'
          const storageMod = await import(storageSpec) as {
            createTusHandler: (opts?: Record<string, unknown>) => (request: Request) => Promise<Response>
          }
          cachedHandler = storageMod.createTusHandler({
            ...options,
            pathPrefix: options.pathPrefix ?? normalizedPrefix,
          })
        }
        return await cachedHandler(req)
      }

      bunRouter.options(normalizedPrefix, handleTusRequest)
      bunRouter.post(normalizedPrefix, handleTusRequest)
      bunRouter.options(`${normalizedPrefix}/{id}`, handleTusRequest)
      bunRouter.get(`${normalizedPrefix}/{id}`, handleTusRequest)
      bunRouter.patch(`${normalizedPrefix}/{id}`, handleTusRequest)
      bunRouter.delete(`${normalizedPrefix}/{id}`, handleTusRequest)
      return stacksRouter
    },

    ohDearHealth(path = '/__ohdear', options: OhDearHealthRouteOptions = {}) {
      const normalizedPath = normalizeRoutePrefix(path, '/__ohdear')

      const handleOhDearRequest = async (req: Request): Promise<Response> => {
        const healthSpec = '@stacksjs/health'
        const healthMod = await import(healthSpec) as {
          Health: { run: (opts?: Record<string, unknown>) => Promise<unknown> }
          createOhDearHealthResponse: (report: unknown, opts?: { secret?: string, request?: Request }) => Response
        }
        const registry = options.registry ?? healthMod.Health
        const report = await registry.run(options.runOptions)
        const secret = options.secret ?? process.env.OHDEAR_HEALTH_CHECK_SECRET
        return healthMod.createOhDearHealthResponse(report, {
          ...(secret ? { secret } : {}),
          request: req,
        })
      }

      bunRouter.get(normalizedPath, handleOhDearRequest)
      return stacksRouter
    },

    // Use middleware
    //
    // Accepts:
    // - a bun-router `ActionHandler` (string/path/function/class) — pushed as-is
    // - a `Middleware` instance — auto-wrapped via `.toRouterHandler()` so the
    //   void/throw contract is honored. Without this wrap, returning `undefined`
    //   from `Middleware.handle()` is interpreted by bun-router's
    //   `buildMiddlewareChain` as a final 200 OK with empty body, and every
    //   downstream route silently breaks. See stacksjs/stacks#1870 R-2.
    // - any other handler-shaped object with a `handle()` method — also wrapped,
    //   under the same contract.
    use(middleware: ActionHandler | BunMiddlewareHandler | Middleware | { handle: (req: EnhancedRequest) => void | Promise<void> }) {
      // bunRouter.use() is async, so we need to call it properly
      // For synchronous chaining, we push directly to globalMiddleware
      // The sync path accepts the broader middleware union the async one does.
      const adapted = adaptMiddlewareForBunRouter(middleware)
      bunRouter.globalMiddleware.push(adapted)
      return stacksRouter
    },

    /**
     * Register work to do once, after the routes load and before the first
     * request. See `BootHook` for what belongs here and what does not.
     */
    booting(name: string, run: () => void | Promise<void>) {
      registerBootHook(name, run)
      return stacksRouter
    },

    /**
     * Register work to do when the server is told to stop. See `ShutdownHook`.
     */
    stopping(name: string, run: () => void | Promise<void>) {
      registerShutdownHook(name, run)
      return stacksRouter
    },

    // Serve the router
    async serve(options: ServerOptions = {}): Promise<Server<unknown>> {
      const globalScope = globalThis as Record<symbol, unknown>
      const existingReady = globalScope[Symbol.for('@stacksjs/config:overridesReady')] as Promise<unknown> | undefined
      if (existingReady) {
        await existingReady
      }
      else if (config.autoDiscoverRoutes !== false || globalScope[Symbol.for('@stacksjs/config:bundled')]) {
        const { overridesReady } = await import('@stacksjs/config/runtime')
        await overridesReady
      }
      else if (process.env.SKIP_CONFIG_LOADING !== 'true') {
        await loadProgrammaticRouterConfig()
      }
      if (requestCaptureEnabled())
        registerShutdownHookOnce('http-capture', flushRequestCaptures)
      // Warn (don't crash) on a split router (#1975/#1982). The route table is
      // now a process-global singleton, so a second instance pulled in by user
      // route files shares the same table — routing works — but a duplicated
      // install is still worth flagging. By now importRoutes() has run, so any
      // second instance is already registered.
      warnOnMultipleRouterInstances()

      // Where this app's components, layouts and partials are. Without it a
      // view served from here renders every component as an inline error and
      // still answers 200 - see `configureViewDirectories`.
      configureViewDirectories(bunRouter)

      // A view served from here never reaches the route pipeline, so the CSRF
      // cookie was only ever seeded on API responses. See the wrapper.
      if (csrfEnabled)
        wrapHandleRequestForCsrf(bunRouter)

      // Directly served requests need the same read-after-write tracking as
      // serverResponse(), including requests that bypass the route pipeline.
      await wrapHandleRequestForDatabaseContext(bunRouter)

      // After the routes and the view configuration, before the first request:
      // the one moment an application can do work once without racing a reader
      // for it. See `BootHook`.
      await runBootHooks()

      const appEnv = (process.env.APP_ENV ?? '').toLowerCase()
      const production = appEnv === 'production' || process.env.NODE_ENV === 'production'
      const callerSuppliedRoutes = Object.prototype.hasOwnProperty.call(options, 'routes')
      const nativeRoutes = options.nativeRoutes
        ?? (production && !callerSuppliedRoutes && shouldUseNativeRoutesByDefault(bunRouter.routes))

      if ((options as unknown as { tls?: unknown }).tls)
        secureNativeRouteRouters.add(bunRouter)
      else
        secureNativeRouteRouters.delete(bunRouter)

      const server = await bunRouter.serve(nativeRoutes === options.nativeRoutes
        ? options
        : { ...options, nativeRoutes })
      // bun-router registers the server for the peer's address; this records it
      // for the peer's port as well (see peer-socket-store.ts).
      recordPeerSocketSource(server)
      return server
    },

    // Handle a request directly
    handleRequest(req: Request): Promise<Response> {
      return requestCaptureEnabled()
        ? observeHttpRequest(req, () => bunRouter.handleRequest(req))
        : bunRouter.handleRequest(req)
    },

    // Mirror bun-router's introspection: which HTTP methods are registered
    // for `pathname`. Used by the dev dashboard's onRequest gate to decide
    // whether to delegate or fall through to STX page rendering.
    getAllowedMethods(pathname: string, domain?: string): string[] {
      return bunRouter.getAllowedMethods(pathname, domain)
    },

    // Register routes from a package or module file within an optional group
    async register(routePath: string, options?: { prefix?: string, middleware?: MiddlewareReference | MiddlewareReference[] }): Promise<StacksRouterInstance> {
      log.debug(`[router] Register: ${routePath} prefix=${options?.prefix || 'none'}`)
      const callback = async () => {
        await import(routePath)
      }

      if (options?.prefix || options?.middleware) {
        await stacksRouter.group({
          prefix: options.prefix,
          middleware: options.middleware,
        }, callback)
      }
      else {
        await callback()
      }

      return stacksRouter
    },

    // Import routes from route registry
    async importRoutes(): Promise<void> {
      // Load user-defined routes
      log.debug('[router] Loading user routes from registry...')
      try {
        // `app/Routes.ts` is a manifest of which route files to load, not
        // where routes are written, so it is optional: an app whose routes
        // all live in `routes/api.ts` gets the default registry instead of
        // an API server that dies on "Cannot find module".
        const { appRouteRegistry, loadRoutes } = await import('./route-loader')
        await loadRoutes(await appRouteRegistry())
      }
      catch (error) {
        log.error('Failed to load route registry:', error)
        throw error
      }

      // Load ORM-generated API routes.
      //
      // The PACKAGE is tried first, and that ordering is load-bearing. The
      // vendored `storage/framework/orm/routes.ts` is copied into an app once
      // and nothing re-vendors it: `@stacksjs/orm` publishes `dist/routes.js`
      // and no `routes.ts`, so an app that upgrades the package keeps running
      // whatever generator its vendored copy froze at. One app was serving a
      // copy old enough to compare route paths literally, so a generated
      // `PATCH /api/sites/{id}` did not recognise a hand-written
      // `/api/sites/{siteId}` as the same endpoint, registered alongside it,
      // and the hand-written handler's authorization check stopped running
      // (stacksjs/stacks#2364).
      //
      // `core/server/src/start.ts` and `core/api/src/generate-openapi.ts`
      // already resolve it package-first; this path and `defaults/bootstrap.ts`
      // were the two that did not, which is why the same app could be correct
      // under one entrypoint and shadowed under another.
      //
      // The vendored paths remain as fallbacks for a checkout with no built
      // package behind the specifier.
      log.debug('[router] Loading ORM routes...')
      // Held in a variable so the specifier resolves at runtime: a literal one
      // is resolved while transpiling, and an unresolvable literal fails the
      // module rather than throwing where it can be caught.
      const ormRoutesPackage = '@stacksjs/orm/routes'
      let ormRoutesLoaded = false
      try {
        await import(ormRoutesPackage)
        ormRoutesLoaded = true
        log.debug(`[router] ORM routes loaded from ${ormRoutesPackage}`)
      }
      catch (error) {
        log.debug('[router] ORM routes not available from the package, trying the vendored copy\n', error)
      }

      const ormRoutesCandidates = ormRoutesLoaded
        ? []
        : [
            frameworkPath('orm/routes.ts'),
            frameworkPath('core/orm/routes.ts'),
          ]
      for (const candidate of ormRoutesCandidates) {
        try {
          if (await Bun.file(candidate).exists()) {
            await import(candidate)
            ormRoutesLoaded = true
            // Which generator is running is the one fact that made #2364
            // undiagnosable from outside, so say it rather than debug it.
            log.info(`[router] ORM routes loaded from the vendored copy at ${candidate}. `
              + `This file is not refreshed by upgrading @stacksjs/orm - delete it to use the package.`)
            break
          }
        }
        catch (error) {
          // WARN, not debug: a throwing candidate is a real problem. This
          // loader tries the canonical copy first and falls through to the
          // legacy one on ANY error — so a canonical file that throws at
          // import (e.g. a hard `import config/qb.ts` on a project without
          // one) silently serves the STALE legacy copy, and every edit to
          // the canonical file appears to do nothing. Make that visible.
          log.warn(`[router] ORM routes candidate failed to load, falling back to next: ${candidate}\n`, error)
        }
      }
      // The package was already tried first, above: an app scaffolded before the
      // vendored shim was fixed carries one that re-exports `../core/orm/routes`,
      // a directory that exists in this repository and nowhere else, and the
      // package is what it can actually reach.

      if (!ormRoutesLoaded)
        log.warn('[router] No ORM routes candidate loaded - model useApi endpoints are unavailable.')

      // Load routes from discovered packages
      log.debug('[router] Loading discovered package routes...')
      try {
        await stacksRouter.loadDiscoveredRoutes()
      }
      catch (error) {
        log.debug('Package route discovery skipped:', error)
      }

      // Fail-closed boot validation (stacksjs/stacks#1957): every
      // middleware alias referenced by a registered route — including
      // those from discovered pantry packages above — must resolve NOW.
      // A typo'd alias aborts boot instead of serving the route
      // unprotected; the request-time guard in createMiddlewareHandler
      // is the 500 backstop for anything registered after this point.
      await assertRouteMiddlewareResolvable()
    },

    // Load routes from discovered Stacks packages in pantry
    async loadDiscoveredRoutes(): Promise<void> {
      try {
        const manifestPath = storagePath('framework/discovered-packages.json')
        const file = Bun.file(manifestPath)
        if (!(await file.exists())) return

        const manifest = await file.json()
        const packages = manifest?.packages
        if (!packages) return

        for (const [pkgName, meta] of Object.entries(packages) as [string, any][]) {
          const routes = meta?.routes
          if (!routes) continue

          const routeList = Array.isArray(routes) ? routes : [routes]
          // Discovery records where it found the package. Falling back to
          // `pantry/<name>` keeps a manifest written before that field existed
          // working, but it is only ever right for the pantry tree: a package
          // a user installed lives in node_modules, and reading its routes
          // from pantry silently found nothing.
          const pkgDir = meta?.root
            ? projectPath(meta.root)
            : `${projectPath('pantry')}/${pkgName}`

          for (const routeFile of routeList) {
            log.debug(`[router] Discovered route: ${pkgName} → ${routeFile}`)
            const fullPath = routeFile.startsWith('/') ? routeFile : `${pkgDir}/${routeFile}`
            const prefix = meta?.routePrefix
            const middleware = meta?.routeMiddleware

            try {
              await stacksRouter.register(fullPath, { prefix, middleware })
            }
            catch (err) {
              log.warn(`Failed to load routes from package '${pkgName}': ${err}`)
            }
          }
        }
      }
      catch {
        // No manifest or failed to parse — skip silently
      }
    },
  }

  routerCacheIntrospections.set(stacksRouter, {
    routeStates,
    namedRoutes: instanceNamedRoutes,
    redirects: instanceRedirects,
    hasFallback: () => fallbackRouteHandler !== null,
  })

  return stacksRouter
}

/**
 * Seed the CSRF cookie on file-based view responses too.
 *
 * **Every form in a server-rendered Stacks app was refused for a first-time
 * visitor.** Both halves of the seeding exist and both hang off the *route
 * handler* pipeline: `seedCsrfTokenForRender` puts a token on the incoming
 * request so a template can embed it, and `seedCsrfCookieIfMissing` puts the
 * matching cookie on the outgoing response. A file-based view takes neither -
 * bun-router serves it directly - so the page rendered a token the browser had
 * no cookie for, and the first submit came back `CSRF token mismatch`.
 *
 * It is invisible to a test suite. A request carrying a Bearer token bypasses
 * the check by design, and that is how integration tests authenticate, so the
 * suite passes while every human interaction fails. The application that found
 * this had a hundred passing tests and not one working form.
 *
 * Wrapped around `handleRequest` rather than added as a middleware, because a
 * middleware runs on the route pipeline and that is the pipeline a view does not
 * take. It cannot go in the serve options either: bun-router's `serve()`
 * overwrites `fetch` with its own bound `handleRequest`, so anything passed
 * there is discarded.
 *
 * Safe methods only, and only when the request carried no token of its own:
 * anything else is a live session whose token must not be rotated mid-flight.
 */
function wrapHandleRequestForCsrf(bunRouter: Router): void {
  const router = bunRouter as Router & { _csrfSeedingWrapped?: boolean, handleRequest: (req: Request) => Promise<Response> }

  // `serve()` can be called more than once in a process - a test that boots a
  // server per file does exactly that - and wrapping twice would append two
  // Set-Cookie headers carrying different tokens.
  if (router._csrfSeedingWrapped)
    return

  const original = router.handleRequest.bind(router)

  const handleUnseededSafeRequest = async (request: Request, rendersCsrf: boolean, cookieHeader: string): Promise<Response> => {
    /*
     * Seeded *before* a browser document render, not only after it.
     *
     * A template reads cookies off the incoming request, so a first-time
     * visitor whose request carries none renders an empty token no matter what
     * the response sets afterwards - and their first submit fails. Putting it
     * on the request first is what makes that first form usable; the response
     * half below then stores the same value in the browser. API-shaped GETs
     * only need the response cookie, so they skip this request mutation.
     */
    if (rendersCsrf && requestMayRenderHtml(request)) {
      const seeding = seedCsrfTokenForRender(request as Request & { _csrfToken?: string }, cookieHeader)
      if (seeding) await seeding
    }
    ;(request as unknown as Record<symbol, unknown>)[CSRF_SEEDED_BY_HANDLE_REQUEST] = true

    const response = await original(request)

    // A response a CDN may hand to everyone must not carry one visitor's token.
    if (!response || sharedCacheableResponse(response))
      return response

    try {
      const mod = loadCsrfModule()
      const csrf = mod instanceof Promise ? await mod : mod
      if (!csrf)
        return response

      return csrf.seedCsrfCookieIfMissing(
        request,
        response,
        // The value a render already embedded, when the route pipeline ran and
        // seeded one. Reused rather than regenerated: two independent tokens
        // put one value in the form and another in the browser, which fails
        // exactly the way no token at all does.
        (request as Request & { _csrfToken?: string })._csrfToken,
      )
    }
    catch (err) {
      // No CSRF middleware in this project's defaults, or it could not be read.
      // Reported rather than swallowed: a cookie that quietly stops being set
      // turns every form in the product into a button that does nothing.
      log.warn('[router] CSRF cookie seeding failed on the view path', { error: err })

      return response
    }
  }

  const handleSafeRequest = (request: Request, rendersCsrf: boolean): Promise<Response> => {
    const cookieHeader = request.headers.get('cookie') ?? ''
    if (hasCsrfCookie(cookieHeader)) {
      if (rendersCsrf && requestMayRenderHtml(request)) {
        const seeding = seedCsrfTokenForRender(request as Request & { _csrfToken?: string }, cookieHeader)
        if (seeding) {
          return seeding.then(() => {
            ;(request as unknown as Record<symbol, unknown>)[CSRF_SEEDED_BY_HANDLE_REQUEST] = true
            return original(request)
          })
        }
      }
      ;(request as unknown as Record<symbol, unknown>)[CSRF_SEEDED_BY_HANDLE_REQUEST] = true
      return original(request)
    }
    return handleUnseededSafeRequest(request, rendersCsrf, cookieHeader)
  }

  router.handleRequest = (request: Request): Promise<Response> => {
    const method = request.method
    if (method === 'GET' || method === 'HEAD')
      return handleSafeRequest(request, true)
    if (method === 'OPTIONS')
      return handleSafeRequest(request, false)
    return original(request)
  }

  router._csrfSeedingWrapped = true
}

/**
 * Tell the file-based view renderer where this application keeps its templates.
 *
 * Two different programs render `.stx` in a Stacks app and they were not
 * agreeing. `buddy dev` and the production server go through
 * `bun-plugin-stx`'s own `serve()`, which is handed the components, layouts and
 * partials directories explicitly. `route.serve()` goes through bun-router's
 * file routing, which was handed nothing - so its components directory fell
 * back to `<viewsDir>/components`, and `resources/components`, where every
 * Stacks app actually keeps them, was never looked in.
 *
 * The failure is silent in the direction that hides bugs. The page still
 * answers 200; the component is replaced inline with
 * `[Error loading component: ENOENT ...]`. So a test that boots the router and
 * asserts on rendered HTML cannot see any component at all, and reads as though
 * the feature under test were missing rather than the harness.
 *
 * Only fills in what has not been set: an application that called
 * `route.bunRouter.views(...)` itself has said something more specific, and
 * this must not overwrite it.
 *
 * **It deliberately does not set `viewsPath`.** Naming one switches on
 * file-based route discovery, which walks the whole views tree - so an
 * application that never asked for file routing would start doing it because a
 * directory happened to exist. Where the views are is already decided
 * elsewhere; the only thing missing was where the *components* are.
 */
export function configureViewDirectories(bunRouter: Router): void {
  const router = bunRouter as Router & { _fileRoutingConfig?: Record<string, unknown>, views?: (config: Record<string, unknown>) => unknown }

  if (typeof router.views !== 'function')
    return

  // Already configured by the application, or file routing deliberately off.
  const existing = router._fileRoutingConfig
  if (existing && Object.keys(existing).length > 0)
    return

  // Nothing to configure for an application with no views at all.
  if (!existsSync(projectPath('resources/views')))
    return

  // `resources/views/layouts` is where the scaffold puts them now;
  // `resources/layouts` is the older location and still in use. Whichever
  // exists is the answer, and the production server picks between them the
  // same way.
  const layouts = [projectPath('resources/views/layouts'), projectPath('resources/layouts')].find(existsSync)
  const partials = [projectPath('resources/views/partials'), projectPath('resources/partials')].find(existsSync)
  const components = [projectPath('resources/components'), projectPath('resources/views/components')].find(existsSync)

  router.views({
    ...(components ? { componentsDir: components } : {}),
    ...(layouts ? { layoutsDir: layouts } : {}),
    ...(partials ? { partialsDir: partials } : {}),
  })
}

/**
 * Stop the API server answering page routes.
 *
 * bun-router discovers `.stx` files on its own: with no views configured at
 * all it falls back to `detectViewsDirectory()`, finds `resources/views`
 * because the directory happens to exist, and mounts a GET route for every
 * template under it. The API server therefore serves the whole site, on the
 * port whose banner says "API server ready".
 *
 * Those pages cannot work. The API process has no static-asset handling and no
 * CSS pipeline, so the HTML it emits references images that 404 on that port
 * and carries no stylesheet - a page that only renders correctly when fetched
 * through a different server. Nothing needs it either: in dev the views server
 * renders pages and proxies `/api/**` here, and in production `buddy serve`
 * does the same. The API server is the proxy *target* in both.
 *
 * It is also actively misleading, which is how it was found
 * (stacksjs/stacks#2314). A page answering 200 at a path the developer never
 * routed reads as "my route was overridden", when the route was in fact mounted
 * somewhere else entirely.
 *
 * Declared routes were never at risk - bun-router skips a discovered view when
 * a GET route already exists at that path - so this changes nothing for any
 * path that answers today.
 *
 * An application that called `route.bunRouter.views(...)` itself has asked for
 * file routing and is left alone; that is the escape hatch for anyone serving
 * pages from this process on purpose, and it is the same "said something more
 * specific" rule {@link configureViewDirectories} follows. Route files run
 * before this does, so asking for it from `routes/*.ts` works.
 *
 * The two functions are coupled and the coupling is bun-router's, not ours:
 * `serve()` calls {@link configureViewDirectories} after this, and that only
 * backs off because `disableFileRouting()` happens to leave a non-empty
 * `_fileRoutingConfig` behind. Were that flag ever to move to a field of its
 * own, `configureViewDirectories` would overwrite the config and re-mount every
 * template. `api-view-routing.test.ts` drives both, in that order, so the
 * upgrade that changes it fails a test rather than quietly restoring the site
 * to the API port.
 *
 * @returns whether file routing was switched off by this call.
 */
export function disableViewRouting(bunRouter: Router): boolean {
  const router = bunRouter as Router & {
    _fileRoutingConfig?: Record<string, unknown>
    disableFileRouting?: () => unknown
  }

  // Older bun-router, or a stand-in in a test. Nothing to switch off.
  if (typeof router.disableFileRouting !== 'function')
    return false

  // The application configured views itself. Leave it alone.
  const existing = router._fileRoutingConfig
  if (existing && Object.keys(existing).length > 0)
    return false

  router.disableFileRouting()

  return true
}

export interface HealthRouteOptions {
  /** Optional application identifier included as `app` in readiness/liveness bodies. */
  app?: string
  /** Optional extra facts merged into the readiness JSON body (never alters status code). */
  extra?: Record<string, unknown> | (() => Record<string, unknown> | Promise<Record<string, unknown>>)
  /** Additional GET paths (e.g. `['/health']`) that alias the readiness endpoint without clobbering user routes. */
  aliasPaths?: readonly string[]
}

export interface StacksRouterInstance {
  bunRouter: Router
  routes: Route[]
  /**
   * Register final response bytes for Bun's direct static dispatch.
   *
   * This deliberately bypasses the fetch handler and every Stacks request
   * facility: middleware, request IDs, CSRF, cookies, rate limits, request
   * context, response headers, compression, and response formatting do not
   * run. The supplied Response must already contain the final status, headers,
   * and body. The router instance is returned rather than a route chain so
   * bypassed behavior cannot be attached accidentally.
   */
  staticResponse: (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS',
    path: string,
    response: Response,
  ) => StacksRouterInstance
  /*
   * Two call signatures each, and the order matters. The first types an inline
   * arrow's request from the path literal; the second accepts every other
   * handler form unchanged. One parameter typed as the union would type
   * neither - see `TypedInlineRouteHandler`.
   */
  get: {
    <TPath extends string>(path: TPath, handler: TypedInlineRouteHandler<TPath>): ChainableRoute
    (path: string, handler: StacksHandler): ChainableRoute
  }
  post: {
    <TPath extends string>(path: TPath, handler: TypedInlineRouteHandler<TPath>): ChainableRoute
    (path: string, handler: StacksHandler): ChainableRoute
  }
  put: {
    <TPath extends string>(path: TPath, handler: TypedInlineRouteHandler<TPath>): ChainableRoute
    (path: string, handler: StacksHandler): ChainableRoute
  }
  patch: {
    <TPath extends string>(path: TPath, handler: TypedInlineRouteHandler<TPath>): ChainableRoute
    (path: string, handler: StacksHandler): ChainableRoute
  }
  delete: {
    <TPath extends string>(path: TPath, handler: TypedInlineRouteHandler<TPath>): ChainableRoute
    (path: string, handler: StacksHandler): ChainableRoute
  }
  options: {
    <TPath extends string>(path: TPath, handler: TypedInlineRouteHandler<TPath>): ChainableRoute
    (path: string, handler: StacksHandler): ChainableRoute
  }
  /** Register a GET route that renders a view template with optional data. */
  view: (path: string, viewName: string, data?: Record<string, unknown>) => ChainableRoute
  /** Register a route responding to all standard HTTP methods. */
  any: {
    <TPath extends string>(path: TPath, handler: TypedInlineRouteHandler<TPath>): ChainableRoute
    (path: string, handler: StacksHandler): ChainableRoute
  }
  /** Register a global regex constraint for a route parameter across all routes on this router. */
  pattern: (param: string, regex: string | RegExp) => StacksRouterInstance
  /** Register multiple global parameter regex constraints at once. */
  patterns: (map: Record<string, string | RegExp>) => StacksRouterInstance
  /** Group routes restricted to a hostname pattern (e.g. `'{tenant}.example.com'`). */
  domain: (pattern: string, callback: () => void | Promise<void>) => StacksRouterInstance | Promise<StacksRouterInstance>
  /** Group routes sharing a controller class, object, or action prefix. */
  controller: (controller: ControllerReference, callback: () => void | Promise<void>) => StacksRouterInstance | Promise<StacksRouterInstance>
  /**
   * Send `from` to `to` (Laravel's `Route::redirect`), 302 unless a status is
   * given. In a root-mounted route file (`app/Routes.ts` `web`, or `prefix: ''`)
   * this redirects a page path: `generate:types` records it and the views
   * server answers it, with no proxy rule.
   */
  redirect: (from: string, to: string, status?: RedirectStatus) => ChainableRoute
  /** `redirect(from, to, 301)`: Laravel's `Route::permanentRedirect`. */
  permanentRedirect: (from: string, to: string) => ChainableRoute
  group: (options: GroupOptions, callback: () => void | Promise<void>) => StacksRouterInstance | Promise<StacksRouterInstance>
  /**
   * Register a versioned API route group (e.g. `route.version('v1', () => { ... })`
   * or `route.version('v1', { deprecate: { sunset: '2027-01-01', successor: '/v2' } }, () => { ... })`).
   */
  version: {
    (version: string, callback: () => void | Promise<void>): StacksRouterInstance | Promise<StacksRouterInstance>
    (version: string, options: Omit<GroupOptions, 'version'>, callback: () => void | Promise<void>): StacksRouterInstance | Promise<StacksRouterInstance>
  }
  /*
   * Generic in the base AND in `only`/`except`, so the check can ask about the
   * exact set of files this call will register. `readonly TOnly[]` rather than
   * `ResourceAction[]` is what makes `only: ['index', 'show']` infer as the
   * literals `'index' | 'show'` instead of widening to the whole union.
   */
  resource: <TBase extends string, TOnly extends ResourceAction = never, TExcept extends ResourceAction = never>(
    name: string,
    handler: TBase & ResourceBaseCheck<TBase, ActiveResourceActions<TOnly, TExcept>>,
    options?: {
      only?: readonly TOnly[]
      except?: readonly TExcept[]
      middleware?: MiddlewareReference | MiddlewareReference[]
    },
  ) => StacksRouterInstance
  /** Register API CRUD resource routes (index, store, show, update [PUT/PATCH], destroy). */
  apiResource: (name: string, handler: string, options?: ResourceRouteOptions) => StacksRouterInstance
  /** Register multiple API resources from a `{ [name]: handler }` map. */
  apiResources: (map: Record<string, string>, options?: ResourceRouteOptions) => StacksRouterInstance
  /** Register singleton resource routes without `{id}` (show, edit, update, optional creatable/destroyable). */
  singleton: (name: string, handler: string, options?: SingletonRouteOptions) => StacksRouterInstance
  /** Register API singleton resource routes without `{id}` or HTML form routes. */
  apiSingleton: (name: string, handler: string, options?: SingletonRouteOptions) => StacksRouterInstance
  match: {
    <TPath extends string>(methods: string[], path: TPath, handler: TypedInlineRouteHandler<TPath>): ChainableRoute
    (methods: string[], path: string, handler: StacksHandler): ChainableRoute
  }
  /**
   * Register a fallback handler invoked whenever an incoming request matches
   * no registered route (Laravel's `Route::fallback(...)`).
   */
  fallback: (handler: StacksHandler) => ChainableRoute
  /**
   * Register an explicit route model binding for `param` (accepts either a
   * resolver function or a bindable ORM model class/object).
   */
  model: (param: string, resolver: RouteModelResolver | BindableModelLike) => StacksRouterInstance
  /**
   * Register an explicit custom route parameter binder (alias of `model`).
   */
  bind: (param: string, resolver: RouteModelResolver | BindableModelLike) => StacksRouterInstance
  health: (options?: HealthRouteOptions) => StacksRouterInstance
  /** Lazily mount signed on-the-fly image transforms (`@stacksjs/image`) under `prefix` (default `'/_img'`). */
  imageTransform: (prefix?: string, options?: ImageTransformRouteOptions) => StacksRouterInstance
  /** Lazily mount tus 1.0.0 resumable uploads (`@stacksjs/storage`) under `prefix` (default `'/tus'`). */
  tus: (prefix?: string, options?: TusRouteOptions) => StacksRouterInstance
  /** Lazily mount the Oh Dear application health check endpoint (`@stacksjs/health`) at `path` (default `'/__ohdear'`). */
  ohDearHealth: (path?: string, options?: OhDearHealthRouteOptions) => StacksRouterInstance
  use: (middleware: ActionHandler | BunMiddlewareHandler) => StacksRouterInstance
  register: (routePath: string, options?: { prefix?: string, middleware?: MiddlewareReference | MiddlewareReference[] }) => Promise<StacksRouterInstance>
  /**
   * Work to do once, after the routes load and before the first request.
   *
   * The moment an application can prepare something without racing a reader
   * for it - warming a cache, loading grammars, opening a connection. A hook
   * that throws is logged and the boot continues; see `BootHook`.
   */
  booting: (name: string, run: () => void | Promise<void>) => StacksRouterInstance
  /**
   * Work to do when the server is told to stop: closing what would otherwise
   * outlive the process or end unrecorded. Run alongside the drain, inside
   * the shutdown grace window; see `ShutdownHook`.
   */
  stopping: (name: string, run: () => void | Promise<void>) => StacksRouterInstance
  serve: (options?: ServerOptions) => Promise<Server<unknown>>
  handleRequest: (req: Request) => Promise<Response>
  /**
   * Returns the HTTP methods registered for `pathname`. Empty array means
   * no route is registered. Useful for upstream gates (e.g. dev servers
   * that want to fall through to a static-file/page renderer when
   * bun-router has nothing to say) and for distinguishing 404 from 405:
   * non-empty + method-not-included = 405.
   */
  getAllowedMethods: (pathname: string, domain?: string) => string[]
  importRoutes: () => Promise<void>
  loadDiscoveredRoutes: () => Promise<void>
}

// Create and export a default router instance.
//
// Promoted to a process-global singleton (keyed by a well-known Symbol) so
// that if two physically distinct @stacksjs/router modules ever load in one
// process — the dist-only-app-that-also-vendors-core split of
// stacksjs/stacks#1975 / #1982 — they SHARE one route table instead of
// registering user routes on one instance while the server serves another's
// (empty) table (every route 404s). In the normal single-instance case `??=`
// runs createStacksRouter() exactly once, so this is byte-identical to the
// previous module-local singleton. Pairs with the request-context ALS, which
// is globalized the same way so request state is shared across copies too.
const ROUTE_SINGLETON_KEY = Symbol.for('@stacksjs/router:route-singleton')
export const route: StacksRouterInstance = ((globalThis as Record<symbol, unknown>)[ROUTE_SINGLETON_KEY] ??= createStacksRouter()) as StacksRouterInstance

// Promise-based route loading to prevent race conditions under concurrency
let routesLoadPromise: Promise<void> | null = null

/**
 * Per-request read-routing context.
 *
 * The database package tracks writes per async context so that a request
 * which reads back what it just wrote is never served from a read replica
 * (replication is asynchronous, so the row may not be there yet). That
 * tracking only works if something establishes the context at the request
 * boundary — without this, `contextHasWritten()` has no store to consult,
 * always reports false, and every read routes to a replica including the
 * one immediately following a write. The safety rule would be dead code.
 *
 * Loaded lazily rather than imported: `@stacksjs/database` already depends
 * on `@stacksjs/router`, so a static import here would close a package
 * cycle. The dynamic import is resolved once and cached, and the fallback
 * is a plain pass-through so a build without the database package (or an
 * older one) still serves requests.
 */
type ContextDispatcher = <T, A>(fn: (arg: A) => T, arg: A) => T
type ContextRunner = <T>(fn: () => T) => T
interface DatabaseRoutingApi {
  runInDatabaseRoutingContext?: ContextDispatcher
  withDatabaseRoutingContext?: ContextRunner
  withRoutingContext?: ContextRunner
}
let routingContextDispatcher: ContextDispatcher | null = null

const databaseContextWrappedRouters = new WeakSet<Router>()

type NativeRouteHandler = (request: Request) => Response | Promise<Response>
type NativeRouteTable = Record<string, Record<string, NativeRouteHandler>>
type NativeResponseFinalizer = (response: Response, request: Request) => Response | Promise<Response>

interface NativeRouterInternals {
  routes: Route[]
  globalMiddleware: unknown[]
  enhanceRequest: (request: Request, params?: Record<string, string>) => EnhancedRequest
  applyModifiedCookies: (response: Response, request: EnhancedRequest) => Response
  errorHandler?: (error: Error) => Response | Promise<Response>
}

function applyDirectNativeCookies(router: NativeRouterInternals, response: Response, request: EnhancedRequest): Response {
  const cookieChanges = request as EnhancedRequest & {
    _cookiesToSet?: unknown[]
    _cookiesToDelete?: unknown[]
  }
  return cookieChanges._cookiesToSet?.length || cookieChanges._cookiesToDelete?.length
    ? router.applyModifiedCookies(response, request)
    : response
}

/**
 * A direct native route's 500 when the router has no error handler, in the
 * standard error shape. It sent the raw `error.message` with wildcard CORS
 * headers whatever the app's policy said (stacksjs/stacks#3361); the cause is
 * logged by the caller, and CORS is the post-response wrapper's job, as it is
 * for every other error.
 */
export function nativeRouteErrorResponse(): Response {
  return new Response(JSON.stringify(internalServerErrorBody()), { status: 500, headers: createJsonSecurityHeaders() })
}

function handleDirectNativeRouteError(router: NativeRouterInternals, error: unknown): Response | Promise<Response> {
  console.error('Error handling request:', error)
  return router.errorHandler
    ? router.errorHandler(error instanceof Error ? error : new Error(String(error)))
    : nativeRouteErrorResponse()
}

function directNativePath(path: string): string | undefined {
  const segments = path.split('/')
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]
    if (!segment)
      continue
    const parameter = segment.match(/^\{([A-Z_$][\w$]*)\}$/i)
    if (parameter) {
      segments[index] = `:${parameter[1]}`
      continue
    }
    if (segment.includes('{') || segment.includes(':') || segment.includes('*'))
      return
  }
  return segments.join('/')
}

/**
 * Bun-router's generic native adapter is intentionally async because it
 * supports every handler and middleware shape. Stacks has already compiled
 * its own route pipeline, so routes with no bun-router middleware can
 * invoke that handler directly while retaining request context, errors, and
 * response-cookie handling.
 */
function buildDirectNativeHandlers(
  router: Router,
  finalizeResponse: NativeResponseFinalizer,
  csrfEnabled: boolean,
  secureTransport: boolean,
): Map<string, NativeRouteHandler> {
  const nativeRouter = router as unknown as NativeRouterInternals
  const handlers = new Map<string, NativeRouteHandler>()
  if (nativeRouter.globalMiddleware.length !== 0)
    return handlers

  // bun-router's own ambient scope answers `getCurrentRequest()` for code that
  // imported it from there rather than from here. With the Stacks scope off,
  // both are off, so entering this one buys a handler nothing.
  const enterBunRouterContext: typeof runWithBunRouterRequest = routersWithoutRequestContext.has(router)
    ? ((_req, fn) => fn()) as typeof runWithBunRouterRequest
    : runWithBunRouterRequest

  for (const route of nativeRouter.routes) {
    if (
      !isNativeRouteMethod(route.method)
      || route.nativeDispatch === false
      || (route.constraints && Object.keys(route.constraints).length > 0)
      || (route.middleware?.length ?? 0) !== 0
      || typeof route.handler !== 'function'
      || !stacksRouteHandlers.has(route.handler as RouteHandlerFn)
    ) {
      continue
    }

    const handler = route.handler as RouteHandlerFn
    const nativePath = directNativePath(route.path)
    if (!nativePath)
      continue
    const key = `${route.method}:${nativePath}`
    if (handlers.has(key))
      continue

    const safeCsrfMethod = csrfEnabled && (route.method === 'GET' || route.method === 'HEAD' || route.method === 'OPTIONS')
    handlers.set(key, (request) => {
      const requestMarkers = request as unknown as Record<symbol, unknown>
      if (safeCsrfMethod) {
        const cookie = request.headers.get('cookie') ?? ''
        if (hasCsrfCookie(cookie)) {
          requestMarkers[CSRF_SEEDED_BY_HANDLE_REQUEST] = true
          requestMarkers[NATIVE_DIRECT_ROUTE_REQUEST] = true
        }
        else {
          requestMarkers[CSRF_SECURE_TRANSPORT] = secureTransport
        }
      }
      else {
        requestMarkers[NATIVE_DIRECT_ROUTE_REQUEST] = true
      }

      const nativeParams = (request as Request & { params?: Record<string, string> }).params ?? {}
      const enhancedRequest = nativeRouter.enhanceRequest(request, nativeParams)
      enhancedRequest.route = route

      return enterBunRouterContext(enhancedRequest, () => {
        try {
          const response = handler(enhancedRequest)
          return response instanceof Response
            ? finalizeResponse(applyDirectNativeCookies(nativeRouter, response, enhancedRequest), request)
            : response.then(
                result => finalizeResponse(applyDirectNativeCookies(nativeRouter, result, enhancedRequest), request),
                (error) => {
                  const result = handleDirectNativeRouteError(nativeRouter, error)
                  return result instanceof Response
                    ? finalizeResponse(result, request)
                    : result.then(response => finalizeResponse(response, request))
                },
              )
        }
        catch (error) {
          const result = handleDirectNativeRouteError(nativeRouter, error)
          return result instanceof Response
            ? finalizeResponse(result, request)
            : result.then(response => finalizeResponse(response, request))
        }
      })
    })
  }
  return handlers
}

/**
 * Bun's native route table bypasses `handleRequest`, which is normally the
 * database routing boundary. Decorate the generated handlers instead of the
 * shared dispatcher so fetch-routed requests keep exactly one context while
 * native requests gain the one they were missing.
 */
function wrapNativeRoutesForDatabaseContext(router: Router, dispatchInRoutingContext: ContextDispatcher): void {
  const nativeRouter = router as Router & {
    _nativeDatabaseContextWrapped?: boolean
    _buildNativeRoutes?: () => NativeRouteTable | null
  }
  if (nativeRouter._nativeDatabaseContextWrapped || typeof nativeRouter._buildNativeRoutes !== 'function')
    return

  const buildNativeRoutes = nativeRouter._buildNativeRoutes.bind(nativeRouter)
  nativeRouter._buildNativeRoutes = () => {
    const routes = buildNativeRoutes()
    if (!routes)
      return routes

    const compression = (nativeRouter.config as unknown as {
      compression?: Parameters<typeof applyResponseCompression>[2]
    }).compression
    const compressionDisabled = compression?.enabled === false
    const compressionThreshold = compression?.threshold ?? 1024
    const finalizeResponse: NativeResponseFinalizer = (response, request) => {
      const frameworkResponse = response as unknown as Record<symbol, unknown>
      const bodySizeUpperBound = frameworkResponse[FRAMEWORK_RESPONSE_BODY_SIZE_UPPER_BOUND]
      if (compressionDisabled || (typeof bodySizeUpperBound === 'number' && bodySizeUpperBound < compressionThreshold))
        return response
      if (bodySizeUpperBound === undefined) {
        const declaredLength = response.headers.get('content-length')
        if (declaredLength !== null) {
          const length = Number(declaredLength)
          if (Number.isSafeInteger(length) && length >= 0 && length < compressionThreshold)
            return response
        }
      }
      return applyResponseCompression(response, request, compression)
    }
    const secureTransport = secureNativeRouteRouters.has(router)
    const csrfEnabled = csrfEnabledNativeRouteRouters.has(router)
    const directHandlers = buildDirectNativeHandlers(router, finalizeResponse, csrfEnabled, secureTransport)

    for (const [path, methods] of Object.entries(routes)) {
      for (const [method, handler] of Object.entries(methods)) {
        const safeMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS'
        const directDispatch = directHandlers.get(`${method}:${path}`)
          ?? (method === 'HEAD' ? directHandlers.get(`GET:${path}`) : undefined)
        if (directDispatch) {
          methods[method] = request => dispatchInRoutingContext(directDispatch, request)
          continue
        }

        methods[method] = (request) => {
          if (safeMethod && csrfEnabled) {
            const cookie = request.headers.get('cookie') ?? ''
            const markedRequest = request as unknown as Record<symbol, unknown>
            if (hasCsrfCookie(cookie)) {
              markedRequest[CSRF_SEEDED_BY_HANDLE_REQUEST] = true
            }
            else {
              markedRequest[CSRF_SECURE_TRANSPORT] = secureTransport
            }
          }
          const response = dispatchInRoutingContext(handler, request)
          return response instanceof Response
            ? finalizeResponse(response, request)
            : response.then(resolved => finalizeResponse(resolved, request))
        }
      }
    }
    if (requestCaptureEnabled()) {
      for (const methods of Object.values(routes)) {
        for (const [method, handler] of Object.entries(methods))
          methods[method] = request => observeHttpRequest(request, () => handler(request))
      }
    }
    return routes
  }
  nativeRouter._nativeDatabaseContextWrapped = true
}

async function wrapHandleRequestForDatabaseContext(router: Router): Promise<void> {
  if (databaseContextWrappedRouters.has(router)) return
  const dispatchInRoutingContext = await getRoutingContextDispatcher()
  // Concurrent serve() calls can resolve the runner together.
  if (databaseContextWrappedRouters.has(router)) return
  wrapNativeRoutesForDatabaseContext(router, dispatchInRoutingContext)
  const original = router.handleRequest.bind(router)
  router.handleRequest = request => requestCaptureEnabled()
    ? observeHttpRequest(request, () => dispatchInRoutingContext(original, request))
    : dispatchInRoutingContext(original, request)
  databaseContextWrappedRouters.add(router)
}

async function getRoutingContextDispatcher(): Promise<ContextDispatcher> {
  if (!routingContextDispatcher) {
    try {
      // The root barrel also evaluates migrations, seeders, and every driver.
      // This public subpath owns the request context without loading database
      // config, drivers, or query builders into every HTTP server process.
      let database = await import('@stacksjs/database/replicas') as unknown as DatabaseRoutingApi
      if (typeof database.runInDatabaseRoutingContext !== 'function' && typeof database.withDatabaseRoutingContext !== 'function')
        database = await import('@stacksjs/database/runtime') as unknown as DatabaseRoutingApi
      const dispatcher = database.runInDatabaseRoutingContext
      const runner = database.withDatabaseRoutingContext ?? database.withRoutingContext
      routingContextDispatcher = typeof dispatcher === 'function'
        ? dispatcher
        : typeof runner === 'function'
          ? ((fn, arg) => runner(() => fn(arg)))
          : ((fn, arg) => fn(arg))
    }
    catch {
      // No database package available — routing is moot, so run unwrapped.
      routingContextDispatcher = (fn, arg) => fn(arg)
    }
  }
  return routingContextDispatcher
}

/**
 * Handle a server request through the router
 * This is the main entry point for the Stacks server
 */
export function serverResponse(request: Request, _body?: string): Promise<Response> {
  if (routingContextDispatcher)
    return routingContextDispatcher(handleServerRequest, request)

  return dispatchServerRequestAfterContextInit(request)
}

async function dispatchServerRequestAfterContextInit(request: Request): Promise<Response> {
  const dispatchInRoutingContext = await getRoutingContextDispatcher()
  // The context must wrap the whole handler, not just the dispatch: a write
  // in a controller has to be visible to a read later in the same request,
  // and AsyncLocalStorage carries the store across every await inside.
  return dispatchInRoutingContext(handleServerRequest, request)
}

let handleServerRequest: (request: Request) => Promise<Response> = handleServerRequestBeforeRoutes

async function handleServerRequestBeforeRoutes(request: Request): Promise<Response> {
  // Load routes on first request — use a shared promise to prevent double-loading
  if (!routesLoadPromise) {
    log.debug('[router] Loading routes for first time...')
    routesLoadPromise = route.importRoutes().catch((err) => {
      routesLoadPromise = null
      throw err
    })
  }
  await routesLoadPromise
  handleServerRequest = handleLoadedServerRequest
  return handleLoadedServerRequest(request)
}

/** bun-router's 404 for a path no route matches names the path and method; a route's own 404 does not. */
function isUnmatchedRouteBody(text: string, path: string, method: string): boolean {
  return text === JSON.stringify({ success: false, message: 'Not Found', path, method })
    || text === JSON.stringify({ error: 'Not Found', path, method })
}

/**
 * Whether `response` is the router saying no route matches `request`, as
 * opposed to a route answering 404 itself (a record that is not there). A
 * host that serves something else beside the app's routes, such as a desktop
 * web view's pages, passes such a request on (stacksjs/stacks#3368).
 */
export async function isUnmatchedRouteResponse(response: Response, request: Request): Promise<boolean> {
  if ((response as unknown as Record<symbol, unknown>)[ENRICHED_NOT_FOUND_RESPONSE] === true)
    return true
  if (response.status !== 404 || !response.headers.get('content-type')?.includes('json'))
    return false
  const { pathname } = new URL(request.url)
  return isUnmatchedRouteBody(await response.clone().text(), pathname, request.method)
}

async function handleLoadedServerRequest(request: Request): Promise<Response> {
  const response = await route.handleRequest(request)

  // bun-router has already attached the requested path and method to this
  // response. Trust its public marker instead of cloning and parsing the body
  // on every framework-generated 404.
  if ((response as unknown as Record<symbol, unknown>)[ENRICHED_NOT_FOUND_RESPONSE] === true)
    return response

  // Enrich generic 404s with the requested path so client-side debugging
  // (typo'd endpoint, missing route in api.ts, stale SPA cache) is one
  // grep away. Only rewrite the framework's default `Not Found` body —
  // user 404s with their own message stay untouched.
  if (response.status === 404 && response.headers.get('content-type')?.includes('json')) {
    try {
      const url = new URL(request.url)
      const path = url.pathname
      const method = request.method
      const text = await response.clone().text()
      if (isUnmatchedRouteBody(text, path, method))
        return response

      const body = JSON.parse(text)
      const isGeneric = body?.message === 'Not Found' || body?.error === 'Not Found'
      if (isGeneric) {
        const enriched = {
          ...body,
          path,
          method,
        }
        const newHeaders = new Headers(response.headers)
        newHeaders.delete('content-length')
        return new Response(JSON.stringify(enriched), {
          status: 404,
          headers: newHeaders,
        })
      }
    }
    catch { /* not parseable JSON — leave the original response alone */ }
  }

  return response
}

// Export serve function that uses the default router
export async function serve(options: ServerOptions = {}): Promise<Server<unknown>> {
  return route.serve(options)
}
