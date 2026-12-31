/**
 * Security headers for responses from the views server.
 *
 * The default rules provide frame, referrer, MIME, opener, and permissions
 * policies. HSTS defaults on for a public HTTPS `APP_URL`. Page CSP is opt-in
 * through `config.server.security.csp`, and a compliance profile sends it
 * report-only when the app sets none. The router handles the API policy
 * configured by `STACKS_CSP`.
 */

import type { ComplianceProfile } from '@stacksjs/types'
import process from 'node:process'
import { complianceDefault, complianceProfile, securityHeadersDisabled } from '@stacksjs/config/compliance'
import { log } from '@stacksjs/logging/runtime'

/** Paths another origin is allowed to frame. */
export interface EmbeddableRules {
  /** Exact paths. */
  paths: string[]
  /** Path prefixes, stored with a trailing slash. */
  prefixes: string[]
}

/**
 * Everything the views server stamps on a page, resolved once at boot.
 *
 * A `null` header is not sent. `resolveEmbeddableRules()` alone still gives
 * the original three headers, so a caller that never resolved these is
 * unchanged.
 */
export interface ViewSecurityRules extends EmbeddableRules {
  hsts?: string | null
  crossOriginOpenerPolicy?: string | null
  permissionsPolicy?: string | null
  /** The page CSP, or null when the app has not turned it on. */
  csp?: ResolvedPageCsp | null
}

/** CSP directives: each a list of sources, or `false` to drop a default one. */
export type CspDirectives = Record<string, readonly string[] | false>

/** `config.server.security.csp`. */
export type PageCspOption = boolean | 'report-only' | {
  /** Send `Content-Security-Policy-Report-Only`, which reports and blocks nothing. */
  reportOnly?: boolean
  /** Merged over the defaults; the nonce is always added to `script-src`. */
  directives?: CspDirectives
  /** Where the browser posts violation reports. */
  reportUri?: string
  /**
   * Opt-in post-render HTMLRewriter pass that stamps `nonce="..."` on every
   * `<script>` tag. Defaults to `false` because blindly noncing post-render
   * HTML also nonces attacker-injected `<script>` tags; prefer passing
   * `cspNonce()` directly into trusted templates.
   */
  stampHtmlNonces?: boolean
}

interface CspWidening {
  added: Record<string, readonly string[]>
  applies: (pathname: string) => boolean
}

interface ResolvedPageCsp {
  reportOnly: boolean
  directives: CspDirectives
  reportUri?: string
  stampHtmlNonces: boolean
  /** Framework features' added sources, composed per path (`allowCspSources`). */
  widenings?: CspWidening[]
  /** Cached merged directives keyed by the active widening indices for a path. */
  widenedCache?: Map<string, CspDirectives>
}

/** Sources a framework feature needs a page policy to allow, by directive. */
export type CspSources = Record<string, readonly string[]>

/** For `allowCspSources`. */
export interface AllowCspSourcesOptions {
  /** The paths whose policy gets the sources. Every path, when left out. */
  applies?: (pathname: string) => boolean
  /** What needs them, for the warning when the app's policy refuses: `the analytics tag`. */
  what?: string
  /** Told about a directive the app set to `'none'`. Logged as a warning when left out. */
  onWarning?: (message: string) => void
}

/** The page security settings in `config.server.security`. */
export interface ViewSecurityOptions {
  embeddable?: readonly string[]
  hsts?: boolean | string
  crossOriginOpenerPolicy?: string | false
  permissionsPolicy?: Record<string, string> | false
  csp?: PageCspOption
}

const HSTS_DEFAULT = 'max-age=31536000; includeSubDomains'

/**
 * Off only for features no stx composable uses: camera, microphone,
 * geolocation, clipboard, fullscreen, wake lock and the sensors all have
 * one, and Stripe's payment iframe needs `payment`.
 */
const PERMISSIONS_POLICY_DEFAULT: Record<string, string> = {
  'browsing-topics': '()',
  'usb': '()',
  'serial': '()',
  'hid': '()',
  'bluetooth': '()',
  'midi': '()',
}

/**
 * Whether `APP_URL` is an https address on a real host, which is when HSTS is
 * safe to send. Over http a browser ignores HSTS anyway; on a local host it
 * would pin `*.localhost` or a `.test` domain to HTTPS for a year, which is
 * why this path never sent it before.
 */
export function servesHttpsPublicly(appUrl: string | undefined): boolean {
  if (!appUrl) return false

  let url: URL
  try { url = new URL(appUrl.includes('://') ? appUrl : `https://${appUrl}`) }
  catch { return false }
  if (url.protocol !== 'https:') return false

  const host = url.hostname.replace(/^\[|\]$/g, '')
  return !(host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.test') || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host))
}

/**
 * The page security rules from `config.server.security` and `APP_URL`
 * (stacksjs/stacks#3358). Resolved once at boot, like the embeddable rules.
 *
 * With `csp` unset, a compliance profile sends the default page policy
 * report-only (stacksjs/stacks#3616): the browser reports what it would block
 * and blocks nothing, because an enforced policy stops stx pages that compile
 * their bindings in the browser. The app's own `csp`, `false` included, wins.
 */
export function resolveViewSecurityRules(security: ViewSecurityOptions | undefined, appUrl: string | undefined, profile: ComplianceProfile = complianceProfile()): ViewSecurityRules {
  const rules: ViewSecurityRules = resolveEmbeddableRules(security?.embeddable)

  const hsts = security?.hsts
  rules.hsts = hsts === false ? null : typeof hsts === 'string' ? hsts : servesHttpsPublicly(appUrl) ? HSTS_DEFAULT : null

  const coop = security?.crossOriginOpenerPolicy
  rules.crossOriginOpenerPolicy = coop === false ? null : coop || 'same-origin-allow-popups'

  const permissions = security?.permissionsPolicy
  rules.permissionsPolicy = permissions === false
    ? null
    : Object.entries({ ...PERMISSIONS_POLICY_DEFAULT, ...permissions }).map(([feature, allow]) => `${feature}=${allow}`).join(', ')

  const csp = security?.csp ?? complianceDefault('pageCsp', undefined, false, profile)
  rules.csp = !csp
    ? null
    : csp === true || csp === 'report-only'
      ? { reportOnly: csp === 'report-only', directives: {}, stampHtmlNonces: false }
      : { reportOnly: csp.reportOnly === true, directives: csp.directives ?? {}, reportUri: csp.reportUri, stampHtmlNonces: csp.stampHtmlNonces === true }

  return rules
}

/**
 * The rules with a page policy that also allows `sources`, for something the
 * framework itself puts on the page.
 *
 * The injected analytics tag is the case: with `analytics.injectHead` and
 * `security.csp` both on, the framework wrote `<script
 * src="https://analyticshq.org/script.js">` into a page whose policy it also
 * wrote as `script-src 'self'`, so the browser refused the tag and its
 * beacon, and nothing said so. The app had asked for both, and each was
 * doing what it was told.
 *
 * Sources are added to what the app's directive already lists, or to
 * `default-src` when the app dropped the directive, since that is what the
 * browser then applies. A directive nothing restricts is left alone. One the
 * app set to `'none'` stays `'none'`, with a warning, because that is a
 * refusal and not a default.
 *
 * Without a page policy the rules come back as they were. Resolved once at
 * boot, like the rest.
 */
export function allowCspSources(rules: ViewSecurityRules, sources: CspSources | undefined, options: AllowCspSourcesOptions = {}): ViewSecurityRules {
  const csp = rules.csp
  if (!csp || !sources)
    return rules

  const effective: Record<string, readonly string[] | false> = { ...PAGE_CSP_DEFAULTS, ...csp.directives }
  const added: Record<string, readonly string[]> = {}

  for (const [name, wanted] of Object.entries(sources)) {
    const clean = wanted.map(sanitizeCspToken).filter(Boolean)
    const base = effective[name] || effective['default-src']
    if (clean.length === 0 || !base)
      continue

    if (base.some(source => source.toLowerCase() === "'none'")) {
      const warn = options.onWarning ?? ((message: string) => log.warn(message))
      warn(`[security] The page Content-Security-Policy sets ${effective[name] ? name : 'default-src'} to 'none', so the browser will block ${options.what ?? 'what the framework adds to the page'} (${clean.join(' ')}). List the sources in server.security.csp.directives, or turn the feature off.`)
      continue
    }

    const missing = clean.filter(source => !base.includes(source))
    if (missing.length > 0)
      added[name] = [...base, ...missing]
  }

  if (Object.keys(added).length === 0)
    return rules

  const nextWidening: CspWidening = {
    added,
    applies: options.applies ?? (() => true),
  }
  return {
    ...rules,
    csp: {
      ...csp,
      widenings: [...(csp.widenings ?? []), nextWidening],
      widenedCache: new Map(),
    },
  }
}

function resolveDirectivesForPath(csp: ResolvedPageCsp, pathname: string): CspDirectives {
  const widenings = csp.widenings
  if (!widenings || widenings.length === 0)
    return csp.directives

  const active: CspWidening[] = []
  let cacheKey = ''

  for (let i = 0; i < widenings.length; i++) {
    const widening = widenings[i]!

    if (widening.applies(pathname)) {
      active.push(widening)
      cacheKey += cacheKey ? `,${i}` : `${i}`
    }
  }

  if (active.length === 0)
    return csp.directives

  const cached = csp.widenedCache?.get(cacheKey)
  if (cached)
    return cached

  const merged: CspDirectives = { ...csp.directives }

  for (const widening of active) {
    for (const [name, sources] of Object.entries(widening.added)) {
      const existing = merged[name]

      if (!existing) {
        merged[name] = [...sources]
        continue
      }

      const next = [...existing]

      for (const source of sources) {
        if (!next.includes(source))
          next.push(source)
      }

      merged[name] = next
    }
  }

  csp.widenedCache?.set(cacheKey, merged)
  return merged
}

/**
 * The page policy's defaults. Scripts must be the page's own or carry this
 * response's nonce; styles may be inline, because stx and ts-css write style
 * attributes, and a nonce in `style-src` would make browsers ignore
 * `'unsafe-inline'` and block them.
 */
const PAGE_CSP_DEFAULTS: Record<string, readonly string[]> = {
  'default-src': ["'self'"],
  'script-src': ["'self'"],
  'style-src': ["'self'", "'unsafe-inline'"],
  'img-src': ["'self'", 'data:', 'blob:', 'https:'],
  'font-src': ["'self'", 'data:'],
  'connect-src': ["'self'"],
  'object-src': ["'none'"],
  'base-uri': ["'self'"],
  'form-action': ["'self'"],
  'frame-ancestors': ["'self'"],
}

/**
 * The CSP header value for one response: the defaults, then the app's
 * directives over them, with `nonce` added to `script-src`. An embeddable
 * path has no `frame-ancestors`, the CSP twin of its missing X-Frame-Options.
 */
function sanitizeCspToken(value: string): string {
  // Strip CR/LF, NUL, and `;` so no source or report-uri can inject new CSP directives or headers.
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\r\n\0;]/g, '').trim()
}

function sanitizeCspNonce(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\r\n\0;'\s]/g, '')
}

interface CompiledCspTemplate {
  prefix: string
  suffix: string
  hasNonceSlot: boolean
}

const cspTemplateCache = new WeakMap<CspDirectives, Map<string, CompiledCspTemplate>>()

function compilePageCspTemplate(directives: CspDirectives, embeddable: boolean, reportUri?: string): CompiledCspTemplate {
  const key = `${embeddable ? '1' : '0'}|${reportUri ?? ''}`
  let byKey = cspTemplateCache.get(directives)
  const existing = byKey?.get(key)
  if (existing)
    return existing

  const merged: Record<string, readonly string[] | false> = { ...PAGE_CSP_DEFAULTS, ...directives }
  if (embeddable && !directives['frame-ancestors'])
    merged['frame-ancestors'] = false

  const beforeParts: string[] = []
  const afterParts: string[] = []
  let noncePrefixPart = ''
  let hasNonceSlot = false

  for (const [rawName, sources] of Object.entries(merged)) {
    if (sources === false) continue

    const name = sanitizeCspToken(rawName)
    if (!name || !/^[a-z0-9-]+$/i.test(name)) continue

    const cleanSources = sources.map(sanitizeCspToken).filter(Boolean)
    const skipNonce = name === 'script-src' && cleanSources.some(s => s.toLowerCase() === "'none'")

    if (name === 'script-src' && !skipNonce) {
      hasNonceSlot = true
      noncePrefixPart = cleanSources.length > 0 ? `${name} ${cleanSources.join(' ')}` : name
    }
    else {
      const part = cleanSources.length > 0 ? `${name} ${cleanSources.join(' ')}` : name
      if (hasNonceSlot)
        afterParts.push(part)
      else
        beforeParts.push(part)
    }
  }

  const safeReportUri = reportUri ? sanitizeCspToken(reportUri) : ''

  if (safeReportUri) {
    if (hasNonceSlot)
      afterParts.push(`report-uri ${safeReportUri}`)
    else
      beforeParts.push(`report-uri ${safeReportUri}`)
  }

  const compiled: CompiledCspTemplate = hasNonceSlot
    ? {
        prefix: beforeParts.length > 0 ? `${beforeParts.join('; ')}; ${noncePrefixPart}` : noncePrefixPart,
        suffix: afterParts.length > 0 ? `; ${afterParts.join('; ')}` : '',
        hasNonceSlot: true,
      }
    : {
        prefix: beforeParts.join('; '),
        suffix: '',
        hasNonceSlot: false,
      }

  if (!byKey) {
    byKey = new Map()
    cspTemplateCache.set(directives, byKey)
  }

  byKey.set(key, compiled)
  return compiled
}

export function pageContentSecurityPolicy(directives: CspDirectives, nonce: string, embeddable: boolean, reportUri?: string): string {
  const template = compilePageCspTemplate(directives, embeddable, reportUri)
  if (!template.hasNonceSlot)
    return template.prefix

  const safeNonce = sanitizeCspNonce(nonce)
  if (!safeNonce)
    return `${template.prefix}${template.suffix}`

  return `${template.prefix} 'nonce-${safeNonce}'${template.suffix}`
}

/** 16 random bytes, base64: a CSP nonce. */
function newNonce(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64')
}

/**
 * The page with a nonce on every `<script>` and the policy that allows them.
 * Only an HTML response is rewritten, and one that already carries a policy
 * of its own is left as it is.
 */
function withPageCsp(response: Response, csp: ResolvedPageCsp, embeddable: boolean, pathname: string): Response {
  const header = csp.reportOnly ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy'

  if (!/^text\/html\b/i.test(response.headers.get('Content-Type') ?? '')
    || response.headers.has('Content-Security-Policy') || response.headers.has('Content-Security-Policy-Report-Only'))
    return response

  const upstreamNonce = response.headers.get('X-CSP-Nonce')
  const nonce = csp.stampHtmlNonces ? newNonce() : (upstreamNonce ? sanitizeCspNonce(upstreamNonce) : '')
  const baseResponse = csp.stampHtmlNonces && nonce
    ? new HTMLRewriter()
        .on('script', { element(element) { element.setAttribute('nonce', nonce) } })
        .transform(response)
    : response
  const headers = new Headers(baseResponse.headers)
  const directives = resolveDirectivesForPath(csp, pathname)
  headers.set(header, pageContentSecurityPolicy(directives, nonce, embeddable, csp.reportUri))
  if (nonce)
    headers.set('Cache-Control', 'private, no-store')
  if (csp.stampHtmlNonces && nonce)
    headers.delete('Content-Length')
  return new Response(baseResponse.body, { status: response.status, statusText: response.statusText, headers })
}

let _isDisabledCache: boolean | undefined

/**
 * The same escape hatch the router honours, so an app behind a proxy that
 * injects its own headers can turn both off with one variable rather than
 * discovering they are configured in two places. Under a compliance profile
 * it is ignored wherever the app is deployed (stacksjs/stacks#3616).
 */
function isDisabled(): boolean {
  if (_isDisabledCache !== undefined)
    return _isDisabledCache

  _isDisabledCache = securityHeadersDisabled()
  if (!_isDisabledCache && process.env.STACKS_SECURITY_HEADERS_DISABLE === 'true')
    log.warn('[security] STACKS_SECURITY_HEADERS_DISABLE is ignored: the compliance profile keeps the security headers on wherever the app is deployed (stacksjs/stacks#3616).')
  return _isDisabledCache
}

/**
 * Normalise `config.server.security.embeddable` into the rules the
 * per-response check reads.
 *
 * Resolved once at boot, mirroring `resolveApiProxyRules`: `@stacksjs/config`
 * populates overrides asynchronously, so a per-request read would answer
 * differently depending on how far boot had progressed.
 *
 * An entry ending in `/` is a prefix; anything else is an exact path.
 */
export function resolveEmbeddableRules(input?: readonly string[]): EmbeddableRules {
  const paths: string[] = []
  const prefixes: string[] = []

  for (const raw of input ?? []) {
    const entry = String(raw).trim()
    if (!entry || !entry.startsWith('/'))
      continue

    if (entry.endsWith('/') && entry.length > 1) {
      if (!prefixes.includes(entry))
        prefixes.push(entry)
      continue
    }

    if (!paths.includes(entry))
      paths.push(entry)
  }

  return { paths, prefixes }
}

/** `/embed/` as a prefix matches `/embed` and `/embed/anything`. */
function matchesPrefix(pathname: string, prefix: string): boolean {
  return pathname.startsWith(prefix) || pathname === prefix.slice(0, -1)
}

/** Whether this path is one the app said another origin may frame. */
export function isEmbeddablePath(pathname: string, rules: EmbeddableRules): boolean {
  if (rules.paths.includes(pathname))
    return true

  return rules.prefixes.some(prefix => matchesPrefix(pathname, prefix))
}

/**
 * Stamp the view security headers onto a response.
 *
 * Mutates `response.headers` in place and returns `undefined`, so a caller
 * that has nothing else to change can leave the original response alone.
 * A response with immutable headers (a `Response.redirect()`, for instance)
 * cannot be mutated, so it is rebuilt and returned - the same shape
 * `stacks-router.ts` already uses for this case.
 *
 * Existing security headers take precedence. A generated document nonce
 * makes the HTML response private and uncacheable.
 */
function fastPathname(url: string): string {
  const schemeIdx = url.indexOf('://')

  if (schemeIdx === -1) {
    const q = url.search(/[?#]/)
    return q === -1 ? url : url.slice(0, q)
  }

  const slashIdx = url.indexOf('/', schemeIdx + 3)
  if (slashIdx === -1)
    return '/'

  const qIdx = url.indexOf('?', slashIdx)
  const hIdx = url.indexOf('#', slashIdx)
  let end = url.length
  if (qIdx !== -1 && qIdx < end) end = qIdx
  if (hIdx !== -1 && hIdx < end) end = hIdx
  return url.slice(slashIdx, end)
}

export function applyViewSecurityHeaders(
  req: Request,
  response: Response,
  rules: EmbeddableRules | ViewSecurityRules,
): Response | undefined {
  if (isDisabled())
    return undefined

  const pathname = fastPathname(req.url)
  const embeddable = isEmbeddablePath(pathname, rules)

  const wanted: Array<[string, string]> = [
    ['X-Content-Type-Options', 'nosniff'],
    ['Referrer-Policy', 'strict-origin-when-cross-origin'],
  ]

  // The only header that actually blocks embedding, so it is the only one an
  // embeddable route opts out of. An app that needs a narrower rule than
  // "same origin only" wants CSP `frame-ancestors`, which it can set itself
  // now that nothing overwrites it.
  if (!embeddable)
    wanted.push(['X-Frame-Options', 'SAMEORIGIN'])

  const view = rules as ViewSecurityRules
  if (view.hsts)
    wanted.push(['Strict-Transport-Security', view.hsts])
  if (view.crossOriginOpenerPolicy)
    wanted.push(['Cross-Origin-Opener-Policy', view.crossOriginOpenerPolicy])
  if (view.permissionsPolicy)
    wanted.push(['Permissions-Policy', view.permissionsPolicy])

  const missing = wanted.filter(([name]) => !response.headers.has(name))
  let secured: Response | undefined

  if (missing.length > 0) {
    try {
      for (const [name, value] of missing)
        response.headers.set(name, value)
    }
    catch {
      // Immutable headers (`Response.redirect()`, some cached responses).
      const headers = new Headers(response.headers)
      for (const [name, value] of missing)
        headers.set(name, value)

      secured = new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    }
  }

  if (!view.csp)
    return secured

  const current = secured ?? response
  const withCsp = withPageCsp(current, view.csp, embeddable, pathname)
  return withCsp === current ? secured : withCsp
}

/** Test helper - reset the cached env-derived flag. */
export function __resetViewSecurityHeadersCache(): void {
  _isDisabledCache = undefined
}
