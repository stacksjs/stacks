/**
 * Declarative URL redirects for the views server, shared by the dev views
 * server (core/actions/src/dev/views.ts) and the production server
 * (`buddy serve`) so a rule behaves the same in both.
 *
 * ## Why this exists
 *
 * Every site that replaces an older one inherits its URLs. Those URLs are in
 * search indexes, in other people's links, and on printed material, and the
 * only thing that carries their standing across to the new page is a 301. Up
 * to now a Stacks app had nowhere to say so: `config/server.ts` could forward
 * a path to the API, and a page could redirect from `definePageMeta`, but that
 * second one needs a real page to exist at the old URL, which means committing
 * a stub `.stx` file per legacy path purely to throw the request away again.
 *
 * So the app declares them, the way `proxy` is declared, and the views server
 * answers before it looks for a page.
 *
 * ## Where this runs
 *
 * In the `onRequest` hook, which stx runs BEFORE static file serving. A rule
 * therefore shadows a `public/` file of the same name — the same caveat that
 * applies to `proxy.paths`. Redirecting `/logo.png` makes `public/logo.png`
 * unreachable.
 *
 * `/api/**` is never redirected. An API path reaching here at all means the
 * proxy rules did not claim it, and bouncing a JSON client to an HTML page is
 * never the intent behind a redirect written for a browser.
 */

import { existsSync } from 'node:fs'
import { path as p } from '@stacksjs/path'

/** The prefix redirects refuse to touch, whatever the app declares. */
const PROTECTED_PREFIX = '/api/'

/** Permanent unless the app says otherwise: these describe moved pages. */
export const DEFAULT_REDIRECT_STATUS = 301

/** What an app writes in `config/server.ts` under `redirects`. */
export type RedirectConfig = Record<string, string | RedirectTarget>

export interface RedirectTarget {
  /** Where to send the request. A path, or an absolute URL to leave the site. */
  to: string
  /**
   * The status to answer with. Defaults to {@link DEFAULT_REDIRECT_STATUS}.
   *
   * Use 302 for something genuinely temporary. A 301 is cached hard by
   * browsers and is difficult to take back, which is exactly what you want for
   * a permanent move and exactly what you do not want for a seasonal one.
   */
  status?: number
  /**
   * Whether to carry the incoming query string onto the target.
   *
   * Defaults to true, because a redirect that silently drops `?utm_source=…`
   * loses the attribution for the visit it just forwarded. Set false when the
   * target's own query string is the point.
   */
  preserveQuery?: boolean
}

export interface RedirectRule {
  /** The incoming path, normalised: leading slash, no trailing slash. */
  from: string
  to: string
  status: number
  preserveQuery: boolean
  /**
   * True when the rule was written as `/section/*` and therefore claims the
   * whole subtree, appending whatever followed the prefix to `to`.
   */
  subtree: boolean
}

export type RedirectRules = Map<string, RedirectRule>

/**
 * A trailing slash is almost never meant to be significant in a redirect
 * table, so `/our-story/` and `/our-story` are stored and matched as one.
 * The root stays `/`.
 */
function normalizePath(value: string): string {
  const path = String(value).trim()
  if (!path.startsWith('/'))
    return ''

  return path.length > 1 && path.endsWith('/') ? path.replace(/\/+$/, '') : path
}

/**
 * Normalise app configuration into the map the resolver reads.
 *
 * Resolved once at boot rather than per request: `@stacksjs/config` fills in
 * overrides asynchronously, so a per-request read would answer differently
 * depending on how far boot had got.
 *
 * Invalid entries are dropped rather than thrown on. A malformed redirect
 * should not stop a site from booting, and the one that matters — a rule that
 * points at itself, which would loop the browser until it gives up — is caught
 * here rather than in production.
 */
export function resolveRedirectRules(input: RedirectConfig = {}): RedirectRules {
  const rules: RedirectRules = new Map()

  for (const [rawFrom, rawTarget] of Object.entries(input ?? {})) {
    // `/section/*` claims the subtree. Stored under the prefix WITHOUT the
    // star so lookups stay a plain map read.
    const subtree = rawFrom.endsWith('/*')
    const from = normalizePath(subtree ? rawFrom.slice(0, -2) || '/' : rawFrom)
    if (!from)
      continue

    // Never shadow the API. See the note at the top of this file.
    if (from === PROTECTED_PREFIX.slice(0, -1) || from.startsWith(PROTECTED_PREFIX))
      continue

    const target = typeof rawTarget === 'string' ? { to: rawTarget } : rawTarget
    const to = String(target?.to ?? '').trim()
    // eslint-disable-next-line no-control-regex
    if (!to || /[\r\n\0]/.test(to))
      continue

    // Only allow relative paths (starting with `/` and not protocol-relative `//` or `/\`)
    // or explicit http(s) URLs. Rejects `javascript:`, `data:`, `vbscript:`, etc.
    const isHttpUrl = /^https?:\/\//i.test(to)
    const isSafeRelative = to.startsWith('/') && !/^\/[/\\]/.test(to)
    if (!isHttpUrl && !isSafeRelative)
      continue

    // A rule that redirects a path to itself is a loop, and the browser is the
    // one that finds out. Absolute targets are left alone: an off-site URL
    // that happens to end in the same path is not a loop.
    if (!isHttpUrl && normalizePath(to) === from)
      continue

    const rawStatus = Number(target?.status)
    const status = [301, 302, 303, 307, 308].includes(rawStatus) ? rawStatus : DEFAULT_REDIRECT_STATUS

    rules.set(subtree ? `${from}/*` : from, {
      from,
      to,
      status,
      preserveQuery: target?.preserveQuery !== false,
      subtree,
    })
  }

  return rules
}

/**
 * The page redirects the route files declare, as a {@link RedirectConfig}.
 *
 * `route.redirect('/old', '/new')` and `route.permanentRedirect()` register in
 * the API process, but a page path is answered here, and this process never
 * loads the route files. `generate:types` writes their page-path redirects to
 * `storage/framework/auto-imports/routes.ts` (`routeRedirects`), and this reads
 * that map, so a redirect declared in `routes/` needs no proxy rule and no hop
 * to the API.
 *
 * A path with a `{parameter}` is skipped: rules here match exact paths. Merge
 * with `config/server.ts` as `{ ...routeRedirects, ...config.server.redirects }`,
 * so a rule written in config wins a clash. Missing or unreadable, it is empty:
 * a redirect must never stop a site from booting.
 */
export async function loadRouteRedirects(file: string = p.storagePath('framework/auto-imports/routes.ts')): Promise<RedirectConfig> {
  if (!existsSync(file))
    return {}

  try {
    const generated = await import(file) as { routeRedirects?: Record<string, { to: string, status?: number }> }
    const redirects: RedirectConfig = {}

    for (const [from, target] of Object.entries(generated.routeRedirects ?? {})) {
      if (from.includes('{') || !target?.to)
        continue

      redirects[from] = { to: target.to, status: target.status }
    }

    return redirects
  }
  catch {
    return {}
  }
}

export interface ResolveRedirectOptions {
  /**
   * The language prefix stx removed from the path before the request reached
   * the app (`/de`), or '' for the default language. See
   * {@link redirectLocalePrefix}.
   */
  localePrefix?: string
}

/** The header stx's server sets to the request's language after it strips the `/<locale>` prefix. */
const STX_LOCALE_HEADER = 'x-stx-locale'
const LOCALE_CODE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i

/**
 * The `/<locale>` prefix stx stripped from this request's path, or ''.
 *
 * With i18n on, stx's server rewrites `/de/attribution` to `/attribution` and
 * records the language in `x-stx-locale` before the app's `onRequest` hook
 * runs, so a redirect rule written for `/de/attribution` never saw its path,
 * and the page rule for `/attribution` sent a German visitor to the English
 * page. The default language carries no prefix, so it yields ''. Only call
 * this when i18n is configured: then stx always sets the header itself, and a
 * client cannot choose it.
 */
export function redirectLocalePrefix(requestHeaders: Headers | undefined, defaultLocale: string | undefined): string {
  const locale = requestHeaders?.get(STX_LOCALE_HEADER) ?? ''
  if (!locale || !defaultLocale || locale === defaultLocale || !LOCALE_CODE.test(locale))
    return ''

  return `/${locale}`
}

/**
 * The response for a redirected path, or undefined to carry on routing.
 *
 * Matching is exact on the normalised path, and an exact rule always wins over
 * a subtree one covering the same URL.
 *
 * ONE wildcard form is supported, `/section/*`, and general pattern rules
 * still are not. The reasoning behind that original restriction stands — a
 * redirect table is read by whoever is debugging a URL at two in the morning,
 * and every wildcard is something they have to simulate in their head — but
 * exact matching cannot express the case that forced this: moving a whole
 * section to another host when some of its pages are dynamic. `/dashboard/*`
 * has to cover `/dashboard/events/42`, and there is no list of exact rules
 * that does.
 *
 * `/section/*` means that subtree and nothing else: whatever followed the
 * prefix is appended to the target, so `/dashboard/events/42` with
 * `'/dashboard/*': 'https://dash.example.com'` lands on
 * `https://dash.example.com/events/42`. No regular expressions, no captures,
 * no ordering to reason about.
 * External fragment navigations use the stx browser handoff header.
 */
export function resolveRedirect(url: URL, rules?: RedirectRules, requestHeaders?: Headers, options: ResolveRedirectOptions = {}): Response | undefined {
  if (!rules?.size)
    return undefined

  const unprefixed = normalizePath(url.pathname)
  if (unprefixed === PROTECTED_PREFIX.slice(0, -1) || unprefixed.startsWith(PROTECTED_PREFIX))
    return undefined

  // The path the visitor asked for, with the language prefix stx took off.
  // A rule written for it (`/de/old`) is the most specific one; failing that,
  // a rule for the page itself (`/old`) applies in every language and keeps
  // the visitor in theirs.
  const prefix = options.localePrefix ?? ''
  const requested = prefix ? normalizePath(prefix + (unprefixed === '/' ? '' : unprefixed)) : unprefixed
  let pathname = requested
  let rule = rules.get(requested) ?? matchSubtree(requested, rules)
  let relocalize = false

  if (!rule && prefix) {
    rule = rules.get(unprefixed) ?? matchSubtree(unprefixed, rules)
    pathname = unprefixed
    relocalize = Boolean(rule)
  }

  if (!rule)
    return undefined

  const base = URL.parse(rule.to, url)
  if (!base)
    return undefined

  if (base.origin === url.origin) {
    // Matching ignores queries and fragments, so these would redirect forever.
    const destination = normalizePath(base.pathname)
    if (destination === rule.from)
      return undefined

    // A move into a child of the source (including /* to /en) would
    // prepend the target again on every visit to the destination.
    const nested = rule.from === '/' || destination.startsWith(`${rule.from}/`)
    if (rule.subtree && nested && (pathname === destination || pathname.startsWith(`${destination}/`)))
      return undefined
  }

  // Keep the fragment separate until both path and query are complete.
  const hashIndex = rule.to.indexOf('#')
  const fragment = hashIndex === -1 ? '' : rule.to.slice(hashIndex)
  let location = hashIndex === -1 ? rule.to : rule.to.slice(0, hashIndex)

  // Append the part of the path the prefix did not claim, so a subtree rule
  // lands on the matching page rather than the target's root.
  if (rule.subtree) {
    const remainder = rule.from === '/' ? (pathname === '/' ? '' : pathname) : pathname.slice(rule.from.length)

    if (remainder) {
      // Collapse leading slashes/backslashes so `/old///evil.com` or a root
      // target `/` cannot construct a protocol-relative `//evil.com` redirect.
      const safeRemainder = remainder.replace(/\\/g, '/').replace(/^\/+/, '/')
      const qIdx = location.indexOf('?')

      if (qIdx !== -1) {
        const prefix = location.slice(0, qIdx).replace(/\/$/, '')
        location = `${prefix}${safeRemainder}${location.slice(qIdx)}`
      }
      else {
        location = location.replace(/\/$/, '') + safeRemainder
      }
    }
  }

  // Relative redirect targets must never turn into protocol-relative (`//host`)
  // or backslash (`/\host`) open redirects.
  if (!/^https?:\/\//i.test(rule.to) && /^\/[/\\]/.test(location)) {
    location = `/${location.replace(/^[/\\]+/, '')}`
  }

  // A page rule matched under a language prefix lands on the same page in
  // that language. Off-site targets are another site's business.
  if (relocalize && !/^https?:\/\//i.test(rule.to))
    location = location === '/' ? prefix : `${prefix}${location}`

  if (rule.preserveQuery && url.search) {
    // Merge rather than overwrite, so a target that carries its own query
    // string keeps it and the incoming one is appended.
    location += location.includes('?') ? `&${url.search.slice(1)}` : url.search
  }

  location += fragment
  const external = base.origin !== url.origin

  if (external && requestHeaders?.get('X-STX-Router') === 'true') {
    // stx would otherwise follow the redirect as a fetch subject to CORS.
    return new Response(null, {
      headers: { 'X-STX-Location': location, 'Cache-Control': 'no-store', 'Vary': 'X-STX-Router' },
    })
  }

  return new Response(null, {
    status: rule.status,
    headers: {
      'Location': location,
      ...(external && { Vary: 'X-STX-Router' }),
      // A permanent redirect is worth caching; a temporary one is not, and
      // caching it is how a seasonal rule outlives the season.
      'Cache-Control': rule.status === 301 || rule.status === 308
        ? 'public, max-age=3600'
        : 'no-store',
    },
  })
}

interface SubtreeIndex {
  size: number
  byFirstSegment: Map<string, RedirectRule[]>
  rootRule?: RedirectRule
}

const subtreeIndexCache = new WeakMap<RedirectRules, SubtreeIndex>()

function firstPathSegment(pathname: string): string {
  if (pathname.length <= 1)
    return ''

  const nextSlash = pathname.indexOf('/', 1)
  return nextSlash === -1 ? pathname.slice(1) : pathname.slice(1, nextSlash)
}

function getSubtreeIndex(rules: RedirectRules): SubtreeIndex {
  const cached = subtreeIndexCache.get(rules)
  if (cached && cached.size === rules.size)
    return cached

  const byFirstSegment = new Map<string, RedirectRule[]>()
  let rootRule: RedirectRule | undefined

  for (const rule of rules.values()) {
    if (!rule.subtree)
      continue

    if (rule.from === '/') {
      rootRule = rule
      continue
    }

    const seg = firstPathSegment(rule.from)
    let bucket = byFirstSegment.get(seg)

    if (!bucket) {
      bucket = []
      byFirstSegment.set(seg, bucket)
    }

    bucket.push(rule)
  }

  for (const bucket of byFirstSegment.values())
    bucket.sort((a, b) => b.from.length - a.from.length)

  const index: SubtreeIndex = { size: rules.size, byFirstSegment, rootRule }
  subtreeIndexCache.set(rules, index)
  return index
}

/**
 * The subtree rule claiming this path, if any.
 *
 * The LONGEST matching prefix wins, so a more specific section can be carved
 * out of a broader one (`/dashboard/reports/*` beside `/dashboard/*`) without
 * depending on declaration order.
 */
function matchSubtree(pathname: string, rules: RedirectRules): RedirectRule | undefined {
  const index = getSubtreeIndex(rules)
  const bucket = index.byFirstSegment.get(firstPathSegment(pathname))

  if (bucket) {
    for (let i = 0; i < bucket.length; i++) {
      const rule = bucket[i]!
      if (pathname === rule.from || pathname.startsWith(`${rule.from}/`))
        return rule
    }
  }

  if (index.rootRule && pathname.startsWith('/'))
    return index.rootRule

  return undefined
}

/**
 * A one-line summary for the dev server's boot output.
 *
 * Same reasoning as `describeApiProxyRules`: a redirect you did not expect is
 * very hard to diagnose when the rule that caused it is invisible.
 */
export function describeRedirectRules(rules: RedirectRules): string {
  if (!rules.size)
    return 'none'

  const shown = [...rules.values()].slice(0, 3).map(rule => `${rule.from} → ${rule.to}`)
  const rest = rules.size - shown.length

  return rest > 0 ? `${shown.join(', ')} (+${rest} more)` : shown.join(', ')
}
