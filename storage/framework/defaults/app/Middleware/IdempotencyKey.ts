import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

export interface StoredIdempotentResponse {
  status: number
  statusText: string
  headers: Array<[string, string]>
  body?: string
  /** The router stores the bytes it sent, which need not be text. */
  bodyBase64?: string
  fingerprint: string
  createdAt: number
}

export interface IdempotencyRecord {
  state: 'pending' | 'completed'
  fingerprint: string
  expiresAt: number
  response?: StoredIdempotentResponse
}

export interface IdempotencyStore {
  get: (key: string) => Promise<IdempotencyRecord | null> | IdempotencyRecord | null
  set: (key: string, record: IdempotencyRecord, ttlSeconds: number) => Promise<void> | void
  /**
   * Store the record only when the key has none, and say whether it did. In a
   * store that several server processes share this has to be atomic: it is what
   * keeps two of them from running the same request at once.
   */
  setIfAbsent?: (key: string, record: IdempotencyRecord, ttlSeconds: number) => Promise<boolean> | boolean
  delete: (key: string) => Promise<void> | void
  clear?: () => Promise<void> | void
}

export interface IdempotencyMiddlewareOptions {
  /** Header carrying the idempotency key. Default: `'Idempotency-Key'`. */
  header?: string
  /** TTL in seconds for stored responses. Default: 86400 (24 hours). */
  ttlSeconds?: number
  /** HTTP methods enforced. Default: `['POST', 'PUT', 'PATCH', 'DELETE']`. */
  methods?: readonly string[]
  /** If true, reject requests without an Idempotency-Key header with `400`. Default: `false`. */
  required?: boolean
  /** Pluggable persistence store (defaults to bounded in-memory store). */
  store?: IdempotencyStore
  /** Optional clock override (ms) for deterministic testing. */
  now?: () => number
}

const DEFAULT_TTL_SECONDS = 86_400
const DEFAULT_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE']
const MAX_KEY_LENGTH = 255
const MAX_MEMORY_ENTRIES = 10_000

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, IdempotencyRecord>()
  private readonly clock: () => number

  constructor(options: { now?: () => number } = {}) {
    this.clock = options.now ?? (() => Date.now())
  }

  private prune(now: number): void {
    for (const [key, record] of this.entries) {
      if (record.expiresAt <= now)
        this.entries.delete(key)
    }
    while (this.entries.size >= MAX_MEMORY_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined)
        break
      this.entries.delete(oldest)
    }
  }

  get(key: string): IdempotencyRecord | null {
    const record = this.entries.get(key)
    if (!record)
      return null
    if (record.expiresAt <= this.clock()) {
      this.entries.delete(key)
      return null
    }
    return record
  }

  set(key: string, record: IdempotencyRecord): void {
    const now = this.clock()
    if (!this.entries.has(key) && this.entries.size >= MAX_MEMORY_ENTRIES)
      this.prune(now)
    this.entries.set(key, record)
  }

  setIfAbsent(key: string, record: IdempotencyRecord): boolean {
    if (this.get(key))
      return false
    this.set(key, record)
    return true
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }
}

let defaultStore: IdempotencyStore = new MemoryIdempotencyStore()
let applicationStore: IdempotencyStore | undefined

/**
 * Keep idempotent responses in a store of your own, such as a cache shared by
 * every server process. Used by the `idempotent` route middleware, the router
 * that saves its responses, and `createIdempotencyMiddleware()`.
 */
export function setIdempotencyStore(store: IdempotencyStore): void {
  applicationStore = store
}

export function resetIdempotencyStore(): void {
  applicationStore = undefined
  defaultStore = new MemoryIdempotencyStore()
}

/** Name, type, size and content of each uploaded file, in a stable order. */
async function describeFiles(files: Record<string, unknown> | undefined): Promise<string> {
  const described: unknown[] = []
  for (const field of Object.keys(files ?? {}).sort()) {
    for (const file of [files![field]].flat()) {
      const digest = typeof (file as Blob | null)?.arrayBuffer === 'function'
        ? createHash('sha256').update(new Uint8Array(await (file as Blob).arrayBuffer())).digest('hex')
        : null
      const { name, type, size } = (file ?? {}) as Partial<File>
      described.push([field, name, type, size, digest])
    }
  }
  return described.length > 0 ? JSON.stringify(described) : ''
}

async function resolvePrincipalScope(request: Request): Promise<string> {
  const req = request as unknown as {
    _user?: { id?: string | number } | null
    user?: { id?: string | number } | (() => Promise<{ id?: string | number } | null | undefined> | { id?: string | number } | null | undefined)
  }

  let userId = req._user?.id
  if (userId === undefined && req.user) {
    if (typeof req.user === 'function') {
      try {
        const resolved = await req.user()
        userId = resolved?.id
      }
      catch {
        userId = undefined
      }
    }
    else if (typeof req.user === 'object') {
      userId = req.user.id
    }
  }

  if (userId !== undefined && userId !== null && String(userId).length > 0)
    return `user:${String(userId)}`

  const authHeader = request.headers.get('authorization')
  if (authHeader) {
    const digest = createHash('sha256').update(authHeader).digest('hex').slice(0, 32)
    return `auth:${digest}`
  }

  const cookieHeader = request.headers.get('cookie')
  if (cookieHeader) {
    const digest = createHash('sha256').update(cookieHeader).digest('hex').slice(0, 32)
    return `cookie:${digest}`
  }

  return 'anon'
}

async function computeRequestFingerprint(request: Request, principalScope: string): Promise<string> {
  const url = new URL(request.url)
  const reqAny = request as unknown as {
    _rawBody?: string | Uint8Array
    jsonBody?: unknown
    formBody?: unknown
    files?: Record<string, unknown>
  }
  let bodyText = ''
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    if (typeof reqAny._rawBody === 'string') {
      bodyText = reqAny._rawBody
    }
    else if (reqAny._rawBody instanceof Uint8Array) {
      bodyText = new TextDecoder().decode(reqAny._rawBody)
    }
    else if (reqAny.jsonBody !== undefined) {
      bodyText = JSON.stringify(reqAny.jsonBody)
    }
    else if (reqAny.formBody !== undefined) {
      bodyText = JSON.stringify(reqAny.formBody) + await describeFiles(reqAny.files)
    }
    else if (request.body !== null) {
      try {
        bodyText = await request.clone().text()
      }
      catch {
        throw new HttpError(400, 'Unable to read request body for Idempotency-Key verification.')
      }
    }
  }
  return createHash('sha256')
    .update(`${principalScope}:${request.method.toUpperCase()}:${url.pathname}${url.search}:${bodyText}`)
    .digest('hex')
}

function replayStoredResponse(stored: StoredIdempotentResponse, idempotencyKey: string): Response {
  const headers = new Headers()
  for (const [name, value] of stored.headers) {
    if (name.toLowerCase() === 'set-cookie')
      continue
    headers.append(name, value)
  }
  headers.set('Idempotency-Key', idempotencyKey)
  headers.set('Idempotency-Replayed', 'true')
  const bodyless = stored.status === 204 || stored.status === 205 || stored.status === 304
  const body = stored.bodyBase64 !== undefined ? Buffer.from(stored.bodyBase64, 'base64') : (stored.body ?? '')
  return new Response(bodyless ? null : body, {
    status: stored.status,
    statusText: stored.statusText,
    headers,
  })
}

/**
 * RFC draft `Idempotency-Key` middleware (`draft-ietf-httpapi-idempotency-key-header`).
 *
 * - Replays stored responses for identical key + request fingerprint (`Idempotency-Replayed: true`).
 * - Returns `422 Unprocessable Entity` if the same key is reused with a different payload.
 * - Returns `409 Conflict` if an identical key is currently being processed.
 * - Releases the lock if the downstream handler throws so the client can safely retry.
 */
export function createIdempotencyMiddleware(options: IdempotencyMiddlewareOptions = {}) {
  const headerName = options.header ?? 'Idempotency-Key'
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS
  const methods = new Set((options.methods ?? DEFAULT_METHODS).map(m => m.toUpperCase()))
  const required = options.required ?? false
  const clock = options.now ?? (() => Date.now())

  return async <TRequest extends Request>(
    request: TRequest,
    next: (req: TRequest) => Promise<Response> | Response,
  ): Promise<Response> => {
    const method = request.method.toUpperCase()
    if (!methods.has(method))
      return await next(request)

    const rawKey = request.headers.get(headerName)
    if (rawKey === null) {
      if (required) {
        return Response.json(
          { error: `Missing required ${headerName} header.` },
          { status: 400, headers: { 'Cache-Control': 'no-store' } },
        )
      }
      return await next(request)
    }

    const key = rawKey.trim()
    if (!key || key.length > MAX_KEY_LENGTH) {
      return Response.json(
        { error: `Invalid ${headerName} header: must be 1-${MAX_KEY_LENGTH} non-empty characters.` },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      )
    }

    const store = options.store ?? applicationStore ?? defaultStore
    const principalScope = await resolvePrincipalScope(request)
    const fingerprint = await computeRequestFingerprint(request, principalScope)
    const storageKey = `${principalScope}:${method}:${new URL(request.url).pathname}:${key}`
    const existing = await store.get(storageKey)

    if (existing) {
      if (existing.fingerprint !== fingerprint) {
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
      if (existing.response)
        return replayStoredResponse(existing.response, key)
    }

    const now = clock()
    await store.set(
      storageKey,
      {
        state: 'pending',
        fingerprint,
        expiresAt: now + ttlSeconds * 1000,
      },
      ttlSeconds,
    )

    try {
      const response = await next(request)
      // Do not cache transient server failures (5xx) or rate-limit responses (429)
      // for 24h; release the pending lock so the client can safely retry.
      if (response.status >= 500 || response.status === 429) {
        await store.delete(storageKey)
        const outHeaders = new Headers(response.headers)
        outHeaders.set('Idempotency-Key', key)
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: outHeaders,
        })
      }

      const cloned = response.clone()
      const bodyText = await cloned.text()
      const headersArray: Array<[string, string]> = []
      response.headers.forEach((value, name) => {
        if (name.toLowerCase() === 'set-cookie')
          return
        headersArray.push([name, value])
      })

      await store.set(
        storageKey,
        {
          state: 'completed',
          fingerprint,
          expiresAt: clock() + ttlSeconds * 1000,
          response: {
            status: response.status,
            statusText: response.statusText,
            headers: headersArray,
            body: bodyText,
            fingerprint,
            createdAt: clock(),
          },
        },
        ttlSeconds,
      )

      const outHeaders = new Headers(response.headers)
      outHeaders.set('Idempotency-Key', key)
      return new Response(bodyText, {
        status: response.status,
        statusText: response.statusText,
        headers: outHeaders,
      })
    }
    catch (error) {
      await store.delete(storageKey)
      throw error
    }
  }
}

function parseIdempotencyParam(param?: string): IdempotencyMiddlewareOptions {
  if (!param)
    return {}
  const opts: IdempotencyMiddlewareOptions = {}
  for (const part of param.split(',').map(s => s.trim()).filter(Boolean)) {
    if (part === 'required') {
      opts.required = true
    }
    else {
      const ttl = Number(part)
      if (Number.isFinite(ttl) && ttl > 0)
        opts.ttlSeconds = Math.floor(ttl)
    }
  }
  return opts
}

/**
 * Idempotency Key Middleware (`idempotent`)
 *
 * Enforces RFC draft `Idempotency-Key` semantics on mutating requests.
 */
export default new Middleware({
  name: 'idempotent',
  priority: 5,

  async handle(request) {
    const method = request.method.toUpperCase()
    if (!DEFAULT_METHODS.includes(method))
      return

    const opts = parseIdempotencyParam(request._middlewareParams?.idempotent)
    const rawKey = request.headers.get('Idempotency-Key')
    if (rawKey === null) {
      if (opts.required)
        throw new HttpError(400, 'Missing required Idempotency-Key header.')
      return
    }

    const key = rawKey.trim()
    if (!key || key.length > MAX_KEY_LENGTH)
      throw new HttpError(400, `Invalid Idempotency-Key header: must be 1-${MAX_KEY_LENGTH} non-empty characters.`)

    const principalScope = await resolvePrincipalScope(request as unknown as Request)
    const fingerprint = await computeRequestFingerprint(request as unknown as Request, principalScope)
    const storageKey = `${principalScope}:${method}:${new URL(request.url).pathname}:${key}`
    const existing = await applicationStore?.get(storageKey)

    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new HttpError(422, 'Idempotency-Key was already used with a different request payload.')
      if (existing.state === 'pending')
        throw new HttpError(409, 'A request with this Idempotency-Key is currently in progress.')
      if (existing.response)
        throw replayStoredResponse(existing.response, key)
    }

    ;(request as unknown as Record<string, unknown>)._idempotencyContext = {
      key,
      storageKey,
      fingerprint,
      ttlSeconds: opts.ttlSeconds ?? DEFAULT_TTL_SECONDS,
      // Without one the router keeps the response in its own memory.
      ...(applicationStore ? { store: applicationStore } : {}),
    }
  },
})
