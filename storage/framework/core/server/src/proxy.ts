/**
 * Reverse-proxy helpers shared by the dev views server
 * (core/actions/src/dev/views.ts) and the production server
 * (`buddy serve`) so same-origin `/api/**` traffic behaves identically
 * in both topologies (stacksjs/stacks#1950).
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { addressInRanges, CLOUDFLARE_IP_RANGES, peerAddress, PRIVATE_NETWORK_RANGES, registerPeerSource } from '@stacksjs/bun-router'
import { config } from '@stacksjs/config/runtime'
import { isApiRequest } from '@stacksjs/router/api-shape'
import { wantsProblemJson } from '@stacksjs/router/error-body'
import { skipRequestCapture } from '@stacksjs/router/request-capture'
import { clientAddress, trustedProxies } from '@stacksjs/router/security-settings'
import { isDeployedEnvironment } from './deployed-environment'

/** The prefix that is always API-bound, with or without configuration. */
export const DEFAULT_API_PREFIX = '/api/'

/**
 * Verbs that never match a static stx page render, so they always belong to
 * bun-router. Without this rule, `route.post('/subscribe', ...)` declared at
 * the root hits stx-serve and 404s.
 */
export const DEFAULT_API_METHODS: readonly string[] = ['POST', 'PUT', 'PATCH', 'DELETE']

/**
 * The JSON GETs the framework's auth defaults mount at the root
 * (defaults/routes/auth.ts) and its own browser code calls: `useAuth()` reads
 * `/me` after every sign-in, and a security settings page reads `/two-factor`
 * and `/auth/passkeys`. Not forwarded, each answered the views server's 404
 * page instead, so a signed-in visitor looked signed out. Exact paths, none of
 * them a page any app would serve, and always forwarded.
 */
export const FRAMEWORK_API_PATHS: readonly string[] = [
  '/up',
  '/me',
  '/me/data-export',
  '/me/sessions',
  '/me/social-accounts',
  '/me/teams',
  '/two-factor',
  '/auth/passkeys',
  '/auth/tokens',
  '/auth/abilities',
  '/auth/oauth/clients',
  '/auth/oauth/connections',
]

/**
 * Framework-owned GET prefixes mounted on the API process that must always be
 * forwarded by the views server without requiring per-app `config/server.ts`
 * boilerplate: the links the framework emails, which open on the app's origin.
 * Signed unsubscribe links (`defaults/routes/email.ts`), and the ones that
 * confirm a sign-up's address or a new one (`defaults/routes/auth.ts`). The
 * language switch too (`defaults/routes/core.ts`), which a page links to.
 */
export const FRAMEWORK_API_PREFIXES: readonly string[] = [
  '/_stacks/email/',
  '/verify-email/',
  '/email/change/',
  '/locale/',
]

/**
 * What the views server forwards to the API process.
 *
 * ## Why this is configuration and not a route lookup
 *
 * The obvious fix for stacksjs/stacks#2230 is to ask the router:
 * `route.getAllowedMethods(pathname)` already answers exactly the right
 * question. It is not reachable from here. `isApiBoundRequest` is called from
 * an `onRequest` hook inside the VIEWS process, and the route table is
 * registered in the API process — a different process in `buddy dev`, and
 * potentially a different host in production, where `production-server.ts`
 * proxies to an `apiBase` URL. Importing the app's route files into the views
 * process to consult them would execute route registration there, pulling the
 * models and database in with it, and in a split deployment the views site may
 * not ship that code at all.
 *
 * So the app declares it, the way Next's `rewrites()` does. Empty by default,
 * so nothing changes for an app that does not set it.
 *
 * ## The cost of adding a path here
 *
 * stx's `onRequest` runs BEFORE static file serving, so any path this matches
 * permanently shadows a `public/` file of the same name. Adding `/script.js`
 * means `public/script.js` stops being reachable. That is a fine trade when
 * the API really does own the path, and a confusing one otherwise, which is
 * why `describeApiProxyRules` exists and the dev server prints it at boot.
 */
export interface ApiProxyRules {
  /** Path prefixes forwarded to the API. Always contains {@link DEFAULT_API_PREFIX}. */
  prefixes: string[]
  /** Exact paths forwarded to the API regardless of verb. */
  paths: string[]
  /** Verbs always forwarded. Defaults to {@link DEFAULT_API_METHODS}. */
  methods: Set<string>
  /** Framework default API paths shadowed by an app's own `.stx` view file. */
  appOwnedViews?: ReadonlySet<string>
}

export interface ResolveApiProxyOptions {
  /** Directory containing the app's own `.stx` views (e.g. `resources/views`). */
  viewsDir?: string
}

/**
 * Find framework default API paths (e.g. `/me`) that the application owns as a
 * page under its own views directory (`resources/views/me.stx` or
 * `resources/views/me/index.stx`). Those paths render as app pages on GET/HEAD
 * instead of being shadowed by framework default API forwarding.
 */
export function resolveAppOwnedFrameworkPaths(viewsDir: string): Set<string> {
  const owned = new Set<string>()
  if (!viewsDir)
    return owned

  for (const path of FRAMEWORK_API_PATHS) {
    const rel = path.replace(/^\/+/, '')
    if (!rel)
      continue

    if (existsSync(join(viewsDir, `${rel}.stx`)) || existsSync(join(viewsDir, rel, 'index.stx')))
      owned.add(path)
  }

  return owned
}

/** The shape an app writes in `config/server.ts` under `proxy`. */
export interface ApiProxyConfig {
  prefixes?: readonly string[]
  paths?: readonly string[]
  methods?: readonly string[]
}

/**
 * Normalise app configuration into the rules the predicate reads.
 *
 * `/api/` is always present: it is the prefix the framework's own generated
 * routes use, and an app that dropped it would find its auto-CRUD endpoints
 * unreachable with no indication why. Configuring `prefixes` ADDS to it.
 *
 * Resolve this once at boot rather than per request. `@stacksjs/config`
 * populates `overrides` asynchronously, so a per-request read would answer
 * differently depending on how far boot had progressed.
 */
export function resolveApiProxyRules(input: ApiProxyConfig = {}, options: ResolveApiProxyOptions = {}): ApiProxyRules {
  const prefixes = [DEFAULT_API_PREFIX]

  for (const raw of input.prefixes ?? []) {
    const prefix = String(raw).trim()
    if (!prefix || !prefix.startsWith('/'))
      continue
    // Store with a trailing slash so `/admin` cannot match `/administrators`,
    // but keep the bare path matchable too — see `matchesPrefix`.
    const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`
    if (!prefixes.includes(normalized))
      prefixes.push(normalized)
  }

  const paths: string[] = []

  for (const raw of input.paths ?? []) {
    const path = String(raw).trim()
    if (!path || !path.startsWith('/'))
      continue
    // A trailing slash on an exact path is almost always a typo, and `/health/`
    // not matching `/health` would be a genuinely baffling ten minutes.
    const normalized = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
    if (!paths.includes(normalized))
      paths.push(normalized)
  }

  const methods = new Set(
    (input.methods ?? DEFAULT_API_METHODS).map(method => String(method).toUpperCase()),
  )

  const appOwnedViews = options.viewsDir ? resolveAppOwnedFrameworkPaths(options.viewsDir) : undefined
  return appOwnedViews && appOwnedViews.size > 0
    ? { prefixes, paths, methods, appOwnedViews }
    : { prefixes, paths, methods }
}

/** `/health/` and `/health` both match a `/health/` prefix. */
function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname.startsWith(prefix) || pathname === prefix.slice(0, -1)
}

/**
 * Whether a request can only be answered by bun-router.
 *
 * With no `rules`, this is the original fixed policy: the canonical `/api/**`
 * prefix, or a mutating verb. Callers that have resolved the app's
 * configuration pass it in.
 */
export function isApiBoundRequest(req: Request, pathname: string, rules?: ApiProxyRules): boolean {
  return isApiBoundPath(req.method, pathname, rules)
}

/**
 * The same decision, without a `Request` to ask.
 *
 * Boot-time checks want to know whether a route the API registered can ever
 * be reached through the views server, and constructing a `Request` per route
 * to find out would be silly. More to the point, a second implementation of
 * this rule would drift from the one that actually routes traffic, and a
 * diagnostic that disagrees with the thing it describes is worse than none.
 */
export function isApiBoundPath(method: string, pathname: string, rules?: ApiProxyRules): boolean {
  const verb = method.toUpperCase()
  const normalizedPath = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname

  if (FRAMEWORK_API_PATHS.includes(normalizedPath)) {
    // An app that defines its own `.stx` view for a framework default path
    // (such as `resources/views/me.stx`) owns GET/HEAD on that path unless it
    // explicitly declared the path in `config.server.proxy.paths`.
    const ownedByAppView = Boolean(rules?.appOwnedViews?.has(normalizedPath))
      && !DEFAULT_API_METHODS.includes(verb)
      && !rules?.paths.includes(normalizedPath)
    if (!ownedByAppView)
      return true
  }

  if (FRAMEWORK_API_PREFIXES.some(prefix => matchesPrefix(pathname, prefix)))
    return true
  if (!rules)
    return pathname.startsWith(DEFAULT_API_PREFIX) || DEFAULT_API_METHODS.includes(verb)

  if (rules.methods.has(verb))
    return true
  if (rules.paths.includes(normalizedPath))
    return true

  return rules.prefixes.some(prefix => matchesPrefix(pathname, prefix))
}

/**
 * A one-line summary of what will be forwarded, for the dev server's boot
 * output.
 *
 * Asked for directly in stacksjs/stacks#2230: a 404 on a route you know you
 * registered is very hard to diagnose when the rule that swallowed it is
 * invisible.
 */
export function describeApiProxyRules(rules: ApiProxyRules): string {
  const parts = [
    `prefixes ${rules.prefixes.join(' ')}`,
    `methods ${[...rules.methods].sort().join('/')}`,
  ]
  if (rules.paths.length > 0)
    parts.push(`paths ${rules.paths.join(' ')}`)

  return parts.join(', ')
}

export interface RoutePathLike {
  method: string
  path: string
}

/**
 * Which of these routes the views server will never forward.
 *
 * A route the API process registers is only reachable through the views
 * server if these rules send it there. `/api/**` and the mutating verbs go by
 * default, which is why `route.post('/subscribe', …)` at the root works and
 * `route.get('/sitemap.xml', …)` does not: the GET is not forwarded, stx
 * renders it as a page, finds no page, and answers its own 404. The handler
 * never runs and nothing says so (stacksjs/stacks#2326).
 *
 * Give this the app's own root-mounted routes, not the whole table. The
 * framework registers around a hundred non-`/api` GETs that are reached in
 * topologies of their own, and listing those buries the one that is broken.
 */
export function unforwardableRoutes<T extends RoutePathLike>(routes: readonly T[], rules: ApiProxyRules): T[] {
  return routes.filter(route => !isApiBoundPath(route.method, route.path, rules))
}

/**
 * The boot warning for routes that cannot be reached, naming the fix.
 *
 * The silence is the part the report called worst: the route is declared, it
 * reads correctly in review, and it 404s in production the same way a typo
 * would.
 */
export function describeUnforwardableRoutes(routes: readonly (RoutePathLike & { file?: string })[]): string {
  const lines = routes.map((route) => {
    const origin = route.file ? ` (${route.file})` : ''
    return `  ${route.method} ${route.path}${origin}`
  })

  return [
    `${routes.length} root-mounted route${routes.length === 1 ? '' : 's'} the views server will not forward, so ${routes.length === 1 ? 'it' : 'they'} will answer the view 404 rather than reaching the handler:`,
    ...lines,
    `Add them to \`proxy.paths\` in config/server.ts (or their prefix to \`proxy.prefixes\`) so the views server forwards them to the API.`,
  ].join('\n')
}

/**
 * The client address an stx view sees as its ambient `ip` - stx-serve's
 * `clientAddress` option. stx calls it before `onRequest`, so it registers the
 * server that names the socket peer first; without one, `clientAddress()`
 * believes every forwarding header.
 */
export function viewClientAddress(req: Request, server?: Parameters<typeof registerPeerSource>[0]): string | null {
  registerPeerSource(server)
  return clientAddress(req)
}

export interface ProxyToBackendOptions {
  /** Maximum time in ms to wait for upstream response headers. Defaults to `config.server?.proxyTimeoutMs ?? 30_000`. */
  timeoutMs?: number
}

const DEFAULT_PROXY_TIMEOUT_MS = 30_000

class ProxyTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Upstream backend timed out after ${timeoutMs}ms`)
    this.name = 'ProxyTimeoutError'
  }
}

function resolveProxyTimeoutMs(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0)
    return Math.floor(override)

  const configured = (config as { server?: { proxyTimeoutMs?: unknown } } | undefined)?.server?.proxyTimeoutMs
  const parsed = typeof configured === 'number' ? configured : Number(configured)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_PROXY_TIMEOUT_MS
}

function combineAbortSignals(signals: readonly AbortSignal[]): { signal: AbortSignal, cleanup: () => void } {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([...signals]), cleanup: () => {} }
  }

  const controller = new AbortController()
  const cleanups: Array<() => void> = []

  for (const sig of signals) {
    if (sig.aborted) {
      controller.abort(sig.reason)
      return { signal: controller.signal, cleanup: () => {} }
    }

    const onAbort = (): void => {
      controller.abort(sig.reason)
    }

    sig.addEventListener('abort', onAbort, { once: true })
    cleanups.push(() => sig.removeEventListener('abort', onAbort))
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups)
        fn()
    },
  }
}

/**
 * Forward `req` to `backendBase`. `peerOf` is the request whose socket peer is
 * appended to `X-Forwarded-For`: `req` itself, or - when `req` is a rewritten
 * copy, which has no socket - the request that arrived.
 */
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/**
 * Headers that an untrusted client MUST NOT be allowed to strip via
 * `Connection: <header>` smuggling attacks (RFC 9110 §7.6.1).
 */
const PROTECTED_END_TO_END_HEADERS = new Set([
  'authorization',
  'cookie',
  'host',
  'origin',
  'referer',
  'x-csrf-token',
  'x-xsrf-token',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'x-client-ip',
])

/** Who the client says it is, in the spellings other proxies use. */
const CLIENT_ADDRESS_HEADERS = new Set(['forwarded', 'x-real-ip', 'true-client-ip', 'x-client-ip'])

function stripHopByHopHeaders(headers: Headers): void {
  const connection = headers.get('connection')

  if (connection) {
    for (const token of connection.split(',')) {
      const name = token.trim().toLowerCase()
      if (name && !PROTECTED_END_TO_END_HEADERS.has(name) && !name.startsWith('x-forwarded-') && !name.startsWith('cf-'))
        headers.delete(name)
    }
  }

  for (const name of HOP_BY_HOP_HEADERS)
    headers.delete(name)
}

/**
 * Whether the peer's forwarding headers are believed: the same proxies
 * `clientAddress()` believes, and loopback always, since the gateway on this
 * box is what an app that lists its load balancer still sits behind.
 *
 * This had its own matcher, which trusted only loopback when nothing was
 * configured (the documented default is every private network, so behind a
 * private load balancer each visitor became the balancer) and never matched an
 * IPv6 range.
 */
function isTrustedProxyPeer(peer: string | null): boolean {
  return peer !== null && (addressInRanges(peer, LOOPBACK_RANGES) || addressInRanges(peer, trustedProxies() ?? PRIVATE_NETWORK_RANGES))
}

const LOOPBACK_RANGES = ['127.0.0.0/8', '::1']

function escapeProxyHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

const PROXY_ERROR_TITLES = { 408: 'Request Timeout', 502: 'Bad Gateway', 504: 'Gateway Timeout' } as const

/**
 * Build a negotiated gateway error response (`502 Bad Gateway`, `504 Gateway
 * Timeout`, or `408 Request Timeout` when the client stopped sending) for reverse-proxy failures, answering:
 * - RFC 9457 `application/problem+json` when explicitly accepted,
 * - standard JSON `{ error, message, status, timestamp }` for API callers, or
 * - a minimal, self-contained HTML error page for top-level browser requests.
 */
export function proxyErrorResponse(req: Request, status: 408 | 502 | 504, message: string): Response {
  const title = PROXY_ERROR_TITLES[status]
  const baseHeaders: Record<string, string> = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  }

  if (wantsProblemJson(req.headers)) {
    let instance: string | undefined

    try {
      instance = new URL(req.url).pathname
    }
    catch {
      instance = undefined
    }

    return new Response(JSON.stringify({
      type: `https://stacksjs.com/docs/errors/${status}`,
      title,
      status,
      detail: message,
      ...(instance ? { instance } : {}),
    }), {
      status,
      statusText: title,
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/problem+json; charset=utf-8',
      },
    })
  }

  if (!isApiRequest(req)) {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${status} ${title}</title></head><body><main><h1>${status} ${title}</h1><p>${escapeProxyHtml(message)}</p></main></body></html>`
    return new Response(html, {
      status,
      statusText: title,
      headers: {
        ...baseHeaders,
        'Content-Type': 'text/html; charset=utf-8',
      },
    })
  }

  return new Response(JSON.stringify({
    error: title,
    message,
    status,
    timestamp: new Date().toISOString(),
  }), {
    status,
    statusText: title,
    headers: {
      ...baseHeaders,
      'Content-Type': 'application/json',
    },
  })
}

/** `body` as it is, telling `waitFor` whose turn it is with every chunk. */
function watchUpload(body: ReadableStream<Uint8Array>, waitFor: (party: 'client' | 'backend') => void): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      waitFor('client')
      const { done, value } = await reader.read()
      waitFor('backend')
      if (done)
        controller.close()
      else
        controller.enqueue(value)
    },
    cancel: reason => reader.cancel(reason),
  })
}

export async function proxyToBackend(
  req: Request,
  backendBase: string,
  stripPrefix?: string,
  peerOf: Request = req,
  options?: ProxyToBackendOptions,
): Promise<Response> {
  const incoming = new URL(req.url)
  let pathname = incoming.pathname

  if (stripPrefix && (pathname === stripPrefix || pathname.startsWith(`${stripPrefix}/`))) {
    pathname = pathname.slice(stripPrefix.length) || '/'
  }

  const normalizedBase = backendBase.replace(/\/+$/, '')
  const target = `${normalizedBase}${pathname}${incoming.search}`

  const fwd = new Headers(req.headers)
  stripHopByHopHeaders(fwd)
  fwd.delete('host')
  fwd.delete('content-length')
  // Name the hop this process saw. Trust client-supplied forwarding headers
  // when the immediate peer is a trusted proxy: to the backend this process is
  // one, so whatever is left here is believed there.
  const peer = peerAddress(peerOf)
  const trustedPeer = isTrustedProxyPeer(peer)

  if (!trustedPeer) {
    for (const name of [...fwd.keys()]) {
      if (name.startsWith('x-forwarded-') || CLIENT_ADDRESS_HEADERS.has(name))
        fwd.delete(name)
    }
    // From Cloudflare itself this names the visitor, and `clientAddress()`
    // reads it behind a Cloudflare hop without that being configured.
    if (!peer || !addressInRanges(peer, CLOUDFLARE_IP_RANGES))
      fwd.delete('cf-connecting-ip')
  }

  if (peer) {
    const forwardedFor = fwd.get('x-forwarded-for')
    fwd.set('x-forwarded-for', forwardedFor ? `${forwardedFor}, ${peer}` : peer)
  }

  if (!trustedPeer || !fwd.has('x-forwarded-host'))
    fwd.set('x-forwarded-host', incoming.host)
  if (!trustedPeer || !fwd.has('x-forwarded-proto'))
    fwd.set('x-forwarded-proto', incoming.protocol.replace(':', ''))

  // The body goes back to the client as the backend encoded it, so ask for
  // nothing the client did not. `fetch` would otherwise add its own list.
  if (!fwd.has('accept-encoding'))
    fwd.set('accept-encoding', 'identity')

  const timeoutMs = resolveProxyTimeoutMs(options?.timeoutMs)
  const timeoutController = new AbortController()
  let timedOut: 'client' | 'backend' | undefined
  let answered = false
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  // Counts silence, not the whole exchange: a large upload over a slow line
  // used to be cut off after `timeoutMs` while its bytes were still arriving.
  const waitFor = (party: 'client' | 'backend'): void => {
    clearTimeout(timeoutHandle)
    if (answered)
      return

    timeoutHandle = setTimeout(() => {
      timedOut = party
      timeoutController.abort(new ProxyTimeoutError(timeoutMs))
    }, timeoutMs)
  }

  const body = req.method === 'GET' || req.method === 'HEAD' || !req.body
    ? undefined
    : watchUpload(req.body, waitFor)

  // Rewrites may replace req; cancellation belongs to the incoming socket.
  // Combine peer cancellation with the proxy response-header timeout so a hung
  // backend answers 504 instead of pinning a socket indefinitely.
  const { signal, cleanup } = combineAbortSignals([peerOf.signal, timeoutController.signal])
  waitFor('backend')

  let upstream: Response

  try {
    upstream = await fetch(target, {
      method: req.method,
      headers: fwd,
      body,
      redirect: 'manual',
      signal,
      decompress: false,
    } as BunFetchRequestInit)
  }
  catch (error) {
    if (timedOut === 'client' && !peerOf.signal.aborted)
      return proxyErrorResponse(peerOf, 408, `No more of the request arrived for ${timeoutMs}ms`)

    if (timedOut && !peerOf.signal.aborted) {
      return proxyErrorResponse(peerOf, 504, `Upstream backend timed out after ${timeoutMs}ms`)
    }

    throw error
  }
  finally {
    // Once response headers have arrived (or fetch has failed), release the
    // header-wait timer so long-lived streaming responses (SSE) continue until
    // the client disconnects.
    answered = true
    clearTimeout(timeoutHandle)
    cleanup()
  }

  // The API process records the completed request. Keep gateway failures in
  // the views process, but never count a successful forwarding hop twice.
  skipRequestCapture(peerOf)

  // Re-emit the body without the upstream's content-length: it may be
  // re-chunked. Its content-encoding stays, because the bytes are passed on as
  // they came (`decompress: false`). They used to be decompressed here and sent
  // on that way, so no proxied response was ever compressed.
  // Keep Content-Length on HEAD responses where there is no response body.
  const out = new Headers(upstream.headers)
  stripHopByHopHeaders(out)
  if (req.method !== 'HEAD')
    out.delete('content-length')

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  })
}

/**
 * Where this app's `/api/**` traffic goes, or null when there is no safe answer.
 *
 * Returning null is the important part. On a shared box `127.0.0.1:<default>`
 * is not "my API" — it is whichever tenant bound that port first. Several SSR
 * sites legitimately share one instance, so falling back to the framework-wide
 * default silently forwards this app's session cookies, login POSTs and form
 * bodies into a DIFFERENT tenant's process. A 502 with an actionable log beats
 * misdelivering a visitor's credentials to a stranger.
 *
 * So an explicit target wins, and in a deployed environment there is no
 * fallback at all. Only a local dev machine, where nothing else is listening,
 * gets to guess.
 *
 * Lives here rather than beside the production server because more than one
 * server needs it: the public site and the dashboard both proxy to the same
 * API process, and a second copy of this rule is a second place for it to
 * drift.
 */
export function resolveApiBase(configuredPort?: number, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.API_URL)
    return env.API_URL

  const explicitPort = Number(env.PORT_API)
  if (Number.isInteger(explicitPort) && explicitPort >= 1 && explicitPort <= 65_535)
    return `http://127.0.0.1:${explicitPort}`

  if (isDeployedEnvironment(env.APP_ENV ?? ''))
    return null

  return `http://127.0.0.1:${configuredPort || 3008}`
}
