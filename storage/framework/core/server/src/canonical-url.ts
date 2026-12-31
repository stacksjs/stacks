/**
 * One URL per page, for the views server (dev and `buddy serve` alike).
 *
 * A page reachable at `www.example.com/pricing`, `example.com/pricing` and
 * `example.com/pricing/` is three pages to a search engine: its links and
 * standing are split three ways, and the canonical tag only asks for them to
 * be merged. A permanent redirect is the answer every crawler honours, so the
 * views server gives it, before it looks for a page:
 *
 * - a request for one of `app.redirectUrls`' hosts goes to the same path and
 *   query on `app.url`'s origin (`redirectUrls: ['www.example.com']`);
 * - with `server.trailingSlash: 'never'`, `/pricing/` goes to `/pricing`;
 *   with `'always'`, `/pricing` goes to `/pricing/` (a path whose last
 *   segment has a file extension, `/feed.xml`, is left alone). The default,
 *   `'ignore'`, serves both, as before.
 *
 * Only GET and HEAD are redirected: a 301 turns a POST into a GET, and a form
 * posted to a slash variant should fail loudly rather than lose its body.
 * `/api/` is never touched; a JSON client should get the API's answer, not a
 * redirect written for browsers.
 *
 * The host is the request's `Host` header, what the TLS front (rpx,
 * Cloudflare) forwarded. A front that rewrites it makes the host rule never
 * fire, which fails safe: no redirect, no loop.
 */

export type TrailingSlashPolicy = 'never' | 'always' | 'ignore'

export interface CanonicalUrlOptions {
  /** `app.url`: the canonical origin, or a bare host (`example.com`, read as https). */
  appUrl?: string
  /** `app.redirectUrls`: hosts (or URLs) that permanently redirect to `appUrl`. */
  redirectUrls?: string | string[]
  /** `server.trailingSlash`. @default 'ignore' */
  trailingSlash?: TrailingSlashPolicy
}

export interface CanonicalUrlRules {
  /** The origin redirected hosts go to, or null when `appUrl` is not usable. */
  origin: string | null
  /** Lower-cased hosts, without ports, that redirect to {@link origin}. */
  hosts: Set<string>
  trailingSlash: TrailingSlashPolicy
}

const PROTECTED_PREFIX = '/api/'

/** `https://Example.com:8443/x` or `example.com` → `example.com`; '' when it is not a host. */
function hostOf(value: string): string {
  const raw = value.trim()
  if (!raw)
    return ''

  try {
    return new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase()
  }
  catch {
    return ''
  }
}

function originOf(value: string | undefined): string | null {
  const raw = String(value ?? '').trim().replace(/\/+$/, '')
  if (!raw)
    return null

  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
    return url.hostname.includes('.') || url.hostname === 'localhost' ? url.origin : null
  }
  catch {
    return null
  }
}

/**
 * Resolve the rules once at boot. A redirect host that is the canonical host
 * itself is dropped: it would redirect every request to itself.
 */
export function resolveCanonicalUrlRules(options: CanonicalUrlOptions = {}): CanonicalUrlRules {
  const origin = originOf(options.appUrl)
  const canonicalHost = origin ? new URL(origin).hostname.toLowerCase() : ''
  const list = Array.isArray(options.redirectUrls) ? options.redirectUrls : options.redirectUrls ? [options.redirectUrls] : []
  const hosts = new Set(origin ? list.map(entry => hostOf(String(entry))).filter(host => host && host !== canonicalHost) : [])
  const policy = options.trailingSlash
  const trailingSlash: TrailingSlashPolicy = policy === 'never' || policy === 'always' ? policy : 'ignore'
  return { origin, hosts, trailingSlash }
}

/** `/a/b/` under 'never' is `/a/b`; `/a/b` under 'always' is `/a/b/`. Null when the path is already canonical. */
export function canonicalPath(pathname: string, policy: TrailingSlashPolicy): string | null {
  if (policy === 'ignore' || pathname === '/' || pathname === '')
    return null

  if (policy === 'never') {
    if (!pathname.endsWith('/'))
      return null

    const stripped = pathname.replace(/\/+$/, '')
    return stripped || '/'
  }

  if (pathname.endsWith('/'))
    return null

  const last = pathname.slice(pathname.lastIndexOf('/') + 1)
  return last.includes('.') ? null : `${pathname}/`
}

/** Whether the views server should redirect anything at all. */
export function hasCanonicalUrlRules(rules?: CanonicalUrlRules): boolean {
  return Boolean(rules && (rules.hosts.size > 0 || rules.trailingSlash !== 'ignore'))
}

/**
 * The permanent redirect to `req`'s canonical URL, or undefined when it is
 * already canonical (or is not a GET or HEAD, or is under `/api/`).
 */
export function resolveCanonicalUrl(req: Request, rules?: CanonicalUrlRules): Response | undefined {
  if (!rules || !hasCanonicalUrlRules(rules))
    return undefined
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return undefined

  const url = new URL(req.url)
  if (url.pathname === '/api' || url.pathname.startsWith(PROTECTED_PREFIX))
    return undefined

  // Collapse leading slashes first, so `//evil.com/` can never become a protocol-relative Location.
  const pathname = url.pathname.replace(/^\/{2,}/, '/')
  const path = canonicalPath(pathname, rules.trailingSlash) ?? pathname
  const host = hostOf(req.headers.get('host') ?? '')
  const moveHost = rules.origin !== null && host !== '' && rules.hosts.has(host)

  if (!moveHost && path === url.pathname)
    return undefined

  const location = `${moveHost ? rules.origin : ''}${path}${url.search}`
  return new Response(null, { status: 301, headers: { 'Location': location, 'Cache-Control': 'public, max-age=3600' } })
}

/** A one-line summary for the boot output. */
export function describeCanonicalUrlRules(rules: CanonicalUrlRules): string {
  const parts: string[] = []
  if (rules.hosts.size > 0 && rules.origin)
    parts.push(`${[...rules.hosts].join(', ')} → ${rules.origin}`)
  if (rules.trailingSlash !== 'ignore')
    parts.push(`trailing slash: ${rules.trailingSlash}`)
  return parts.join('; ')
}
