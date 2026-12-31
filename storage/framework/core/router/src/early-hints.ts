/**
 * HTTP `103 Early Hints` (RFC 8297) and RFC 8288 `Link` preload helpers.
 *
 * Allows route handlers and middleware to either:
 * - emit a `103 Early Hints` informational `Response` (`createEarlyHintsResponse` / `response.earlyHints(hints)`), or
 * - attach RFC 8288 `Link` preload headers onto a final `Response` (`withPreloadHints` / `response.earlyHints(hints, res)`),
 *   which CDNs (Cloudflare, Fastly, CloudFront) and reverse proxies automatically promote to `103 Early Hints` frames.
 */

export type EarlyHintRel = 'preload' | 'preconnect' | 'modulepreload' | 'dns-prefetch' | 'prefetch'

export type EarlyHintAs =
  | 'style'
  | 'script'
  | 'font'
  | 'image'
  | 'fetch'
  | 'document'
  | 'audio'
  | 'video'
  | 'track'
  | 'worker'
  | 'object'
  | 'embed'
  | (string & {})

export interface EarlyHint {
  /** Target URI (relative path or absolute URL). */
  href: string
  /** Link relation type (default: `'preload'`). */
  rel?: EarlyHintRel | (string & {})
  /** Destination type for `rel=preload` (e.g. `'style'`, `'script'`, `'font'`, `'image'`). */
  as?: EarlyHintAs
  /** CORS credentials mode (`true` emits `; crossorigin`, or `'anonymous'` / `'use-credentials'`). */
  crossorigin?: boolean | 'anonymous' | 'use-credentials'
  /** Optional MIME media type (e.g. `'font/woff2'`). */
  type?: string
  /** Optional fetch priority (`'high' | 'low' | 'auto'`). */
  fetchpriority?: 'high' | 'low' | 'auto'
  /** Optional media query for responsive preloads. */
  media?: string
  /** Optional `imagesrcset` for responsive image preloads. */
  imagesrcset?: string
  /** Optional `imagesizes` for responsive image preloads. */
  imagesizes?: string
  /** Opt out of HTTP/2 server push (`; nopush`). */
  nopush?: boolean
}

// eslint-disable-next-line no-control-regex
const UNSAFE_HEADER_CHARS = /[\r\n\x00-\x1F\x7F]/
const TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function assertSafeValue(value: string, field: string): string {
  if (!value || UNSAFE_HEADER_CHARS.test(value))
    throw new TypeError(`Early hint "${field}" must be a non-empty string without control characters.`)

  return value
}

function assertSafeHref(href: string): string {
  const safe = assertSafeValue(href.trim(), 'href')
  if (safe.includes('>') || safe.includes('<'))
    throw new TypeError('Early hint "href" must not contain angle brackets (< or >).')

  return safe
}

function formatTokenOrQuoted(value: string, field: string): string {
  const safe = assertSafeValue(value, field)
  if (TOKEN_PATTERN.test(safe))
    return safe

  return `"${safe.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function formatQuoted(value: string, field: string): string {
  const safe = assertSafeValue(value, field)
  return `"${safe.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Format one or more {@link EarlyHint} descriptors into RFC 8288 `Link` header values.
 *
 * @example
 * ```ts
 * formatEarlyHintsLinks([
 *   { href: '/assets/app.css', as: 'style' },
 *   { href: '/assets/inter.woff2', as: 'font', type: 'font/woff2', crossorigin: true },
 * ])
 * // [
 * //   '</assets/app.css>; rel=preload; as=style',
 * //   '</assets/inter.woff2>; rel=preload; as=font; type="font/woff2"; crossorigin',
 * // ]
 * ```
 */
export function formatEarlyHintsLinks(hints: EarlyHint | readonly EarlyHint[]): string[] {
  const list = Array.isArray(hints) ? hints : [hints]
  const links: string[] = []

  for (const hint of list) {
    const href = assertSafeHref(hint.href)
    const rel = formatTokenOrQuoted(hint.rel ?? 'preload', 'rel')
    const parts = [`<${href}>`, `rel=${rel}`]

    if (hint.as !== undefined)
      parts.push(`as=${formatTokenOrQuoted(hint.as, 'as')}`)

    if (hint.type !== undefined)
      parts.push(`type=${formatQuoted(hint.type, 'type')}`)

    if (hint.crossorigin === true) {
      parts.push('crossorigin')
    }
    else if (typeof hint.crossorigin === 'string') {
      parts.push(`crossorigin=${formatTokenOrQuoted(hint.crossorigin, 'crossorigin')}`)
    }

    if (hint.fetchpriority !== undefined)
      parts.push(`fetchpriority=${formatTokenOrQuoted(hint.fetchpriority, 'fetchpriority')}`)

    if (hint.media !== undefined)
      parts.push(`media=${formatQuoted(hint.media, 'media')}`)

    if (hint.imagesrcset !== undefined)
      parts.push(`imagesrcset=${formatQuoted(hint.imagesrcset, 'imagesrcset')}`)

    if (hint.imagesizes !== undefined)
      parts.push(`imagesizes=${formatQuoted(hint.imagesizes, 'imagesizes')}`)

    if (hint.nopush === true)
      parts.push('nopush')

    links.push(parts.join('; '))
  }

  return links
}

/**
 * `Response` subclass representing an HTTP `103 Early Hints` informational response.
 *
 * The Fetch `Response` constructor restricts status codes to `101` or `200..599`,
 * throwing a `RangeError` for `103` in Bun and browsers. Subclassing `Response`
 * preserves `instanceof Response` and Web `Headers` semantics while reporting
 * `status === 103`, `statusText === 'Early Hints'`, and `ok === false`.
 */
export class EarlyHintsResponse extends Response {
  readonly links: readonly string[]

  constructor(links: readonly string[], extraHeaders?: HeadersInit) {
    const headers = new Headers(extraHeaders)
    for (const link of links)
      headers.append('Link', link)
    super(null, { status: 200, headers })
    this.links = Object.freeze([...links])
  }

  override get status(): number {
    return 103
  }

  override get statusText(): string {
    return 'Early Hints'
  }

  override get ok(): boolean {
    return false
  }
}

/**
 * Create an HTTP `103 Early Hints` response containing RFC 8288 `Link` headers.
 */
export function createEarlyHintsResponse(
  hints: EarlyHint | readonly EarlyHint[],
  extraHeaders?: HeadersInit,
): EarlyHintsResponse {
  const links = formatEarlyHintsLinks(hints)
  return new EarlyHintsResponse(links, extraHeaders)
}

/**
 * Attach RFC 8288 `Link` preload headers onto an existing `Response`.
 *
 * Mutates `response.headers` in place when mutable, or returns a new `Response`
 * preserving body, status, and existing headers when `response.headers` is immutable.
 */
export function withPreloadHints(
  response: Response,
  hints: EarlyHint | readonly EarlyHint[],
): Response {
  const links = formatEarlyHintsLinks(hints)
  if (links.length === 0)
    return response

  try {
    for (const link of links)
      response.headers.append('Link', link)
    return response
  }
  catch {
    const headers = new Headers(response.headers)
    for (const link of links)
      headers.append('Link', link)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}
