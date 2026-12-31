/**
 * "Is this request JSON-shaped?" — the single source of truth used across
 * the framework to decide JSON vs HTML for responses (errors, primitives,
 * empty results) and to widen request-body parsing to every JSON variant.
 *
 * The historical bug was scattered ad-hoc checks: `error-handler` looked at
 * `Accept`, `formatResult` ignored the request entirely, `parseRequestBody`
 * did `contentType.includes('application/json')` so `application/vnd.api+json`
 * went unparsed. Centralizing the decision here means a future tweak (e.g.,
 * treating an `apiResponse: true` route group as always-JSON) lands in one
 * place and every response path picks it up.
 */

/**
 * Matches `application/json` plus any RFC-6838 structured-suffix subtype:
 * `application/vnd.api+json`, `application/ld+json`, `application/hal+json`,
 * `application/problem+json`, etc. Case-insensitive; tolerates whitespace
 * around the type and before a `;` (`application/json ; charset=utf-8` is
 * a valid header), and the subtype stops at the parameters - `.+` used to run
 * on into them, so `application/x; a=b+json` counted as JSON.
 */
export const JSON_CONTENT_TYPE: RegExp = /^\s*application\/(?:json|[^\s;]+\+json)\s*(?:;|$)/i

/**
 * Parse the RFC 9110 quality (`q=`) weight for an exact media type (or
 * structured `+json` suffix when matching `application/json`) in an `Accept`
 * header. Returns `-1` when the media type is not explicitly listed, `0` when
 * explicitly excluded (`q=0`), or `(0, 1]` otherwise.
 */
export function acceptMediaQuality(accept: string, mediaType: string): number {
  if (!accept)
    return -1

  const target = mediaType.toLowerCase()
  const matchJsonSuffix = target === 'application/json'
  let best = -1

  for (const part of accept.split(',')) {
    const [rawType = '', ...params] = part.trim().toLowerCase().split(';')
    const type = rawType.trim()
    if (!type)
      continue

    const exactMatch = type === target
    const suffixMatch = matchJsonSuffix && type.startsWith('application/') && type.endsWith('+json')
    if (!exactMatch && !suffixMatch)
      continue

    let q = 1

    for (const param of params) {
      const trimmed = param.trim()

      if (trimmed.startsWith('q=')) {
        const parsed = Number(trimmed.slice(2).trim())
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
        break
      }
    }

    if (q > best)
      best = q
  }

  return best
}

/**
 * Returns true when responses to this request should default to JSON.
 *
 * Decision order (first match wins):
 *
 *   1. `Content-Type` matches {@link JSON_CONTENT_TYPE} — the client sent
 *      JSON, the framework reciprocates.
 *   2. `Sec-Fetch-Dest: document` — explicit top-level browser navigation;
 *      negative signal that takes priority over any `Accept: *\/*` fallback.
 *   3. `Accept` quality negotiation (RFC 9110):
 *      - Explicit `text/html` with `q > 0` selects HTML unless an explicit
 *        JSON media type (`application/json`, `application/problem+json`,
 *        `application/*+json`) has a strictly higher quality weight.
 *      - `text/html;q=0` explicitly excludes HTML → JSON.
 *   4. Otherwise → JSON. This covers `Accept: *\/*` (browser `fetch()`
 *      default), `Accept: application/json`, curl's default, and API
 *      clients that omit the header entirely.
 */
export function isApiRequest(req: Request | { headers: Headers }): boolean {
  const headers = req.headers

  const contentType = headers.get('content-type') || ''
  if (contentType === 'application/json' || JSON_CONTENT_TYPE.test(contentType)) return true

  // Explicit browser navigation — never JSON-shaped, regardless of Accept.
  // Browsers also send this for top-level redirects, so it's a stronger
  // signal than the Accept header alone.
  if (headers.get('sec-fetch-dest') === 'document') return false

  const accept = headers.get('accept') || ''

  if (accept) {
    const htmlQ = acceptMediaQuality(accept, 'text/html')

    if (htmlQ > 0) {
      const jsonQ = acceptMediaQuality(accept, 'application/json')
      if (jsonQ > htmlQ)
        return true

      return false
    }
  }

  // No HTML signal anywhere — assume the caller wants JSON. Covers:
  //   - `Accept: */*`            (browser fetch default, curl default)
  //   - `Accept: application/json` (API clients that bother to set it)
  //   - no Accept header at all   (most HTTP libraries' default)
  //   - `X-Requested-With: XMLHttpRequest` (legacy XHR clients)
  return true
}
