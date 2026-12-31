/**
 * A password in front of the whole app, for any environment.
 *
 * Set `APP_ACCESS_PASSWORD` in an environment's `.env.<name>` file (`buddy
 * protect staging` does it) and nothing that deployment serves is readable
 * without it: pages, public files and the API. Production works the same way.
 *
 * A visitor gets in with any one of:
 *
 *   - the password page, which sets a signed cookie;
 *   - HTTP Basic, for `curl -u` and tools that speak nothing else;
 *   - the `X-Stacks-Access` header holding the password or a signed token, for
 *     native apps and CI. An API client needs `Authorization` for its own
 *     bearer token, so Basic is no use to it;
 *   - a signed link (`?_access=<token>`) that expires, for sharing a preview
 *     without sharing the password;
 *   - an address listed in `allowIps`.
 *
 * This lives in the router because every server of the app reaches it from
 * here: the API wraps its request handler with it, and the page servers call
 * it from their request and response hooks. The gateway in front of the app
 * can also ask for a password, but only over Basic, and only on the providers
 * that have a gateway.
 */

import process from 'node:process'
import { addressInRanges } from '@stacksjs/bun-router'
import { config } from '@stacksjs/config/runtime'
import { log } from '@stacksjs/logging/runtime'
import { clientAddress, scaledLimit } from './security-settings'

export const ACCESS_COOKIE = 'stacks_access'
export const ACCESS_HEADER = 'x-stacks-access'
/** The query key of a signed link, and of the password form's own address. */
export const ACCESS_QUERY = '_access'
/** The query key naming where a visitor sent to the app's own page was going. */
export const ACCESS_RETURN_QUERY = '_access_to'

const FORM_MARKER = 'unlock'
const DEFAULT_LIFETIME_SECONDS = 7 * 24 * 60 * 60
const MAX_FORM_BYTES = 4096
const FAILURES_ALLOWED = 10
const FAILURE_WINDOW_MS = 5 * 60 * 1000
const FAILURE_CLIENTS = 10_000

/**
 * Reachable without the password.
 *
 * Each one is called by something that can never type a password, and answers
 * nothing about the app to a caller without its own credential: the liveness
 * probe says only that the process is up, a provider webhook checks the
 * provider's signature, and an unsubscribe address carries a signed token.
 */
const ALWAYS_REACHABLE = [
  '/up',
  '/webhooks/payments',
  '/webhooks/email/*',
  '/api/newsletter/webhooks/*',
  '/api/email/unsubscribe',
  '/_stacks/email/unsubscribe/*',
  '/.well-known/acme-challenge/*',
]

interface PasswordProtectionSettings {
  password?: string
  username?: string
  required?: boolean | readonly string[]
  lifetime?: number
  allow?: readonly string[]
  allowIps?: readonly string[]
  message?: string
  page?: string
  cookieDomain?: string
}

/**
 * What the app's own page is told about the visitor it is shown to, in
 * `?_access=`. `<AccessForm />` puts each into words.
 */
type AccessOutcome = 'wrong' | 'wait' | 'expired'

interface RequestOptions {
  /**
   * The server asking renders the app's views, so it can show
   * `passwordProtection.page`. Others, such as the API, answer with the plain
   * password page.
   */
  views?: boolean
}

type Decision = 'allowed' | 'refused'

export interface PasswordProtection {
  /** Why nothing can be unlocked, when the password is required and unusable. */
  readonly problem?: string
  /**
   * The answer for a request that may not go further, or undefined to carry
   * on. Undefined is returned synchronously, so a caller that has to do work
   * before its first `await` still can.
   */
  onRequest: (request: Request, options?: RequestOptions) => Response | Promise<Response> | undefined
  /** Let a request the server vouches for itself (a readiness probe, a warm-up render) past the response check. */
  trust: (request: Request) => void
  /**
   * Settle a response. Refuses one that a request was never cleared for - stx
   * answers a few framework paths before its request hook runs - and keeps
   * every other one out of shared caches. `finish` is the server's own
   * response hook, and runs only for a cleared request.
   */
  onResponse: (request: Request, response: Response, finish?: ResponseHook) => Promise<Response>
}

type ResponseHook = (request: Request, response: Response) => Response | undefined | void | Promise<Response | undefined | void>

let nativeCrypto: typeof import('node:crypto') | undefined

/** Loaded with the first protected request: an app without a password never needs it. */
function crypto(): typeof import('node:crypto') {
  return nativeCrypto ??= process.getBuiltinModule('node:crypto') as typeof import('node:crypto')
}

function digestEqual(a: string, b: string): boolean {
  // Compared as digests, so neither the content nor the length of the
  // password is in the timing.
  const digest = (value: string): Buffer => crypto().createHmac('sha256', 'stacks-access').update(value).digest()
  return crypto().timingSafeEqual(digest(a), digest(b))
}

function environmentName(): string {
  return canonicalName(process.env.APP_ENV || process.env.NODE_ENV || '')
}

/**
 * `normalizeEnvironmentName` from `@stacksjs/env`, repeated here because that
 * package brings its loader and CLI, which a served app has no use for.
 */
function canonicalName(value: string): string {
  const name = value.trim().toLowerCase()
  const aliases: Record<string, string> = { prod: 'production', stage: 'staging', dev: 'development' }
  return Object.hasOwn(aliases, name) ? aliases[name]! : name
}

function list(fromConfig: readonly string[] | undefined, fromEnv: string | undefined): string[] {
  return [...(fromConfig ?? []), ...(fromEnv ?? '').split(',')]
    .map(entry => String(entry).trim())
    .filter(Boolean)
}

/** Whether `path` tries to be somewhere other than where it reads as being. */
function isDisguisedPath(path: string): boolean {
  let decoded: string

  try {
    decoded = decodeURIComponent(path)
  }
  catch {
    return true
  }

  return /[\0\\]/.test(decoded) || decoded.split('/').includes('..')
}

/**
 * The name a public file has on disk. Production links to it as
 * `/logo.stx-<hash>.svg`, and an entry is written before there is a hash.
 */
function withoutFingerprint(path: string): string {
  return path.replace(/\.stx-[0-9a-f]{16}(?=\.\w+$)/, '')
}

/**
 * Whether `path` is one of `entries`: an exact path, or everything under one
 * written with a trailing `/` or `/*`. A fingerprinted file matches by its
 * own name.
 */
export function matchesAccessPath(path: string, entries: readonly string[]): boolean {
  if (isDisguisedPath(path))
    return false

  return entries.some((entry) => {
    const prefix = entry.endsWith('*') ? entry.slice(0, -1) : entry.endsWith('/') && entry !== '/' ? entry : undefined
    return prefix === undefined ? path === entry || withoutFingerprint(path) === entry : path.startsWith(prefix)
  })
}

/** The key session cookies and links are signed with. A new password or APP_KEY ends every one of them. */
function signingKey(password: string, appKey: string = process.env.APP_KEY ?? ''): Buffer {
  // Stretched, because a cookie is something a visitor holds: without APP_KEY
  // in the mix a fast hash would let them test guesses at the password offline.
  return crypto().scryptSync(password, `stacks-access:${appKey}`, 32)
}

function sign(key: Buffer, kind: string, expires: number): string {
  return `${expires}.${crypto().createHmac('sha256', key).update(`${kind}:${expires}`).digest('base64url')}`
}

/** When a token stops working, in epoch seconds, or 0 when it is not valid now. */
function verify(key: Buffer, kind: string, token: string): number {
  const match = /^(\d{1,12})\.[\w-]{43}$/.exec(token)
  if (!match)
    return 0

  const expires = Number(match[1])
  if (expires * 1000 <= Date.now())
    return 0

  return digestEqual(sign(key, kind, expires), token) ? expires : 0
}

function cookieValue(header: string | null, name: string): string {
  for (const part of header?.split(';') ?? []) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === name)
      return part.slice(at + 1).trim()
  }

  return ''
}

function basicCredentials(header: string | null): { username: string, password: string } | undefined {
  const encoded = /^basic\s+(\S+)$/i.exec(header ?? '')?.[1]
  if (!encoded)
    return undefined

  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  return colon < 0 ? undefined : { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) }
}

/** The query string with this module's own parameter taken out, everything else byte for byte. */
function searchWithoutAccess(search: string): string {
  const rest = search.replace(/^\?/, '').split('&').filter(part => part && part.split('=')[0] !== ACCESS_QUERY)
  return rest.length > 0 ? `?${rest.join('&')}` : ''
}

/**
 * The path the browser is on. A page server can be handed a rewritten request
 * (a stripped locale prefix, a domain that maps to a page), so the address the
 * form was sent from is better than the request's. Only its path is used,
 * which keeps the redirect on this site.
 */
function visitorPath(request: Request, url: URL): string {
  let path = url.pathname
  const referer = request.headers.get('referer')
  if (referer && URL.canParse(referer))
    path = new URL(referer).pathname
  // `//host` and `/\host` are other sites to a browser.
  return `/${path.replace(/^[/\\]+/, '')}`
}

/**
 * Where the visitor was going before the app's own page asked for the
 * password. The value is in the address, so anyone can write it: it is read as
 * a browser would read it and only a path on this site comes back out.
 */
function returnAddress(url: URL, page: string): string {
  const base = 'http://this-site.invalid'
  const wanted = url.searchParams.get(ACCESS_RETURN_QUERY) ?? ''
  if (!wanted.startsWith('/') || !URL.canParse(wanted, base))
    return '/'

  const target = new URL(wanted, base)
  if (target.origin !== base || target.pathname === page)
    return '/'

  // `/.//host` parses to the path `//host`, which is another site to a browser.
  return `/${target.pathname.replace(/^[/\\]+/, '')}${searchWithoutAccess(target.search)}`
}

/** `passwordProtection.page` as a path, or undefined when the app has no page of its own. */
function ownPage(value: string | undefined): string | undefined {
  const path = String(value ?? '').trim().replace(/^[/\\]+|\/+$/g, '')
  return path ? `/${path}` : undefined
}

function isHttps(request: Request, url: URL): boolean {
  const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  if (forwarded)
    return forwarded === 'https'

  return url.protocol === 'https:' || (process.env.APP_URL ?? '').trim().toLowerCase().startsWith('https://')
}

function wantsPage(request: Request): boolean {
  return (request.headers.get('accept') ?? '').includes('text/html')
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll('\'', '&#039;')
}

function passwordPage(input: { action: string, message?: string, error?: string, form: boolean }): string {
  const appName = escapeHtml((process.env.APP_NAME ?? '').trim())
  const title = input.form ? 'Password required' : 'Not available'
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>${appName ? `${title} - ${appName}` : title}</title>
  <style>
    :root { color-scheme: light dark; --bg: #fafafa; --fg: #171717; --muted: #525252; --rule: #a3a3a3; --error: #b91c1c; }
    @media (prefers-color-scheme: dark) { :root { --bg: #0a0a0a; --fg: #fafafa; --muted: #a3a3a3; --rule: #737373; --error: #fca5a5; } }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; background: var(--bg); color: var(--fg); font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
    main { width: min(380px, 100%); }
    .app { color: var(--muted); font-size: .875rem; font-weight: 500; }
    h1 { margin-top: .5rem; font-size: 1.75rem; font-weight: 600; letter-spacing: -.02em; line-height: 1.15; }
    .message { margin-top: .75rem; color: var(--muted); line-height: 1.6; }
    form { margin-top: 1.5rem; }
    label { display: block; font-size: .875rem; font-weight: 500; }
    input { width: 100%; margin-top: .5rem; padding: .75rem; border: 1px solid var(--rule); border-radius: 6px; background: transparent; color: inherit; font: inherit; }
    button { width: 100%; margin-top: .75rem; padding: .75rem; border: 0; border-radius: 6px; background: var(--fg); color: var(--bg); font: inherit; font-weight: 500; cursor: pointer; }
    input:focus-visible, button:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px; }
    .error { margin-top: .5rem; color: var(--error); font-size: .875rem; }
  </style>
</head>
<body>
  <main>
    ${appName ? `<p class="app">${appName}</p>` : ''}
    <h1>${title}</h1>
    ${input.message ? `<p class="message">${escapeHtml(input.message)}</p>` : ''}
    ${input.form
      ? `<form method="post" action="${escapeHtml(input.action)}">
      <label for="access-password">Password</label>
      <input id="access-password" name="password" type="password" autocomplete="current-password" required autofocus${input.error ? ' aria-invalid="true" aria-describedby="access-error"' : ''}>
      ${input.error ? `<p class="error" id="access-error" role="alert">${escapeHtml(input.error)}</p>` : ''}
      <button type="submit">Continue</button>
    </form>`
      : ''}
  </main>
</body>
</html>`
}

const REFUSAL_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff',
}

/** Counts wrong passwords per client. In this process only: each server of the app allows its own few. */
function failureCounter(): { waitSeconds: (client: string) => number, add: (client: string) => void, clear: (client: string) => void } {
  const failures = new Map<string, { count: number, until: number }>()
  return {
    waitSeconds(client) {
      const entry = failures.get(client)
      if (!entry || entry.until <= Date.now() || entry.count < scaledLimit(FAILURES_ALLOWED))
        return 0

      return Math.ceil((entry.until - Date.now()) / 1000)
    },
    add(client) {
      const entry = failures.get(client)

      if (entry && entry.until > Date.now()) {
        entry.count++
        return
      }

      failures.delete(client)
      if (failures.size >= FAILURE_CLIENTS)
        failures.delete(failures.keys().next().value!)
      failures.set(client, { count: 1, until: Date.now() + FAILURE_WINDOW_MS })
    },
    clear(client) {
      failures.delete(client)
    },
  }
}

/** Keep a response only a cleared visitor may see out of shared caches and search results. */
function keepPrivate(response: Response): Response {
  const directives = (response.headers.get('cache-control') ?? '')
    .split(',')
    .map(part => part.trim())
    .filter(part => part && !/^(?:public|private|s-maxage=.*|proxy-revalidate)$/i.test(part))
  const apply = (headers: Headers): void => {
    headers.set('cache-control', ['private', ...directives].join(', '))
    headers.set('x-robots-tag', 'noindex, nofollow')
    // A CDN reads its own header ahead of Cache-Control.
    for (const name of ['cdn-cache-control', 'cloudflare-cdn-cache-control', 'surrogate-control'])
      headers.delete(name)
  }

  try {
    apply(response.headers)
    return response
  }
  catch {
    // A response that came from `fetch()` has read-only headers.
    const headers = new Headers(response.headers)
    apply(headers)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}

function settings(): PasswordProtectionSettings {
  return (config.security as { passwordProtection?: PasswordProtectionSettings } | undefined)?.passwordProtection ?? {}
}

/** The configured password. The environment wins, because it is what differs between deployments. */
function configuredPassword(options: PasswordProtectionSettings): string {
  return String(process.env.APP_ACCESS_PASSWORD || options.password || '').trim()
}

/**
 * Whether `security.passwordProtection.required` covers an environment.
 * `stage` and `staging` are one name here, as they are everywhere else.
 */
export function requiresPasswordProtection(required: boolean | readonly string[] | undefined, environment: string): boolean {
  if (Array.isArray(required))
    return required.some(name => canonicalName(String(name)) === canonicalName(environment))

  return required === true
}

function isCiphertext(value: string): boolean {
  return /^(?:encrypted|enc):/.test(value)
}

/**
 * Whether this environment has a password this process cannot read. The env
 * layer leaves out a value it has no key for, so without this check a server
 * started without its key would look unprotected and serve everything.
 */
function hasUnreadablePassword(password: string): boolean {
  return isCiphertext(password)
    || (!password && (process.env.__STACKS_ENV_SKIPPED_KEYS__ ?? '').split(',').includes('APP_ACCESS_PASSWORD'))
}

function createPasswordProtection(options: PasswordProtectionSettings): PasswordProtection | undefined {
  const password = configuredPassword(options)
  const unreadable = hasUnreadablePassword(password)
  if (!password && !unreadable && !requiresPasswordProtection(options.required, environmentName()))
    return undefined

  const problem = unreadable
    ? 'APP_ACCESS_PASSWORD is encrypted and this process has no key that decrypts it.'
    : password
      ? undefined
      : `Password protection is required for ${environmentName() || 'this environment'} and APP_ACCESS_PASSWORD is not set.`

  const username = String(process.env.APP_ACCESS_USERNAME || options.username || '').trim()
  const allow = [...ALWAYS_REACHABLE, ...list(options.allow, process.env.APP_ACCESS_ALLOW)]
  const allowIps = list(options.allowIps, process.env.APP_ACCESS_ALLOW_IPS)
  const page = problem ? undefined : ownPage(options.page)
  const lifetime = Number.isFinite(options.lifetime) && options.lifetime! > 0 ? Math.floor(options.lifetime!) : DEFAULT_LIFETIME_SECONDS
  const key = problem ? undefined : signingKey(password)
  const failures = failureCounter()
  const decided = new WeakMap<Request, Decision>()

  const client = (request: Request): string => clientAddress(request) ?? 'unknown'

  const reachable = (request: Request, url: URL): boolean => {
    if (matchesAccessPath(url.pathname, allow))
      return true

    // A browser sends no credentials with a preflight, and the answer to one
    // is headers only.
    return request.method === 'OPTIONS' && request.headers.has('origin') && request.headers.has('access-control-request-method')
  }

  /** Send the visitor to the app's own page, which asks for the password there. */
  const toOwnPage = (request: Request, url: URL, headers: Headers, outcome?: AccessOutcome): Response => {
    const reading = request.method === 'GET' || request.method === 'HEAD'
    const wanted = url.pathname === page
      ? returnAddress(url, page)
      : reading ? `/${url.pathname.replace(/^[/\\]+/, '')}${searchWithoutAccess(url.search)}` : '/'
    const query = new URLSearchParams()
    if (outcome)
      query.set(ACCESS_QUERY, outcome)
    if (wanted !== '/')
      query.set(ACCESS_RETURN_QUERY, wanted)
    headers.set('Location', query.size > 0 ? `${page}?${query}` : page!)
    return new Response(null, { status: reading ? 302 : 303, headers })
  }

  const refusal = (request: Request, url: URL, input: { status: number, views?: boolean, outcome?: AccessOutcome, error?: string, retryAfter?: number }): Response => {
    const headers = new Headers(REFUSAL_HEADERS)
    if (input.retryAfter)
      headers.set('Retry-After', String(input.retryAfter))

    if (url.pathname === '/robots.txt' && (request.method === 'GET' || request.method === 'HEAD')) {
      headers.set('Content-Type', 'text/plain; charset=utf-8')
      return new Response('User-agent: *\nDisallow: /\n', { headers })
    }

    if (page && input.views && wantsPage(request))
      return toOwnPage(request, url, headers, input.outcome)

    if (wantsPage(request)) {
      headers.set('Content-Type', 'text/html; charset=utf-8')
      headers.set('Content-Security-Policy', 'default-src \'none\'; style-src \'unsafe-inline\'; form-action \'self\'; frame-ancestors \'none\'; base-uri \'none\'')
      // The form's address is read back from Referer: see `visitorPath`.
      headers.set('Referrer-Policy', 'same-origin')
      const rest = searchWithoutAccess(url.search)
      return new Response(passwordPage({
        action: `${rest ? `${rest}&` : '?'}${ACCESS_QUERY}=${FORM_MARKER}`,
        message: problem ? undefined : options.message,
        error: input.error,
        form: !problem,
      }), { status: input.status, headers })
    }

    headers.set('Content-Type', 'application/json')
    // Only for clients that are not a browser. A browser would answer this
    // with its own sign-in box, over the page that made the request.
    if (input.status === 401 && !request.headers.has('sec-fetch-mode'))
      headers.set('WWW-Authenticate', 'Basic realm="Restricted", charset="UTF-8"')
    const message = input.error ?? (problem ? 'This environment is not available.' : 'This environment needs a password.')
    return new Response(JSON.stringify({ error: input.status === 429 ? 'Too Many Requests' : input.status === 503 ? 'Service Unavailable' : 'Unauthorized', message, status: input.status }), { status: input.status, headers })
  }

  const tooMany = (request: Request, url: URL, wait: number, views?: boolean): Response => {
    const minutes = Math.ceil(wait / 60)
    return refusal(request, url, { status: 429, views, outcome: 'wait', retryAfter: wait, error: `Too many wrong passwords. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.` })
  }

  const sessionCookie = (request: Request, url: URL, expires: number): string => {
    const seconds = Math.max(1, expires - Math.floor(Date.now() / 1000))
    const domain = (process.env.APP_ACCESS_COOKIE_DOMAIN || options.cookieDomain || '').trim()
    return `${ACCESS_COOKIE}=${sign(key!, 'session', expires)}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${domain ? `; Domain=${domain}` : ''}${isHttps(request, url) ? '; Secure' : ''}`
  }

  const unlocked = (request: Request, url: URL, location: string, expires: number): Response => {
    const headers = new Headers(REFUSAL_HEADERS)
    headers.set('Location', location)
    headers.set('Set-Cookie', sessionCookie(request, url, expires))
    headers.set('Referrer-Policy', 'no-referrer')
    return new Response(null, { status: 303, headers })
  }

  const sessionExpiry = (): number => Math.floor(Date.now() / 1000) + lifetime

  const submitted = async (request: Request, url: URL, views?: boolean): Promise<Response> => {
    const size = Number(request.headers.get('content-length') ?? Number.NaN)
    const isForm = (request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/x-www-form-urlencoded')
    if (!isForm || !Number.isFinite(size) || size > MAX_FORM_BYTES)
      return refusal(request, url, { status: 401, views })

    const from = client(request)
    const wait = failures.waitSeconds(from)
    if (wait > 0)
      return tooMany(request, url, wait, views)

    // Counted before the body is read, so a burst of parallel guesses cannot
    // all pass the check above first.
    failures.add(from)
    const given = new URLSearchParams(await request.text()).get('password') ?? ''
    if (!digestEqual(given.trim(), password))
      return refusal(request, url, { status: 401, views, outcome: 'wrong', error: 'That password is not right.' })

    failures.clear(from)
    const location = views && url.pathname === page
      ? returnAddress(url, page)
      : `${visitorPath(request, url)}${searchWithoutAccess(url.search)}`
    return unlocked(request, url, location, sessionExpiry())
  }

  const evaluate = (request: Request, views?: boolean): Response | Promise<Response> | undefined => {
    const url = new URL(request.url)
    if (reachable(request, url))
      return undefined
    if (problem)
      return refusal(request, url, { status: 503 })

    // Before the cookie: a second tab may have unlocked the app already, and
    // the app has nothing at the form's address.
    const marker = url.search.includes(ACCESS_QUERY) ? url.searchParams.get(ACCESS_QUERY) : null
    if (marker === FORM_MARKER && request.method === 'POST')
      return submitted(request, url, views)

    const reading = request.method === 'GET' || request.method === 'HEAD'
    // The app's own page is what a refused visitor is sent to, so it answers
    // everyone. Only its address does: what it loads goes in `allow`.
    const onOwnPage = reading && views === true && url.pathname === page

    if (marker && reading) {
      const expires = verify(key!, 'link', marker)

      if (expires > 0) {
        const location = onOwnPage ? returnAddress(url, page!) : `/${url.pathname.replace(/^[/\\]+/, '')}${searchWithoutAccess(url.search)}`
        return unlocked(request, url, location, Math.min(expires, sessionExpiry()))
      }

      if (!onOwnPage && marker !== FORM_MARKER && !verify(key!, 'session', cookieValue(request.headers.get('cookie'), ACCESS_COOKIE)))
        return refusal(request, url, { status: 401, views, outcome: 'expired', error: 'That link has expired or is not valid. Enter the password instead.' })
    }

    if (onOwnPage)
      return undefined

    if (verify(key!, 'session', cookieValue(request.headers.get('cookie'), ACCESS_COOKIE)))
      return undefined

    if (allowIps.length > 0) {
      const address = clientAddress(request)
      if (address && addressInRanges(address, allowIps))
        return undefined
    }

    const token = request.headers.get(ACCESS_HEADER)?.trim()
    if (token && verify(key!, 'link', token))
      return undefined

    const basic = basicCredentials(request.headers.get('authorization'))

    if (token || basic) {
      const from = client(request)
      const wait = failures.waitSeconds(from)
      if (wait > 0)
        return tooMany(request, url, wait, views)

      const right = (token !== undefined && digestEqual(token, password))
        || (basic !== undefined && digestEqual(basic.password, password) && (!username || digestEqual(basic.username, username)))
      if (right)
        return undefined

      failures.add(from)
    }

    return refusal(request, url, { status: 401, views })
  }

  const onRequest: PasswordProtection['onRequest'] = (request, options) => {
    const answer = evaluate(request, options?.views)
    decided.set(request, answer ? 'refused' : 'allowed')
    return answer
  }

  return {
    problem,
    onRequest,
    trust: request => void decided.set(request, 'allowed'),
    async onResponse(request, response, finish) {
      const decision = decided.get(request)
      // `response` is this module's own refusal already.
      if (decision === 'refused')
        return response

      if (decision === undefined) {
        const answer = onRequest(request)

        if (answer) {
          void response.body?.cancel().catch(() => {})
          return answer
        }
      }

      return keepPrivate(await finish?.(request, response) ?? response)
    },
  }
}

let resolved: { value: PasswordProtection | undefined } | undefined

/**
 * The app's password protection, or undefined when this environment has none.
 *
 * Read once: the password comes from the environment and `config/security.ts`,
 * both fixed for the life of the process. Call it after the config has loaded.
 */
export function passwordProtection(): PasswordProtection | undefined {
  if (!resolved) {
    resolved = { value: createPasswordProtection(settings()) }
    const active = resolved.value
    if (active?.problem)
      void log.error(`[access] ${active.problem} Every request is refused until it is fixed.`)
    else if (active)
      log.info(`[access] ${environmentName() || 'This environment'} is password protected.`)
  }

  return resolved.value
}

/**
 * A page server's response hook with the password check around it. The hook
 * itself is untouched in an environment that is not protected.
 */
export function withPasswordProtection<Hook extends ResponseHook>(hook: Hook): (request: Request, response: Response) => ReturnType<Hook> | Promise<Response> {
  return (request, response) => {
    const active = passwordProtection()
    return active ? active.onResponse(request, response, hook) : hook(request, response) as ReturnType<Hook>
  }
}

/** Read the settings again on the next request. For tests. */
export function resetPasswordProtection(): void {
  resolved = undefined
}

/**
 * A token that unlocks the app until it expires, for a shared link
 * (`?_access=<token>`) or the `X-Stacks-Access` header. Changing the password
 * or APP_KEY ends every token at once.
 */
export function createAccessToken(options: { expiresIn: number, password?: string, appKey?: string }): string {
  if (!Number.isFinite(options.expiresIn) || options.expiresIn <= 0)
    throw new RangeError('[access] expiresIn is a positive number of seconds.')

  const password = (options.password ?? configuredPassword(settings())).trim()
  if (!password || isCiphertext(password))
    throw new Error('[access] No usable APP_ACCESS_PASSWORD to sign with.')

  return sign(signingKey(password, options.appKey), 'link', Math.floor(Date.now() / 1000 + options.expiresIn))
}

let internalToken: { value: string, renewAt: number } | undefined

/**
 * Headers that let this app's own server call its own protected API, empty
 * when the environment is not protected. Only for requests to this app: the
 * token opens it.
 */
export function accessHeaders(): Record<string, string> {
  const active = passwordProtection()
  if (!active || active.problem)
    return {}

  if (!internalToken || internalToken.renewAt <= Date.now())
    internalToken = { value: createAccessToken({ expiresIn: 600 }), renewAt: Date.now() + 300_000 }
  return { [ACCESS_HEADER]: internalToken.value }
}
