/**
 * Shared helpers for the analytics drivers.
 *
 * Every driver emits a `<script>` tag, either as raw HTML or as the
 * `[tag, attributes]` pair the Stacks/BunPress docs `head` array expects, so the
 * tag shape and the escaping live here rather than once per driver.
 */

/** A single head entry: the tag name plus its attributes. */
export type AnalyticsHeadTag = [string, Record<string, string>]

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Validate a script URL before placing it in `<script src="...">`.
 *
 * Accepts:
 * - Safe root-relative paths (`/js/script.js`), excluding protocol-relative `//...` and `/\...`.
 * - `https://` URLs without embedded credentials.
 * - `http://` URLs ONLY on explicit loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) for local dev.
 *
 * Rejects `javascript:`, `data:`, `vbscript:`, `blob:`, `file:`, control chars, and remote plaintext `http:`.
 */
export function validateScriptUrl(rawUrl: string, label = 'Analytics scriptUrl'): string {
  const raw = String(rawUrl ?? '')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(raw))
    throw new Error(`${label} must not contain control characters`)

  const trimmed = raw.trim()
  if (!trimmed)
    throw new Error(`${label} must not be empty`)
  if (/\s/.test(trimmed))
    throw new Error(`${label} must not contain whitespace`)

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\'))
      throw new Error(`${label} must not be a protocol-relative URL`)

    return trimmed
  }

  let parsed: URL

  try {
    parsed = new URL(trimmed)
  }
  catch {
    throw new Error(`${label} must be a valid https:// URL or root-relative path`)
  }

  if (parsed.username || parsed.password)
    throw new Error(`${label} must not contain embedded credentials`)

  if (parsed.protocol === 'https:')
    return trimmed

  if (parsed.protocol === 'http:' && LOCAL_HTTP_HOSTS.has(parsed.hostname.toLowerCase()))
    return trimmed

  throw new Error(`${label} must use https:// (or a root-relative path); scheme "${parsed.protocol}" is disallowed`)
}

/**
 * Escape a value for safe insertion into an HTML attribute.
 */
export function escapeAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Serialize a value as a JavaScript string literal for inline script bodies.
 *
 * `JSON.stringify` handles quoting and control characters; the `<` and `>`
 * replacements stop a value containing `</script>` from closing the tag early.
 */
export function jsString(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003C')
    .replace(/>/g, '\\u003E')
}

/**
 * Render an `[tag, attributes]` pair as HTML.
 *
 * Head tags carry raw values; escaping happens here, so a driver never escapes
 * twice. An `innerHTML` attribute becomes the tag body instead of an attribute,
 * and an empty value renders as a bare attribute (`defer`, `async`).
 */
export function renderHeadTag([tag, attrs]: AnalyticsHeadTag): string {
  if (tag.toLowerCase() === 'script' && typeof attrs.src === 'string' && attrs.src.length > 0)
    validateScriptUrl(attrs.src, 'Script src')

  const body = attrs.innerHTML ?? ''
  const rendered = Object.entries(attrs)
    .filter(([key]) => key !== 'innerHTML')
    .map(([key, value]) => (value === '' ? ` ${key}` : ` ${key}="${escapeAttr(value)}"`))
    .join('')

  return `<${tag}${rendered}>${body}</${tag}>`
}

/**
 * Render a driver's head tags as an HTML block.
 */
export function renderHeadTags(tags: AnalyticsHeadTag[]): string {
  return tags.map(renderHeadTag).join('\n')
}
