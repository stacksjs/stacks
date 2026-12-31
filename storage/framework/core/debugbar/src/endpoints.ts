/**
 * Everything under `/__debugbar/`, `/__telescope`, and `/__pulse`.
 *
 * Served by the process that renders pages, since that is the origin the
 * browser is on. Each request is checked the same way before it is routed:
 * the debugbar must be running, and the client must be local (or explicitly
 * authorized via `authorize` / `allowedIps` when `allowRemote: true`).
 *
 * For production Pulse APM dashboards, use the standalone `handlePulseRequest`
 * handler which is decoupled from `bootDebugbar` and requires an explicit
 * `authorize` callback in production.
 */
import type { DebugbarUser } from '@stacksjs/types'
import type { PulseRecorder, PulseSnapshot } from './pulse'
import type { DebugbarRuntime } from './runtime'
import type { DebugbarAuthorizeFn, DebugbarEntryStatus, DebugbarEntryType, SignInAsListing } from './types'
import { clientBundle } from './assets'
import { isRecordId, withoutCollection } from './context'
import { authorizeDebugbarRequest, isLocalRequest, isSameOriginRequest, tokensMatch } from './guard'
import { Pulse, renderPulseDashboardHtml } from './pulse'
import { debugbarToken } from './runtime'
import { isProductionEnvironment } from './state'
import { pruneDebugbarEntries, queryDebugbarEntries, renderTelescopeDashboardHtml } from './telescope'
import { describeUser, forgetResolvedUsers, resolveRequestUser } from './user'

export const DEBUGBAR_PREFIX = '/__debugbar/'
export const TELESCOPE_PREFIX = '/__telescope'
export const PULSE_PREFIX = '/__pulse'
export const DEBUGBAR_TOKEN_HEADER = 'x-debugbar-token'

export const DASHBOARD_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"

/** The three things "Sign in as" needs from `@stacksjs/auth`. */
export interface SignInAuth {
  Auth: { loginUsingId: (id: number, options?: { recordSignIn?: boolean }) => Promise<{ user: unknown, token: unknown } | null> }
  authCookie: (token: string, options?: { secure?: boolean }) => string
  clearAuthCookie: (options?: { secure?: boolean }) => string
}

export interface EndpointContext {
  /** The socket peer, `null` when it could not be resolved. See `isLocalRequest`. */
  peer?: string | null
  /** Stands in for `@stacksjs/auth`. For tests. */
  auth?: () => Promise<SignInAuth>
  /** Optional Pulse recorder stand-in for tests or isolated instances. */
  pulse?: { snapshot: (limit?: number) => PulseSnapshot }
}

export interface HandlePulseRequestOptions {
  /**
   * Explicit authorization gate for `/__pulse` and `/__pulse/snapshot`.
   * REQUIRED in production — fails closed with 403 if omitted in production.
   */
  authorize?: DebugbarAuthorizeFn
  /** Pulse recorder instance to read snapshots from (defaults to the `Pulse` singleton). */
  pulse?: Pick<PulseRecorder, 'snapshot'>
  /** Socket peer address used for loopback checks in non-production when `authorize` is not set. */
  peer?: string | null
  /** Mount path prefix (default: `'/__pulse'`). */
  prefix?: string
  /** Environment override for testing production gating. */
  env?: Record<string, string | undefined>
  /** App environment override for testing production gating. */
  appEnv?: string
}

function loadAuth(context: EndpointContext): Promise<SignInAuth> {
  return context.auth ? context.auth() : import('@stacksjs/auth') as unknown as Promise<SignInAuth>
}

const BASE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  // No page of another origin may embed or read anything served here.
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Robots-Tag': 'noindex',
}

const DASHBOARD_HTML_HEADERS: Record<string, string> = {
  ...BASE_HEADERS,
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': DASHBOARD_CSP,
  'X-Frame-Options': 'DENY',
}

function json(body: unknown, status: number = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...headers },
  })
}

function htmlResponse(html: string, status: number = 200): Response {
  return new Response(html, {
    status,
    headers: DASHBOARD_HTML_HEADERS,
  })
}

function refused(status: number, message: string): Response {
  return json({ error: message }, status)
}

export function isDebugbarPath(path: string): boolean {
  return path.startsWith(DEBUGBAR_PREFIX)
    || path === TELESCOPE_PREFIX
    || path.startsWith(`${TELESCOPE_PREFIX}/`)
    || path === PULSE_PREFIX
    || path.startsWith(`${PULSE_PREFIX}/`)
}

async function defaultUsers(): Promise<DebugbarUser[]> {
  const { db } = await import('@stacksjs/database/runtime')
  const rows = await (db as unknown as {
    selectFrom: (table: string) => { selectAll: () => { limit: (count: number) => { execute: () => Promise<unknown[]> } } }
  }).selectFrom('users').selectAll().limit(25).execute()
  return rows.map(describeUser).filter((user): user is DebugbarUser => user !== null)
}

/** The users "Sign in as" offers, from the app's resolver or the users table. */
export async function signInAsUsers(runtime: DebugbarRuntime): Promise<DebugbarUser[]> {
  const resolver = runtime.config.signInAs?.users
  const listed = await withoutCollection(async () => typeof resolver === 'function' ? await resolver() : await defaultUsers())
  if (!Array.isArray(listed))
    return []

  const users: DebugbarUser[] = []

  for (const entry of listed.slice(0, 500)) {
    if (!entry || (typeof entry.id !== 'number' && typeof entry.id !== 'string'))
      continue

    const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value.slice(0, 200) : undefined
    users.push({
      id: entry.id,
      name: text(entry.name) ?? `User #${entry.id}`,
      ...(text(entry.email) && { email: text(entry.email) }),
      ...(text(entry.badge) && { badge: text(entry.badge) }),
      ...(text(entry.description) && { description: text(entry.description) }),
    })
  }

  return users
}

function signInAsEnabled(runtime: DebugbarRuntime): boolean {
  // Never leave user impersonation enabled by default when the debugbar is
  // exposed remotely; remote impersonation requires explicit opt-in.
  if (runtime.config.allowRemote === true)
    return runtime.config.signInAs?.enabled === true

  return runtime.config.signInAs?.enabled !== false
}

function authorizeMutation(request: Request, runtime: DebugbarRuntime, context: EndpointContext): Response | undefined {
  if (!isSameOriginRequest(request, { peer: context.peer, trustedProxies: runtime.config.trustedProxies }))
    return refused(403, 'Cross-origin requests are not accepted.')
  if (!tokensMatch(request.headers.get(DEBUGBAR_TOKEN_HEADER), debugbarToken(runtime)))
    return refused(403, 'Missing or invalid debugbar token. Reload the page.')

  return undefined
}

function secureCookie(request: Request): boolean {
  const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
  return (forwarded ?? new URL(request.url).protocol.replace(':', '')) === 'https'
}

async function signInAs(request: Request, runtime: DebugbarRuntime, context: EndpointContext): Promise<Response> {
  if (!signInAsEnabled(runtime))
    return refused(404, 'Sign in as is disabled.')

  const denied = authorizeMutation(request, runtime, context)
  if (denied)
    return denied

  let wanted: unknown

  try {
    wanted = ((await request.json()) as { id?: unknown })?.id
  }
  catch {
    return refused(400, 'Expected a JSON body with an id.')
  }

  if (typeof wanted !== 'number' && typeof wanted !== 'string')
    return refused(400, 'Expected a JSON body with an id.')

  const offered = (await signInAsUsers(runtime)).find(user => String(user.id) === String(wanted))
  if (!offered)
    return refused(404, 'That user is not offered for sign in.')

  const auth = await loadAuth(context)
  const result = await withoutCollection(() => auth.Auth.loginUsingId(offered.id as number, { recordSignIn: false }))
  if (!result)
    return refused(404, 'That user no longer exists.')

  forgetResolvedUsers()
  const issued = String(result.token)
  const tokenStorageKey = runtime.config.signInAs?.tokenStorageKey
  // Omit the raw bearer token from the JSON body unless the app explicitly
  // configured `tokenStorageKey` for localStorage-backed auth clients.
  return json({
    ...(tokenStorageKey ? { token: issued, tokenStorageKey } : {}),
    user: describeUser(result.user) ?? offered,
  }, 200, { 'Set-Cookie': auth.authCookie(issued, { secure: secureCookie(request) }) })
}

async function signOut(request: Request, runtime: DebugbarRuntime, context: EndpointContext): Promise<Response> {
  const denied = authorizeMutation(request, runtime, context)
  if (denied)
    return denied

  const auth = await loadAuth(context)
  forgetResolvedUsers()
  return json({ tokenStorageKey: runtime.config.signInAs?.tokenStorageKey }, 200, {
    'Set-Cookie': auth.clearAuthCookie({ secure: secureCookie(request) }),
  })
}

async function users(request: Request, runtime: DebugbarRuntime): Promise<Response> {
  const enabled = signInAsEnabled(runtime)
  const [listed, current] = await Promise.all([
    enabled ? signInAsUsers(runtime).catch(() => [] as DebugbarUser[]) : Promise.resolve([] as DebugbarUser[]),
    resolveRequestUser(request),
  ])
  return json({
    enabled,
    users: listed,
    current: current.user,
    tokenStorageKey: runtime.config.signInAs?.tokenStorageKey,
  } satisfies SignInAsListing)
}

async function asset(request: Request): Promise<Response> {
  const bundle = await clientBundle()
  const etag = `"${bundle.version}"`
  const headers = {
    ...BASE_HEADERS,
    'Content-Type': 'text/javascript; charset=utf-8',
    'ETag': etag,
    'Cache-Control': new URL(request.url).searchParams.get('v') === bundle.version ? 'private, max-age=31536000, immutable' : 'no-cache',
  }
  if (request.headers.get('if-none-match') === etag)
    return new Response(null, { status: 304, headers })

  return new Response(bundle.body, { headers })
}

function parsePositiveInt(raw: string | null, fallback?: number): number | undefined {
  if (!raw)
    return fallback

  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function servePulseRoute(
  url: URL,
  method: string,
  subPath: string,
  recorder: { snapshot: (limit?: number) => PulseSnapshot },
  baseUrl: string,
): Response {
  const limitParam = parsePositiveInt(url.searchParams.get('limit'))
  const snapshotLimit = limitParam && limitParam >= 1 ? limitParam : undefined

  if (subPath === '') {
    if (method !== 'GET')
      return refused(405, 'Method not allowed.')

    const refreshParam = parsePositiveInt(url.searchParams.get('refresh'))
    const html = renderPulseDashboardHtml(recorder.snapshot(snapshotLimit), {
      refreshSeconds: refreshParam,
      baseUrl,
      limit: snapshotLimit,
    })
    return htmlResponse(html)
  }

  if (subPath === 'snapshot') {
    if (method !== 'GET')
      return refused(405, 'Method not allowed.')

    return json(recorder.snapshot(snapshotLimit))
  }

  return refused(404, 'Not found.')
}

async function serveTelescopeHtml(
  url: URL,
  storageDir: string,
  baseUrl: string,
): Promise<Response> {
  const typeParam = url.searchParams.get('type')
  const statusParam = url.searchParams.get('status')
  const tagParam = url.searchParams.get('tag') ?? undefined
  const searchParam = url.searchParams.get('search') ?? undefined
  const limitRaw = parsePositiveInt(url.searchParams.get('limit'), 50) ?? 50
  const limit = Math.max(1, Math.min(200, limitRaw))
  const offset = parsePositiveInt(url.searchParams.get('offset'), 0) ?? 0

  const validTab = (typeParam && ['all', 'request', 'job', 'schedule', 'command', 'exceptions'].includes(typeParam)
    ? typeParam
    : 'all') as 'all' | 'exceptions' | DebugbarEntryType
  const validStatus = (statusParam && ['all', 'ok', 'error', 'failed'].includes(statusParam)
    ? statusParam
    : 'all') as 'all' | DebugbarEntryStatus

  const queryResult = await queryDebugbarEntries({
    storageDir,
    ...(validTab === 'exceptions'
      ? { hasExceptions: true }
      : validTab !== 'all'
        ? { type: validTab }
        : {}),
    ...(validStatus !== 'all' ? { status: validStatus } : {}),
    ...(tagParam ? { tag: tagParam } : {}),
    ...(searchParam ? { search: searchParam } : {}),
    limit,
    offset,
  })

  const html = renderTelescopeDashboardHtml(queryResult.entries, {
    type: validTab,
    status: validStatus,
    tag: tagParam,
    search: searchParam,
    baseUrl,
    offset,
    limit,
    hasMore: queryResult.hasMore,
    total: queryResult.total,
  })
  return htmlResponse(html)
}

/**
 * Standalone, production-safe handler for `/__pulse` and `/__pulse/snapshot`.
 *
 * Decoupled from `bootDebugbar` so production apps can mount Pulse safely
 * behind an explicit admin `authorize` callback. In production environments,
 * omitting `authorize` fails closed with HTTP 403.
 */
export async function handlePulseRequest(
  request: Request,
  options: HandlePulseRequestOptions = {},
): Promise<Response> {
  const isProd = isProductionEnvironment({ env: options.env, appEnv: options.appEnv })

  if (isProd) {
    if (typeof options.authorize !== 'function')
      return refused(403, 'Pulse requires an explicit authorize callback in production.')

    let allowed = false

    try {
      allowed = Boolean(await options.authorize(request))
    }
    catch {
      allowed = false
    }

    if (!allowed)
      return refused(403, 'Unauthorized.')
  }
  else if (typeof options.authorize === 'function') {
    let allowed = false

    try {
      allowed = Boolean(await options.authorize(request))
    }
    catch {
      allowed = false
    }

    if (!allowed)
      return refused(403, 'Unauthorized.')
  }
  else if (!isLocalRequest(request, { peer: options.peer })) {
    return refused(403, 'Pulse only answers local requests unless an authorize callback is configured.')
  }

  const url = new URL(request.url)
  const prefix = (options.prefix ?? PULSE_PREFIX).replace(/\/+$/, '') || PULSE_PREFIX
  const pathname = url.pathname
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`))
    return refused(404, 'Not found.')

  const subPath = pathname.slice(prefix.length).replace(/^\/+|\/+$/g, '')
  const method = request.method.toUpperCase()
  const recorder = options.pulse ?? Pulse
  return servePulseRoute(url, method, subPath, recorder, prefix)
}

/**
 * Answer a request under `/__debugbar/`, `/__telescope`, or `/__pulse`.
 *
 * `runtime` is what `bootDebugbar` returned. Without one there is no
 * debugbar, and every path answers 404 exactly as an unknown path would.
 */
export async function handleDebugbarRequest(request: Request, runtime: DebugbarRuntime | undefined, context: EndpointContext = {}): Promise<Response> {
  if (!runtime)
    return new Response('Not Found', { status: 404 })

  const authorized = await authorizeDebugbarRequest(request, {
    allowRemote: runtime.config.allowRemote,
    authorize: runtime.config.authorize,
    allowedIps: runtime.config.allowedIps,
    trustedProxies: runtime.config.trustedProxies,
    appUrl: runtime.appUrl,
    peer: context.peer,
  })

  if (!authorized) {
    return refused(
      403,
      runtime.config.allowRemote === true
        ? 'Remote debugbar access requires an explicit authorize callback or allowedIps configuration.'
        : 'The debugbar only answers requests from this machine. Set debugbar.allowRemote with authorize or allowedIps to change that.',
    )
  }

  const url = new URL(request.url)
  const pathname = url.pathname
  const method = request.method.toUpperCase()

  try {
    // Telescope dashboard & API (`/__telescope`, `/__telescope/entries`, `/__telescope/prune`)
    if (pathname === TELESCOPE_PREFIX || pathname.startsWith(`${TELESCOPE_PREFIX}/`)) {
      const subPath = pathname.slice(TELESCOPE_PREFIX.length).replace(/^\/+|\/+$/g, '')

      if (subPath === '' || subPath === 'history') {
        if (method !== 'GET')
          return refused(405, 'Method not allowed.')

        return await serveTelescopeHtml(url, runtime.store.directory, TELESCOPE_PREFIX)
      }

      if (subPath === 'entries') {
        if (method !== 'GET')
          return refused(405, 'Method not allowed.')

        const typeParam = url.searchParams.get('type') as DebugbarEntryType | null
        const statusParam = url.searchParams.get('status') as DebugbarEntryStatus | null
        const tagParam = url.searchParams.get('tag') ?? undefined
        const searchParam = url.searchParams.get('search') ?? undefined
        const limitParam = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined
        const offsetParam = url.searchParams.get('offset') ? Number(url.searchParams.get('offset')) : undefined
        const result = await queryDebugbarEntries({
          storageDir: runtime.store.directory,
          ...(typeParam && ['request', 'job', 'schedule', 'command'].includes(typeParam) ? { type: typeParam } : {}),
          ...(statusParam && ['ok', 'error', 'failed'].includes(statusParam) ? { status: statusParam } : {}),
          ...(tagParam ? { tag: tagParam } : {}),
          ...(searchParam ? { search: searchParam } : {}),
          ...(Number.isFinite(limitParam) ? { limit: limitParam } : {}),
          ...(Number.isFinite(offsetParam) ? { offset: offsetParam } : {}),
        })
        return json(result)
      }

      if (subPath === 'prune') {
        if (method !== 'POST')
          return refused(405, 'Method not allowed.')

        const denied = authorizeMutation(request, runtime, context)
        if (denied)
          return denied

        const body = await request.json().catch(() => ({})) as { maxAgeHours?: number, keepLatest?: number }
        const result = await pruneDebugbarEntries({
          storageDir: runtime.store.directory,
          ...(typeof body?.maxAgeHours === 'number' ? { maxAgeHours: body.maxAgeHours } : {}),
          ...(typeof body?.keepLatest === 'number' ? { keepLatest: body.keepLatest } : {}),
        })
        return json(result)
      }

      return refused(404, 'Not found.')
    }

    // Pulse APM dashboard & snapshot (`/__pulse`, `/__pulse/snapshot`)
    if (pathname === PULSE_PREFIX || pathname.startsWith(`${PULSE_PREFIX}/`)) {
      const subPath = pathname.slice(PULSE_PREFIX.length).replace(/^\/+|\/+$/g, '')
      const recorder = context.pulse ?? Pulse
      return servePulseRoute(url, method, subPath, recorder, PULSE_PREFIX)
    }

    if (!pathname.startsWith(DEBUGBAR_PREFIX))
      return refused(404, 'Not found.')

    const path = pathname.slice(DEBUGBAR_PREFIX.length).replace(/\/+$/, '')
    if (path === 'assets/debugbar.js' && (method === 'GET' || method === 'HEAD'))
      return await asset(request)

    if (path === 'requests') {
      if (method === 'GET')
        return json({ requests: await runtime.store.list(Number(url.searchParams.get('limit')) || 50) })

      if (method === 'DELETE') {
        const denied = authorizeMutation(request, runtime, context)
        if (denied)
          return denied

        await runtime.store.clear()
        return json({ cleared: true })
      }

      return refused(405, 'Method not allowed.')
    }

    if (path.startsWith('requests/') && method === 'GET') {
      const id = path.slice('requests/'.length)
      const record = isRecordId(id) ? await runtime.store.read(id) : null
      return record ? json(record) : refused(404, 'No record with that id.')
    }

    if (path === 'users' && method === 'GET')
      return await users(request, runtime)
    if (path === 'sign-in-as' && method === 'POST')
      return await signInAs(request, runtime, context)
    if (path === 'sign-out' && method === 'POST')
      return await signOut(request, runtime, context)

    if (path === 'entries' && method === 'GET') {
      const typeParam = url.searchParams.get('type') as DebugbarEntryType | null
      const statusParam = url.searchParams.get('status') as DebugbarEntryStatus | null
      const tagParam = url.searchParams.get('tag') ?? undefined
      const searchParam = url.searchParams.get('search') ?? undefined
      const limitParam = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined
      const offsetParam = url.searchParams.get('offset') ? Number(url.searchParams.get('offset')) : undefined
      const result = await queryDebugbarEntries({
        storageDir: runtime.store.directory,
        ...(typeParam && ['request', 'job', 'schedule', 'command'].includes(typeParam) ? { type: typeParam } : {}),
        ...(statusParam && ['ok', 'error', 'failed'].includes(statusParam) ? { status: statusParam } : {}),
        ...(tagParam ? { tag: tagParam } : {}),
        ...(searchParam ? { search: searchParam } : {}),
        ...(Number.isFinite(limitParam) ? { limit: limitParam } : {}),
        ...(Number.isFinite(offsetParam) ? { offset: offsetParam } : {}),
      })
      return json(result)
    }

    if (path === 'history' && method === 'GET')
      return await serveTelescopeHtml(url, runtime.store.directory, '/__debugbar/history')

    if (path === 'prune' && method === 'POST') {
      const denied = authorizeMutation(request, runtime, context)
      if (denied)
        return denied

      const body = await request.json().catch(() => ({})) as { maxAgeHours?: number, keepLatest?: number }
      const result = await pruneDebugbarEntries({
        storageDir: runtime.store.directory,
        ...(typeof body?.maxAgeHours === 'number' ? { maxAgeHours: body.maxAgeHours } : {}),
        ...(typeof body?.keepLatest === 'number' ? { keepLatest: body.keepLatest } : {}),
      })
      return json(result)
    }
  }
  catch (error) {
    return refused(500, error instanceof Error ? error.message : 'The debugbar failed to answer.')
  }

  return refused(404, 'Not found.')
}
