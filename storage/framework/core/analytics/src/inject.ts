/**
 * Automatic analytics head tag (stacksjs/stacks#3578), opt-in.
 *
 * With `injectHead: true` in `config/analytics.ts`, the stx servers (`buddy
 * dev` and `buddy serve`) put the configured driver's tag before `</head>` on
 * every full HTML page, so configuring a driver is enough. Off by default,
 * and with it off the page is untouched.
 *
 * - The tag is `getAnalyticsHead(config)`, so `enabled` and `environments`
 *   decide whether there is one, exactly as when a layout renders it.
 * - Paths in `injectHeadExcept` (default: the dashboard) get no tag.
 * - Do Not Track / GPC are the driver's own settings (`respectDnt`,
 *   `honorDnt`), which its script applies. The page itself is the same for
 *   every visitor, so a shared cache can still serve it.
 * - A page that already carries the tag (a layout or `config/ui.ts` renders
 *   it) is left alone, with a warning once per path, so there is never a
 *   second tag.
 */

import type { AnalyticsConfig } from '@stacksjs/types'
import type { AnalyticsHeadTag } from './drivers/shared'
import { promisify } from 'node:util'
import { brotliCompress, brotliDecompress, constants as zlibConstants, deflate, gunzip, gzip, inflate } from 'node:zlib'
import { renderHeadTags } from './drivers/shared'
import { getAnalyticsHead } from './registry'

const brotliCompressAsync = promisify(brotliCompress)
const brotliDecompressAsync = promisify(brotliDecompress)
const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)
const deflateAsync = promisify(deflate)
const inflateAsync = promisify(inflate)

const DEFAULT_MAX_INJECT_BYTES = 5 * 1024 * 1024
const DYNAMIC_BROTLI_OPTIONS = {
  params: {
    [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
  },
}
const textDecoder = new TextDecoder()
const textEncoder = new TextEncoder()

/** Paths that get no tag unless `injectHeadExcept` says otherwise. */
export const DEFAULT_INJECT_HEAD_EXCEPT: readonly string[] = ['/dashboard/**']

type GlobToken = { kind: 'lit', ch: string } | { kind: 'seg' } | { kind: 'any' }

function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = []
  let i = 0

  while (i < pattern.length) {
    const ch = pattern[i]!

    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        while (i < pattern.length && pattern[i] === '*')
          i++
        const prev = tokens[tokens.length - 1]
        if (prev?.kind === 'seg')
          tokens[tokens.length - 1] = { kind: 'any' }
        else if (prev?.kind !== 'any')
          tokens.push({ kind: 'any' })
      }
      else {
        i++
        const prev = tokens[tokens.length - 1]
        if (prev?.kind !== 'any' && prev?.kind !== 'seg')
          tokens.push({ kind: 'seg' })
      }
    }
    else {
      tokens.push({ kind: 'lit', ch })
      i++
    }
  }

  return tokens
}

/**
 * Does `pathname` match `pattern`? `*` matches within one segment (`[^/]*`),
 * `**` across segments (`.*`), and a trailing `/**` also matches the path
 * itself (`/dashboard/**` matches `/dashboard`).
 *
 * Implemented with bounded-time DP instead of regex generation so adversarial
 * patterns with repeated wildcards can never trigger catastrophic backtracking.
 */
export function matchesPathPattern(pattern: string, pathname: string): boolean {
  if (pattern.endsWith('/**') && pathname === pattern.slice(0, -3))
    return true

  const tokens = tokenizeGlob(pattern)
  const tokenCount = tokens.length
  let dp = new Uint8Array(tokenCount + 1)
  dp[0] = 1

  for (let j = 1; j <= tokenCount; j++) {
    const tok = tokens[j - 1]!
    if (dp[j - 1] && (tok.kind === 'any' || tok.kind === 'seg'))
      dp[j] = 1
  }

  for (let i = 0; i < pathname.length; i++) {
    const ch = pathname[i]!
    const next = new Uint8Array(tokenCount + 1)

    for (let j = 1; j <= tokenCount; j++) {
      const tok = tokens[j - 1]!

      if (tok.kind === 'lit') {
        if (dp[j - 1] && tok.ch === ch)
          next[j] = 1
      }
      else if (tok.kind === 'seg') {
        if (next[j - 1] || (ch !== '/' && dp[j]))
          next[j] = 1
      }
      else {
        if (next[j - 1] || dp[j])
          next[j] = 1
      }
    }

    dp = next
  }

  return dp[tokenCount] === 1
}

/** Is automatic injection on, and does it apply to this path? */
export function injectsAnalyticsHead(config: AnalyticsConfig | undefined, pathname: string): boolean {
  if (config?.injectHead !== true)
    return false

  const except = config.injectHeadExcept ?? DEFAULT_INJECT_HEAD_EXCEPT
  return !except.some(pattern => matchesPathPattern(pattern, pathname))
}

export type AnalyticsHeadOutcome = 'injected' | 'duplicate' | 'no-head' | 'no-tags'

export type AnalyticsHeadInsertion =
  | { outcome: 'injected', html: string }
  | { outcome: Exclude<AnalyticsHeadOutcome, 'injected'>, html: string }

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Whether the page already loads one of the tags' scripts (external or inline). */
function alreadyCarries(html: string, tags: readonly AnalyticsHeadTag[]): boolean {
  return tags.some((tag) => {
    const [, attributes, content] = tag as unknown as [string, Record<string, string>, string | undefined]
    const src = attributes.src
    if (src)
      return html.includes(src) || html.includes(escapeAttribute(src))

    const marker = attributes['data-stacks-analytics']

    if (marker) {
      const escaped = escapeAttribute(marker)

      if (
        html.includes(`data-stacks-analytics="${marker}"`)
        || html.includes(`data-stacks-analytics="${escaped}"`)
        || html.includes(`data-stacks-analytics='${marker}'`)
        || html.includes(`data-stacks-analytics='${escaped}'`)
      ) {
        return true
      }
    }

    const inlineBody = typeof attributes.innerHTML === 'string' && attributes.innerHTML.trim().length > 0
      ? attributes.innerHTML.trim()
      : typeof content === 'string' && content.trim().length > 0
        ? content.trim()
        : ''

    if (inlineBody.length > 0)
      return html.includes(inlineBody)

    return false
  })
}

const RAW_TEXT_TAGS = new Set(['script', 'style', 'title', 'textarea'])

function skipTagAttributes(html: string, start: number): number {
  let i = start
  const len = html.length

  while (i < len) {
    const ch = html[i]!

    if (ch === '"' || ch === '\'') {
      const quote = ch
      i++
      while (i < len && html[i] !== quote)
        i++
      if (i < len)
        i++
      continue
    }

    if (ch === '>')
      return i + 1

    i++
  }

  return len
}

/**
 * Locate the document's real `</head>` closing tag while ignoring `</head>`
 * substrings inside HTML comments (`<!-- ... -->`), `<script>`, `<style>`,
 * `<title>`, `<textarea>`, or quoted HTML attributes.
 */
function findHeadCloseIndex(html: string): number {
  const len = html.length
  let i = 0

  while (i < len) {
    const lt = html.indexOf('<', i)
    if (lt === -1)
      return -1

    // HTML comment <!-- ... -->
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4)
      if (endComment === -1)
        return -1

      i = endComment + 3
      continue
    }

    // Closing tag </...>
    if (html[lt + 1] === '/') {
      const closeMatch = /^<\/([a-z][a-z0-9-]*)\s*>/i.exec(html.slice(lt, lt + 32))

      if (closeMatch) {
        if (closeMatch[1]!.toLowerCase() === 'head')
          return lt

        i = lt + closeMatch[0].length
        continue
      }

      i = lt + 2
      continue
    }

    // Opening tag <name ...>
    const openMatch = /^<([a-z][a-z0-9-]*)(?=[\s/>]|$)/i.exec(html.slice(lt, lt + 32))

    if (openMatch) {
      const tagName = openMatch[1]!.toLowerCase()
      const afterOpen = skipTagAttributes(html, lt + openMatch[0].length)

      if (RAW_TEXT_TAGS.has(tagName)) {
        // Advance past matching </tagName> so literal `</head>` inside scripts/styles is ignored
        const endRe = new RegExp(`</${tagName}\\s*>`, 'gi')
        endRe.lastIndex = afterOpen
        const endMatch = endRe.exec(html)
        if (!endMatch)
          return -1

        i = endMatch.index + endMatch[0].length
        continue
      }

      i = afterOpen
      continue
    }

    i = lt + 1
  }

  return -1
}

/**
 * Put the tags before the document's `</head>`. Leaves the page as it is when
 * there are no tags, no `</head>`, or the page already loads the script.
 */
export function insertAnalyticsHead(html: string, tags: readonly AnalyticsHeadTag[]): AnalyticsHeadInsertion {
  if (tags.length === 0)
    return { outcome: 'no-tags', html }
  if (alreadyCarries(html, tags))
    return { outcome: 'duplicate', html }

  const close = findHeadCloseIndex(html)
  if (close < 0)
    return { outcome: 'no-head', html }

  return { outcome: 'injected', html: `${html.slice(0, close)}${renderHeadTags([...tags])}\n${html.slice(close)}` }
}

type Encoding = 'gzip' | 'br' | 'deflate'

function encodingOf(response: Response): Encoding | null | undefined {
  const raw = response.headers.get('content-encoding')?.trim().toLowerCase()
  if (!raw || raw === 'identity')
    return null

  return raw === 'gzip' || raw === 'br' || raw === 'deflate' ? raw : undefined
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > maxBytes)
    return null

  const clone = response.clone()

  if (!clone.body || typeof clone.body.getReader !== 'function') {
    const buf = new Uint8Array(await clone.arrayBuffer())
    return buf.byteLength > maxBytes ? null : buf
  }

  const reader = clone.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value || value.byteLength === 0)
        continue

      total += value.byteLength

      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }

      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  if (chunks.length === 1)
    return chunks[0]!

  const merged = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  return merged
}

async function decode(bytes: Uint8Array, encoding: Encoding | null, maxBytes: number): Promise<string> {
  let raw: Uint8Array
  if (encoding === 'gzip')
    raw = new Uint8Array(await gunzipAsync(bytes, { maxOutputLength: maxBytes }))
  else if (encoding === 'br')
    raw = new Uint8Array(await brotliDecompressAsync(bytes, { maxOutputLength: maxBytes }))
  else if (encoding === 'deflate')
    raw = new Uint8Array(await inflateAsync(bytes, { maxOutputLength: maxBytes }))
  else
    raw = bytes
  return textDecoder.decode(raw)
}

async function encode(html: string, encoding: Encoding | null): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = textEncoder.encode(html)
  if (encoding === null)
    return bytes

  const compressed = encoding === 'gzip'
    ? await gzipAsync(bytes)
    : encoding === 'br'
      ? await brotliCompressAsync(bytes, DYNAMIC_BROTLI_OPTIONS)
      : await deflateAsync(bytes)
  return new Uint8Array(compressed)
}

export interface InjectAnalyticsHeadOptions {
  /** Told about a page that already carries the tag, and a driver that could not build one. */
  onWarning?: (message: string) => void
  /** Maximum HTML response size (compressed or decompressed) to buffer for head injection. Default 5 MiB. */
  maxBodyBytes?: number
}

const MAX_WARNED_KEYS = 500
const warned = new Set<string>()

function warnOnce(key: string, message: string, onWarning: (message: string) => void): void {
  if (warned.has(key))
    return

  if (warned.size >= MAX_WARNED_KEYS) {
    const oldest = warned.values().next().value
    if (oldest !== undefined)
      warned.delete(oldest)
  }

  warned.add(key)
  onWarning(message)
}

function isFullDocument(request: Request, response: Response): boolean {
  const method = request.method.toUpperCase()
  return (method === 'GET' || method === 'HEAD')
    && response.status === 200
    && Boolean(response.body)
    && response.headers.get('x-stx-fragment') !== 'true'
    && response.headers.get('content-type')?.toLowerCase().startsWith('text/html') === true
}

/**
 * The page with the analytics tag in its head, or undefined when it is left
 * as it was: injection off, an excluded path, not a full HTML page, no tag for
 * this environment, or a page that already carries it.
 */
export async function injectAnalyticsHead(
  request: Request,
  response: Response,
  config: AnalyticsConfig | undefined,
  options: InjectAnalyticsHeadOptions = {},
): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname
  if (!injectsAnalyticsHead(config, pathname) || !isFullDocument(request, response))
    return undefined

  const encoding = encodingOf(response)
  if (encoding === undefined)
    return undefined

  const onWarning = options.onWarning ?? (message => console.warn(message))

  let tags: AnalyticsHeadTag[]

  try {
    tags = getAnalyticsHead(config!)
  }
  catch (error) {
    // A misconfigured driver is reported, not a failed page.
    warnOnce(`config:${(error as Error).message}`, `[analytics] No tag injected: ${(error as Error).message}`, onWarning)
    return undefined
  }

  if (tags.length === 0)
    return undefined

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_INJECT_BYTES
  const rawMaxBytes = Number.isFinite(maxBodyBytes) && maxBodyBytes > 0 ? Math.floor(maxBodyBytes) : DEFAULT_MAX_INJECT_BYTES

  let html: string

  try {
    const rawBytes = await readBoundedBytes(response, rawMaxBytes)
    if (!rawBytes)
      return undefined

    html = await decode(rawBytes, encoding, rawMaxBytes)
  }
  catch {
    return undefined
  }

  const inserted = insertAnalyticsHead(html, tags)

  if (inserted.outcome === 'duplicate') {
    warnOnce(`duplicate:${pathname}`, `[analytics] ${pathname} already loads the analytics script (from a layout or config/ui.ts), so injectHead added none. Remove one of the two.`, onWarning)
    return undefined
  }

  if (inserted.outcome !== 'injected')
    return undefined

  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('etag')
  return new Response(await encode(inserted.html, encoding), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/** Forget which warnings were given. For tests. */
export function resetAnalyticsHeadWarnings(): void {
  warned.clear()
}
