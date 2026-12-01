/**
 * Putting the bar on a page.
 *
 * One `<script>` before `</body>`, on full HTML documents only. An stx router
 * navigation answers with a fragment that is swapped into the page already
 * showing the bar, so a fragment gets the record id as a header and nothing
 * in its body.
 */

import { brotliCompressSync, brotliDecompressSync, deflateSync, gunzipSync, gzipSync, inflateSync } from 'node:zlib'

export const DEBUGBAR_ID_HEADER = 'X-Debugbar-Id'
export const DEBUGBAR_ASSET_PATH = '/__debugbar/assets/debugbar.js'

export interface InjectOptions {
  id: string
  /** Proves to `/__debugbar/sign-in-as` that the caller read this page. */
  token: string
  /** Changes when the client bundle does, so a browser never runs a stale one. */
  version: string
  /** CSP nonce to attach to the injected `<script>` tag, when the page enforces a nonce CSP. */
  nonce?: string
  /** Settings the client reads: shortcut, sign-in-as, token storage key. */
  client?: Record<string, unknown>
}

function attribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Extract the CSP script nonce from `Content-Security-Policy` headers, checking
 * `script-src` first and falling back to `default-src`.
 */
export function extractCspScriptNonce(headers: Headers): string | undefined {
  const csp = headers.get('content-security-policy')
  if (!csp)
    return undefined
  const directives = new Map<string, string>()
  for (const raw of csp.split(';')) {
    const trimmed = raw.trim()
    if (!trimmed)
      continue
    const space = trimmed.search(/\s/)
    if (space < 0)
      continue
    const name = trimmed.slice(0, space).toLowerCase()
    const value = trimmed.slice(space + 1).trim()
    if (!directives.has(name))
      directives.set(name, value)
  }
  const source = directives.get('script-src') ?? directives.get('default-src')
  if (!source)
    return undefined
  const match = source.match(/'nonce-([^'\s]+)'/i)
  return match?.[1] || undefined
}

export function debugbarScriptTag(options: InjectOptions): string {
  const nonceAttr = options.nonce ? ` nonce="${attribute(options.nonce)}"` : ''
  return `<script src="${DEBUGBAR_ASSET_PATH}?v=${attribute(options.version)}" defer${nonceAttr} data-stacks-debugbar`
    + ` data-id="${attribute(options.id)}" data-token="${attribute(options.token)}"`
    + ` data-options="${attribute(JSON.stringify(options.client ?? {}))}"></script>`
}

/** A full, uncompressed HTML document: the only response the sync stream rewriter touches. */
export function isInjectableDocument(response: Response): boolean {
  if (!response.body || response.status === 204 || response.status === 304)
    return false
  if (response.headers.has('content-encoding'))
    return false
  if (response.headers.get('x-stx-fragment') === 'true')
    return false
  return response.headers.get('content-type')?.toLowerCase().startsWith('text/html') === true
}

type SupportedEncoding = 'gzip' | 'br' | 'deflate'

function supportedEncoding(response: Response): SupportedEncoding | undefined {
  const raw = response.headers.get('content-encoding')?.trim().toLowerCase()
  if (raw === 'gzip' || raw === 'br' || raw === 'deflate')
    return raw
  return undefined
}

function isCompressedHtmlDocument(response: Response): boolean {
  if (!response.body || response.status === 204 || response.status === 304)
    return false
  if (!supportedEncoding(response))
    return false
  if (response.headers.get('x-stx-fragment') === 'true')
    return false
  return response.headers.get('content-type')?.toLowerCase().startsWith('text/html') === true
}

/**
 * The response with the bar's script appended to its `<body>`, or undefined
 * when it is not a document the script belongs in.
 *
 * Streamed through `HTMLRewriter`, so the page is not buffered, and an HTML
 * response with no `<body>` (a partial some handler returned as `text/html`)
 * passes through untouched.
 */
export function injectDebugbar(response: Response, options: InjectOptions): Response | undefined {
  if (!isInjectableDocument(response))
    return undefined
  const nonce = options.nonce ?? extractCspScriptNonce(response.headers)
  const script = debugbarScriptTag(nonce ? { ...options, nonce } : options)
  let done = false
  const rewritten = new HTMLRewriter().on('body', {
    element(body) {
      if (done)
        return
      done = true
      body.append(script, { html: true })
    },
  }).transform(response)
  rewritten.headers.delete('content-length')
  return rewritten
}

/**
 * Inject the debugbar into either an uncompressed HTML document (synchronously)
 * or a `gzip`/`br`/`deflate`-compressed HTML document (decompressing, injecting,
 * and recompressing with the same `Content-Encoding`).
 */
export function injectDebugbarResponse(response: Response, options: InjectOptions): Response | Promise<Response> | undefined {
  const sync = injectDebugbar(response, options)
  if (sync)
    return sync
  if (!isCompressedHtmlDocument(response))
    return undefined

  const encoding = supportedEncoding(response)!
  const nonce = options.nonce ?? extractCspScriptNonce(response.headers)
  const script = debugbarScriptTag(nonce ? { ...options, nonce } : options)

  return (async () => {
    const rawBytes = new Uint8Array(await response.arrayBuffer())
    let htmlText: string
    try {
      const decoded = encoding === 'gzip'
        ? gunzipSync(rawBytes)
        : encoding === 'br'
          ? brotliDecompressSync(rawBytes)
          : inflateSync(rawBytes)
      htmlText = new TextDecoder().decode(decoded)
    }
    catch {
      // Corrupt or mismatched payload: return original bytes untouched.
      return new Response(rawBytes, {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers),
      })
    }

    const closingBody = /<\/body>/i
    const updatedHtml = closingBody.test(htmlText)
      ? htmlText.replace(closingBody, match => `${script}${match}`)
      : htmlText
    const updatedBytes = new TextEncoder().encode(updatedHtml)
    const recompressed = encoding === 'gzip'
      ? gzipSync(updatedBytes)
      : encoding === 'br'
        ? brotliCompressSync(updatedBytes)
        : deflateSync(updatedBytes)

    const headers = new Headers(response.headers)
    headers.delete('content-length')
    return new Response(recompressed, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  })()
}

/**
 * `response` carrying the record id, as `X-Debugbar-Id` and as a
 * `Server-Timing` entry.
 *
 * The second is for requests a page makes before the bar's script has run:
 * the bar cannot have been watching them, but the browser keeps each
 * response's `Server-Timing` on its resource timing entry, where the bar
 * finds the id afterwards.
 */
export function withRecordId(response: Response, id: string): Response {
  const stamped = withHeader(response, DEBUGBAR_ID_HEADER, id)
  const timing = stamped.headers.get('server-timing')
  const entry = `debugbar;desc="${id}"`
  return withHeader(stamped, 'Server-Timing', timing ? `${timing}, ${entry}` : entry)
}

/** `response` carrying `name: value`, copied when its headers cannot be written. */
export function withHeader(response: Response, name: string, value: string): Response {
  try {
    response.headers.set(name, value)
    return response
  }
  catch {
    const headers = new Headers(response.headers)
    headers.set(name, value)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}
