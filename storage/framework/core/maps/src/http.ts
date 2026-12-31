import type { LatLng } from './types'
import { GeocodingProviderError } from './errors'

export function isValidLatLng(point: LatLng): boolean {
  return Number.isFinite(point.lat)
    && Number.isFinite(point.lng)
    && point.lat >= -90
    && point.lat <= 90
    && point.lng >= -180
    && point.lng <= 180
}

export function assertValidLatLng(point: LatLng): void {
  if (!point || !isValidLatLng(point))
    throw new RangeError(`Invalid coordinates: lat must be in [-90, 90] and lng in [-180, 180] (received lat=${point?.lat}, lng=${point?.lng})`)
}

const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024 // 2 MiB
const DEFAULT_RETRIES = 2
const DEFAULT_RETRY_DELAY_MS = 25
const MAX_RETRY_AFTER_MS = 2000

export interface TtlCacheOptions {
  maxEntries?: number
  ttlMs?: number
}

export interface TtlCache<K, V> {
  get: (key: K) => V | undefined
  set: (key: K, value: V, ttlMs?: number) => void
  delete: (key: K) => boolean
  clear: () => void
  readonly size: number
}

/**
 * Bounded in-memory TTL cache with LRU-style eviction on insertion.
 */
export function createTtlCache<K, V>(options: TtlCacheOptions = {}): TtlCache<K, V> {
  const maxEntries = options.maxEntries !== undefined && Number.isFinite(options.maxEntries)
    ? Math.max(1, Math.floor(options.maxEntries))
    : 256
  const defaultTtlMs = options.ttlMs !== undefined && Number.isFinite(options.ttlMs)
    ? Math.max(0, options.ttlMs)
    : 60_000
  const store = new Map<K, { value: V, expiresAt: number }>()

  const get = (key: K): V | undefined => {
    const entry = store.get(key)
    if (!entry)
      return undefined

    if (Date.now() >= entry.expiresAt) {
      store.delete(key)
      return undefined
    }
    // Refresh recency
    store.delete(key)
    store.set(key, entry)
    return entry.value
  }

  const set = (key: K, value: V, ttlMs = defaultTtlMs): void => {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0)
      return

    if (store.has(key))
      store.delete(key)

    while (store.size >= maxEntries) {
      const oldestKey = store.keys().next().value
      if (oldestKey === undefined)
        break

      store.delete(oldestKey)
    }

    store.set(key, { value, expiresAt: Date.now() + ttlMs })
  }

  return {
    get,
    set,
    delete: key => store.delete(key),
    clear: () => store.clear(),
    get size() {
      return store.size
    },
  }
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

async function abortableSleep(ms: number, signal?: AbortSignal, sleep: (ms: number) => Promise<void> = d => Bun.sleep(d)): Promise<void> {
  if (signal?.aborted)
    throw abortError(signal)
  if (ms <= 0)
    return

  if (!signal) {
    await sleep(ms)
    return
  }

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    sleep(ms).then(
      () => {
        signal.removeEventListener('abort', onAbort)
        if (signal.aborted)
          reject(abortError(signal))
        else
          resolve()
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

async function readTextWithLimit(driver: string, response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length')

  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes)
      throw new GeocodingProviderError(driver, `response body exceeded ${maxBytes} bytes limit`)
  }

  if (!response.body) {
    const text = await response.text()
    if (new TextEncoder().encode(text).byteLength > maxBytes)
      throw new GeocodingProviderError(driver, `response body exceeded ${maxBytes} bytes limit`)

    return text
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break

      if (value) {
        total += value.byteLength

        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new GeocodingProviderError(driver, `response body exceeded ${maxBytes} bytes limit`)
        }

        chunks.push(value)
      }
    }
  }
  finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }

  return new TextDecoder().decode(combined)
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header)
    return null

  const seconds = Number(header.trim())
  if (Number.isFinite(seconds) && seconds >= 0)
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)

  const dateMs = Date.parse(header)
  if (Number.isFinite(dateMs))
    return Math.max(0, Math.min(dateMs - Date.now(), MAX_RETRY_AFTER_MS))

  return null
}

function isTransientStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

export interface GetJsonOptions {
  headers?: Record<string, string>
  signal?: AbortSignal
  timeoutMs?: number
  fetch?: typeof fetch
  method?: string
  body?: string
  maxBytes?: number
  retries?: number
  retryDelayMs?: number
  cache?: TtlCache<string, unknown>
  cacheTtlMs?: number
  cacheKey?: string
}

/** GET/POST JSON, with timeout, response size cap, transient 429/5xx retry, and optional bounded TTL cache. */
export async function getJson<T>(driver: string, url: URL, init: GetJsonOptions = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase()
  const maxBytes = init.maxBytes !== undefined && Number.isFinite(init.maxBytes) && init.maxBytes > 0
    ? Math.floor(init.maxBytes)
    : DEFAULT_MAX_BODY_BYTES
  const defaultRetries = method === 'GET' ? DEFAULT_RETRIES : 0
  const retries = init.retries !== undefined && Number.isFinite(init.retries)
    ? Math.min(10, Math.max(0, Math.floor(init.retries)))
    : defaultRetries
  const retryDelayMs = init.retryDelayMs !== undefined && Number.isFinite(init.retryDelayMs) && init.retryDelayMs >= 0
    ? init.retryDelayMs
    : DEFAULT_RETRY_DELAY_MS
  const timeoutMs = init.timeoutMs !== undefined && Number.isFinite(init.timeoutMs) && init.timeoutMs > 0
    ? init.timeoutMs
    : DEFAULT_TIMEOUT_MS
  const cacheKey = init.cacheKey ?? `${driver}:${method}:${url.href}`

  if (method === 'GET' && init.cache) {
    const cached = init.cache.get(cacheKey)
    if (cached !== undefined)
      return cached as T
  }

  for (let attempt = 0; ; attempt++) {
    if (init.signal?.aborted)
      throw abortError(init.signal)

    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout

    let response: Response

    try {
      response = await (init.fetch ?? fetch)(url, {
        method,
        body: init.body,
        headers: { accept: 'application/json', ...init.headers },
        signal,
      })
    }
    catch (error) {
      if (init.signal?.aborted)
        throw error

      if (attempt < retries) {
        await abortableSleep(retryDelayMs * (2 ** attempt), init.signal)
        continue
      }

      throw new GeocodingProviderError(driver, `request failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    if (!response.ok) {
      if (attempt < retries && isTransientStatus(response.status)) {
        const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'))
        const delay = retryAfter ?? (retryDelayMs * (2 ** attempt))
        // Drain body so sockets can be reused cleanly
        await response.body?.cancel().catch(() => {})
        await abortableSleep(delay, init.signal)
        continue
      }

      let code: string | undefined
      let message = `responded ${response.status}`

      try {
        const rawErr = await readTextWithLimit(driver, response, Math.min(maxBytes, 64 * 1024))
        const body = JSON.parse(rawErr) as { code?: string, message?: string }
        code = body.code
        if (body.message)
          message = `${message}: ${body.message}`
      }
      catch {}
      throw new GeocodingProviderError(driver, message, response.status, code)
    }

    try {
      const raw = await readTextWithLimit(driver, response, maxBytes)
      const parsed = JSON.parse(raw) as T
      if (method === 'GET' && init.cache)
        init.cache.set(cacheKey, parsed, init.cacheTtlMs)
      return parsed
    }
    catch (error) {
      if (error instanceof GeocodingProviderError)
        throw error
      if (init.signal?.aborted)
        throw error

      throw new GeocodingProviderError(driver, `invalid JSON response: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * One request at a time, `intervalMs` apart, across the process: for providers with a per-second policy.
 * Honors `AbortSignal` immediately while waiting in the queue or sleeping between slots.
 */
export function serialized(
  intervalMs: number,
  sleep: (ms: number) => Promise<void> = ms => Bun.sleep(ms),
): <T>(work: () => Promise<T>, signal?: AbortSignal) => Promise<T> {
  const safeIntervalMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 0
  let last = 0
  let queue: Promise<unknown> = Promise.resolve()

  return <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted)
      return Promise.reject(abortError(signal))

    const prev = queue
    let release!: () => void
    const slotDone = new Promise<void>((resolve) => {
      release = resolve
    })
    queue = prev.then(() => slotDone, () => slotDone)

    const waitForTurn = async (): Promise<void> => {
      if (!signal) {
        await prev
        return
      }

      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(abortError(signal))
          return
        }

        const onAbort = () => reject(abortError(signal))
        signal.addEventListener('abort', onAbort, { once: true })
        prev.then(
          () => {
            signal.removeEventListener('abort', onAbort)
            if (signal.aborted)
              reject(abortError(signal))
            else
              resolve()
          },
          () => {
            signal.removeEventListener('abort', onAbort)
            if (signal.aborted)
              reject(abortError(signal))
            else
              resolve()
          },
        )
      })
    }

    return (async () => {
      try {
        await waitForTurn()
      }
      catch (err) {
        // Release our slot in the queue immediately so later callers aren't blocked
        release()
        throw err
      }

      try {
        const since = Date.now() - last
        if (since < safeIntervalMs)
          await abortableSleep(safeIntervalMs - since, signal, sleep)
        if (signal?.aborted)
          throw abortError(signal)

        last = Date.now()
        return await work()
      }
      finally {
        release()
      }
    })()
  }
}
