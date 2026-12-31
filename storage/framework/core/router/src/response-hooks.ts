/**
 * Post-response middleware hooks for `cache.headers:...` and `idempotent`.
 *
 * Extracted from `stacks-router.ts` and loaded lazily on first use so servers
 * that do not mount these middleware never parse or retain their code at boot.
 */

import type { EnhancedRequest } from '@stacksjs/bun-router/runtime'
import type { IdempotencyClaim, IdempotencyEntry, IdempotencyEntryStore } from './idempotency-claim'
import { Buffer } from 'node:buffer'
import { claimIdempotencyKey } from './idempotency-claim'
import './request-augmentation'

function formatCacheHeadersDirective(options: NonNullable<EnhancedRequest['_cacheHeadersOptions']>): string | null {
  const parts: string[] = []

  if (options.noStore) {
    parts.push('no-store')
  }
  else {
    if (options.public)
      parts.push('public')
    else if (options.private)
      parts.push('private')
    if (options.noCache)
      parts.push('no-cache')
    if (options.maxAge !== undefined)
      parts.push(`max-age=${options.maxAge}`)
    if (options.sMaxAge !== undefined)
      parts.push(`s-maxage=${options.sMaxAge}`)
    if (options.staleWhileRevalidate !== undefined)
      parts.push(`stale-while-revalidate=${options.staleWhileRevalidate}`)
    if (options.staleIfError !== undefined)
      parts.push(`stale-if-error=${options.staleIfError}`)
    if (options.mustRevalidate)
      parts.push('must-revalidate')
    if (options.immutable)
      parts.push('immutable')
  }

  return parts.length > 0 ? parts.join(', ') : null
}

function stripWeakTag(tag: string): string {
  const trimmed = tag.trim()
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2) : trimmed
}

function matchesEntityTagList(headerValue: string | null, currentEtag: string, weak: boolean): boolean {
  if (!headerValue)
    return false

  const trimmed = headerValue.trim()
  if (!trimmed)
    return false
  if (trimmed === '*')
    return true

  // Commas are legal within quoted opaque tags. A wildcard must stand alone.
  const candidates = trimmed.matchAll(/(?:^|,)\s*((?:W\/)?"[^"]*")\s*(?=,|$)/gi)
  const currentIsWeak = currentEtag.startsWith('W/') || currentEtag.startsWith('w/')
  const currentOpaque = stripWeakTag(currentEtag)

  for (const match of candidates) {
    const candidate = match[1]!

    if (weak) {
      if (stripWeakTag(candidate) === currentOpaque)
        return true
    }
    else {
      const candidateIsWeak = candidate.startsWith('W/') || candidate.startsWith('w/')
      if (!candidateIsWeak && !currentIsWeak && candidate === currentEtag)
        return true
    }
  }

  return false
}

const MAX_AUTO_CACHE_ETAG_BYTES = 2 * 1024 * 1024

async function readStreamBounded(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ exceeded: false, bytes: Uint8Array } | { exceeded: true, stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()

      if (done) {
        reader.releaseLock()
        const out = new Uint8Array(total)
        let offset = 0

        for (const chunk of chunks) {
          out.set(chunk, offset)
          offset += chunk.byteLength
        }

        return { exceeded: false, bytes: out }
      }

      if (!value || value.byteLength === 0)
        continue

      chunks.push(value)
      total += value.byteLength

      if (total > maxBytes) {
        let chunkIdx = 0
        const passthrough = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (chunkIdx < chunks.length) {
              controller.enqueue(chunks[chunkIdx++]!)
              return
            }

            const next = await reader.read()

            if (next.done) {
              reader.releaseLock()
              controller.close()
            }
            else if (next.value) {
              controller.enqueue(next.value)
            }
          },
          cancel(reason) {
            return reader.cancel(reason).finally(() => {
              try { reader.releaseLock() }
              catch {}
            })
          },
        })
        return { exceeded: true, stream: passthrough }
      }
    }
  }
  catch (err) {
    try { reader.releaseLock() }
    catch {}
    throw err
  }
}

/**
 * Consume `request._cacheHeadersOptions` (stamped by `cache.headers:...`
 * middleware) and apply `Cache-Control`, `ETag`, `Last-Modified`, and
 * conditional `304 Not Modified` / `412 Precondition Failed` handling.
 */
export async function applySetCacheHeadersIfConfigured(req: EnhancedRequest, response: Response): Promise<Response> {
  const options = req._cacheHeadersOptions
  if (!options)
    return response

  const method = req.method.toUpperCase()
  const headers = new Headers(response.headers)

  const cacheControl = formatCacheHeadersDirective(options)
  if (cacheControl && (response.status < 400 || options.noStore || options.private))
    headers.set('Cache-Control', cacheControl)

  // Preconditions must not replace an error or redirect with 304/412.
  if (!response.ok)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })

  if (options.lastModified !== undefined && !headers.has('last-modified')) {
    const lm = options.lastModified instanceof Date
      ? options.lastModified.toUTCString()
      : String(options.lastModified)
    if (lm)
      headers.set('Last-Modified', lm)
  }

  let bodyBytes: Uint8Array | null = null
  let passthroughBody: ReadableStream<Uint8Array> | null = response.body
  let etag = headers.get('etag')
  const contentType = (headers.get('content-type') ?? '').toLowerCase()
  const isStreamOrBinary = contentType.includes('text/event-stream')
    || contentType.startsWith('application/octet-stream')
    || contentType.startsWith('video/')
    || contentType.startsWith('audio/')
  const declaredLen = Number(headers.get('content-length') ?? Number.NaN)
  const tooLargeForEtag = Number.isFinite(declaredLen) && declaredLen > MAX_AUTO_CACHE_ETAG_BYTES

  const partial = response.status === 206 || headers.has('content-range')

  if (options.etag && !etag && !partial && passthroughBody && !isStreamOrBinary && !tooLargeForEtag) {
    const bounded = await readStreamBounded(passthroughBody, MAX_AUTO_CACHE_ETAG_BYTES)

    if (!bounded.exceeded) {
      bodyBytes = bounded.bytes
      passthroughBody = null
      const digest = new Bun.CryptoHasher('sha256').update(bodyBytes).digest('base64url').slice(0, 27)
      etag = options.strongEtag ? `"${digest}"` : `W/"${digest}"`
      headers.set('ETag', etag)
    }
    else {
      passthroughBody = bounded.stream
    }
  }

  const conditionalResponse = (status: 304 | 412) => {
    if (passthroughBody)
      passthroughBody.cancel().catch(() => {})
    headers.delete('content-length')
    headers.delete('content-type')
    headers.delete('content-encoding')
    headers.delete('content-range')
    if (status === 304)
      headers.delete('set-cookie')
    return new Response(null, { status, statusText: status === 304 ? 'Not Modified' : 'Precondition Failed', headers })
  }

  const ifMatch = req.headers.get('if-match')
  if (ifMatch !== null && etag && !matchesEntityTagList(ifMatch, etag, false))
    return conditionalResponse(412)

  const ifNoneMatch = req.headers.get('if-none-match')
  if (ifNoneMatch !== null && etag && matchesEntityTagList(ifNoneMatch, etag, true))
    return conditionalResponse(method === 'GET' || method === 'HEAD' ? 304 : 412)

  const lastModified = headers.get('last-modified')

  if (
    response.status === 200
    && (method === 'GET' || method === 'HEAD')
    && ifNoneMatch === null
    && lastModified
  ) {
    const ims = req.headers.get('if-modified-since')

    if (ims) {
      const imsMs = Date.parse(ims)
      const lmMs = Date.parse(lastModified)
      if (Number.isFinite(imsMs) && Number.isFinite(lmMs) && lmMs <= imsMs)
        return conditionalResponse(304)
    }
  }

  if (bodyBytes !== null) {
    return new Response(bodyBytes as BodyInit, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }

  return new Response(passthroughBody, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

interface RouterStoredIdempotentResponse {
  status: number
  statusText: string
  headers: Array<[string, string]>
  body?: string
  bodyBase64?: string
  fingerprint: string
  createdAt: number
}

type RouterIdempotencyEntry = IdempotencyEntry<RouterStoredIdempotentResponse>

const MAX_ROUTER_IDEMPOTENCY_ENTRIES = 10_000
const MAX_ROUTER_IDEMPOTENCY_BODY_BYTES = 1024 * 1024 // 1 MiB
const routerIdempotencyEntries = new Map<string, RouterIdempotencyEntry>()

function pruneRouterIdempotencyEntries(now: number): void {
  for (const [k, rec] of routerIdempotencyEntries) {
    if (rec.expiresAt <= now)
      routerIdempotencyEntries.delete(k)
  }

  while (routerIdempotencyEntries.size >= MAX_ROUTER_IDEMPOTENCY_ENTRIES) {
    const oldest = routerIdempotencyEntries.keys().next().value
    if (oldest === undefined)
      break

    routerIdempotencyEntries.delete(oldest)
  }
}

const defaultRouterIdempotencyStore = {
  get(key: string): RouterIdempotencyEntry | null {
    const rec = routerIdempotencyEntries.get(key)
    if (!rec)
      return null

    if (rec.expiresAt <= Date.now()) {
      routerIdempotencyEntries.delete(key)
      return null
    }

    return rec
  },
  set(key: string, record: RouterIdempotencyEntry): void {
    const now = Date.now()
    if (!routerIdempotencyEntries.has(key) && routerIdempotencyEntries.size >= MAX_ROUTER_IDEMPOTENCY_ENTRIES)
      pruneRouterIdempotencyEntries(now)
    routerIdempotencyEntries.set(key, record)
  },
  setIfAbsent(key: string, record: RouterIdempotencyEntry): boolean {
    const now = Date.now()
    const existing = routerIdempotencyEntries.get(key)
    if (existing && existing.expiresAt > now)
      return false

    if (!existing && routerIdempotencyEntries.size >= MAX_ROUTER_IDEMPOTENCY_ENTRIES)
      pruneRouterIdempotencyEntries(now)
    routerIdempotencyEntries.set(key, record)
    return true
  },
  delete(key: string): void {
    routerIdempotencyEntries.delete(key)
  },
}

/** Clear the router's built-in post-response idempotency store (for tests). */
export function resetRouterIdempotencyStore(): void {
  routerIdempotencyEntries.clear()
}

function replayRouterIdempotencyEntry(existing: RouterIdempotencyEntry, ctx: NonNullable<EnhancedRequest['_idempotencyContext']>): Response | null {
  if (existing.fingerprint !== ctx.fingerprint) {
    return Response.json(
      { error: 'Idempotency-Key was already used with a different request payload.' },
      { status: 422, headers: { 'Cache-Control': 'no-store' } },
    )
  }

  if (existing.state === 'pending') {
    return Response.json(
      { error: 'A request with this Idempotency-Key is currently in progress.' },
      { status: 409, headers: { 'Cache-Control': 'no-store' } },
    )
  }

  if (existing.response) {
    const headers = new Headers()

    for (const [k, v] of existing.response.headers) {
      if (k.toLowerCase() !== 'set-cookie')
        headers.append(k, v)
    }

    headers.set('Idempotency-Key', ctx.key)
    headers.set('Idempotency-Replayed', 'true')
    const status = existing.response.status
    if (status === 204 || status === 205 || status === 304)
      return new Response(null, { status, statusText: existing.response.statusText, headers })

    const payload = existing.response.bodyBase64 !== undefined
      ? Buffer.from(existing.response.bodyBase64, 'base64')
      : (existing.response.body ?? '')
    return new Response(payload, {
      status,
      statusText: existing.response.statusText,
      headers,
    })
  }

  return null
}

export async function checkRouterIdempotencyBeforeHandler(req: EnhancedRequest): Promise<Response | null> {
  const ctx = req._idempotencyContext
  if (!ctx)
    return null

  const store = (ctx.store ?? defaultRouterIdempotencyStore) as IdempotencyEntryStore<RouterStoredIdempotentResponse>
  const result = await claimIdempotencyKey(store, ctx.storageKey, ctx.fingerprint, { ttlSeconds: ctx.ttlSeconds })

  if ('claim' in result) {
    ctx.claim = result.claim as IdempotencyClaim
    return null
  }

  const replayed = result.entry ? replayRouterIdempotencyEntry(result.entry, ctx) : null
  return replayed ?? Response.json(
    { error: 'A request with this Idempotency-Key is currently in progress.' },
    { status: 409, headers: { 'Cache-Control': 'no-store' } },
  )
}

export async function releaseRouterIdempotencyOnError(req: EnhancedRequest): Promise<void> {
  const claim = req._idempotencyContext?.claim
  if (!claim)
    return

  try {
    await claim.release()
  }
  catch { /* the lease runs out by itself */ }
}

/**
 * A route timeout answers the client, but nothing stops the handler. Keep the
 * key until the work really ends, then store its response: a retry gets 409
 * meanwhile and the real result afterwards, instead of a second run beside the
 * first.
 */
export function holdRouterIdempotencyUntilSettled(req: EnhancedRequest, work: Promise<Response>): void {
  const ctx = req._idempotencyContext
  if (!ctx?.claim)
    return

  const claim = ctx.claim
  // What follows for this request handles the 504, which is not the result.
  req._idempotencyContext = undefined
  const detached = { _idempotencyContext: { ...ctx, claim } } as EnhancedRequest
  void work
    .then(response => storeRouterIdempotencyResponse(detached, response))
    .catch(() => releaseRouterIdempotencyOnError(detached))
}

export async function storeRouterIdempotencyResponse(req: EnhancedRequest, response: Response): Promise<Response> {
  const ctx = req._idempotencyContext
  const claim = ctx?.claim
  if (!ctx || !claim)
    return response

  try {
    if ((!ctx.cacheServerErrors && response.status >= 500) || response.status === 429) {
      await claim.release()
      return response
    }

    const isBodyless = response.status === 204 || response.status === 205 || response.status === 304
    const maxBodyBytes = MAX_ROUTER_IDEMPOTENCY_BODY_BYTES
    const declaredLen = Number(response.headers.get('content-length') ?? Number.NaN)

    if (!isBodyless && Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
      await claim.release()
      return response
    }

    let rawBytes: Uint8Array = new Uint8Array(0)

    if (!isBodyless && response.body) {
      const bounded = await readStreamBounded(response.body, maxBodyBytes)

      if (bounded.exceeded) {
        await claim.release()
        const outHeaders = new Headers(response.headers)
        outHeaders.set('Idempotency-Key', ctx.key)
        return new Response(bounded.stream, {
          status: response.status,
          statusText: response.statusText,
          headers: outHeaders,
        })
      }

      rawBytes = bounded.bytes
    }

    const storedHeaders: Array<[string, string]> = []
    response.headers.forEach((value, key) => {
      // Never persist Set-Cookie into shared/replayed idempotency entries.
      if (key.toLowerCase() !== 'set-cookie')
        storedHeaders.push([key, value])
    })

    await claim.complete({
      status: response.status,
      statusText: response.statusText,
      headers: storedHeaders,
      bodyBase64: rawBytes.byteLength > 0 ? Buffer.from(rawBytes).toString('base64') : '',
      fingerprint: ctx.fingerprint,
      createdAt: Date.now(),
    })

    const outHeaders = new Headers(response.headers)
    outHeaders.set('Idempotency-Key', ctx.key)
    return new Response(isBodyless ? null : (rawBytes as BodyInit), {
      status: response.status,
      statusText: response.statusText,
      headers: outHeaders,
    })
  }
  catch (err) {
    await releaseRouterIdempotencyOnError(req)
    throw err
  }
}
