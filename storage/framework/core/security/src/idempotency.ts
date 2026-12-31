import { canonicalSecurityJson, sha256Hex } from './hash-chain'

/**
 * Idempotency-Key replay guard for mutation endpoints (critical on flaky
 * mobile/rural LTE links where clients retry POST requests after packet loss).
 *
 * Detects conflicting retries (same key, different payload -> 409 Conflict)
 * and replays the cached status + body for identical retries.
 */

export interface StoredIdempotencyRecord {
  key: string
  payloadHash: string
  status: number
  headers: Record<string, string>
  body: string
  expiresAtMs: number
  inProgress?: boolean
}

export interface IdempotencyStore {
  get: (key: string, nowMs?: number) => StoredIdempotencyRecord | null | Promise<StoredIdempotencyRecord | null>
  set: (record: StoredIdempotencyRecord, nowMs?: number) => void | Promise<void>
  claim?: (record: StoredIdempotencyRecord, nowMs?: number) => boolean | Promise<boolean>
  delete?: (key: string) => boolean | void | Promise<boolean | void>
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, StoredIdempotencyRecord>()
  private lastSweepMs = 0

  constructor(private readonly maxEntries: number = 5_000) {}

  get(key: string, nowMs: number = Date.now()): StoredIdempotencyRecord | null {
    const existing = this.records.get(key)
    if (!existing)
      return null
    if (existing.expiresAtMs <= nowMs) {
      this.records.delete(key)
      return null
    }
    return existing
  }

  set(record: StoredIdempotencyRecord, nowMs: number = Date.now()): void {
    if (this.records.size >= this.maxEntries || nowMs - this.lastSweepMs >= 10_000) {
      for (const [k, v] of this.records.entries()) {
        if (v.expiresAtMs <= nowMs)
          this.records.delete(k)
      }

      this.lastSweepMs = nowMs
    }
    if (this.records.size >= this.maxEntries) {
      const oldest = this.records.keys().next().value
      if (oldest !== undefined)
        this.records.delete(oldest)
    }
    this.records.set(record.key, record)
  }

  claim(record: StoredIdempotencyRecord, nowMs: number = Date.now()): boolean {
    const existing = this.get(record.key, nowMs)
    if (existing)
      return false
    this.set(record, nowMs)
    return true
  }

  delete(key: string): boolean {
    return this.records.delete(key)
  }
}

export function extractIdempotencyKey(request: { headers?: Headers | null }): string | null {
  const raw = request.headers?.get?.('idempotency-key') ?? request.headers?.get?.('x-idempotency-key')
  if (!raw)
    return null

  const clean = raw.trim()
  if (clean.length < 8 || clean.length > 128 || /[^a-zA-Z0-9._:-]/.test(clean))
    return null

  return clean
}

const NON_CACHEABLE_STATUSES = new Set([401, 403, 408, 429])

interface InFlightReservation {
  payloadHash: string
  promise: Promise<{ status: number, headers: Record<string, string>, body: string, cacheable: boolean }>
}

const inFlightByStore = new WeakMap<IdempotencyStore, Map<string, InFlightReservation>>()

function getInFlightMap(store: IdempotencyStore): Map<string, InFlightReservation> {
  let map = inFlightByStore.get(store)

  if (!map) {
    map = new Map()
    inFlightByStore.set(store, map)
  }

  return map
}

export async function withIdempotencyKey(options: {
  scope: string
  idempotencyKey: string | null
  payload: unknown
  store: IdempotencyStore
  ttlSeconds?: number
  now?: Date
  execute: () => Promise<Response>
}): Promise<Response> {

  if (!options.idempotencyKey)
    return await options.execute()

  const nowMs = (options.now ?? new Date()).getTime()
  const rawTtl = options.ttlSeconds ?? 3600
  const ttlMs = (Number.isFinite(rawTtl) ? Math.max(30, Math.min(86_400, rawTtl)) : 3600) * 1000
  const compositeKey = JSON.stringify([options.scope, options.idempotencyKey])
  const payloadHash = sha256Hex(canonicalSecurityJson(options.payload))

  function inProgressResponse(): Response {
    return Response.json(
      { error: 'idempotency_in_progress', message: 'A request with this Idempotency-Key is currently being processed.' },
      { status: 409, headers: { 'Cache-Control': 'private, no-store', 'Retry-After': '2' } },
    )
  }

  function buildExistingResponse(existing: StoredIdempotencyRecord): Response {
    if (existing.payloadHash !== payloadHash) {
      return Response.json(
        { error: 'idempotency_conflict', message: 'Idempotency-Key already used with a different request payload.' },
        { status: 409, headers: { 'Cache-Control': 'private, no-store' } },
      )
    }

    if (existing.inProgress || existing.status === 0)
      return inProgressResponse()

    return new Response(existing.body, {
      status: existing.status,
      headers: {
        ...existing.headers,
        'X-Idempotent-Replayed': 'true',
      },
    })
  }

  const existing = await options.store.get(compositeKey, nowMs)
  // A claim in this worker has a receipt we can await. Only a different
  // worker needs to signal an in-progress request to the client.
  const inFlight = getInFlightMap(options.store)
  const pending = inFlight.get(compositeKey)

  if (pending) {
    if (pending.payloadHash !== payloadHash) {
      return Response.json(
        { error: 'idempotency_conflict', message: 'Idempotency-Key already in progress with a different request payload.' },
        { status: 409, headers: { 'Cache-Control': 'private, no-store' } },
      )
    }

    const completed = await pending.promise
    return new Response(completed.body, {
      status: completed.status,
      headers: completed.cacheable
        ? { ...completed.headers, 'X-Idempotent-Replayed': 'true' }
        : { ...completed.headers },
    })
  }

  if (existing)
    return buildExistingResponse(existing)

  // Reserve locally before awaiting the durable claim. Concurrent readers
  // may both have observed an empty store.
  let claimedInStore = false
  let resolveReservation!: (value: { status: number, headers: Record<string, string>, body: string, cacheable: boolean }) => void
  let rejectReservation!: (reason?: unknown) => void
  const reservationPromise = new Promise<{ status: number, headers: Record<string, string>, body: string, cacheable: boolean }>((resolve, reject) => {
    resolveReservation = resolve
    rejectReservation = reject
  })
  // Prevent unhandled rejection if no concurrent waiter subscribes.
  reservationPromise.catch(() => {})
  inFlight.set(compositeKey, { payloadHash, promise: reservationPromise })

  try {
    if (options.store.claim) {
      claimedInStore = await options.store.claim({
        key: compositeKey,
        payloadHash,
        status: 0,
        headers: {},
        body: '',
        expiresAtMs: nowMs + Math.min(60_000, ttlMs),
        inProgress: true,
      }, nowMs)

      if (!claimedInStore) {
        const winner = await options.store.get(compositeKey, nowMs)
        const response = winner ? buildExistingResponse(winner) : inProgressResponse()
        resolveReservation({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: await response.clone().text(),
          cacheable: false,
        })
        return response
      }
    }

    const response = await options.execute()
    const body = await response.clone().text()
    const headers: Record<string, string> = {}
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() !== 'set-cookie')
        headers[key] = value
    })
    const cacheable = response.status >= 200 && response.status < 500 && !NON_CACHEABLE_STATUSES.has(response.status)

    if (cacheable) {
      await options.store.set({
        key: compositeKey,
        payloadHash,
        status: response.status,
        headers,
        body,
        expiresAtMs: nowMs + ttlMs,
      }, nowMs)
    }
    else if (claimedInStore) {
      await options.store.delete?.(compositeKey)
    }

    resolveReservation({ status: response.status, headers, body, cacheable })
    return response
  }
  catch (err) {
    if (claimedInStore) {
      try {
        await options.store.delete?.(compositeKey)
      }
      catch {}
    }

    rejectReservation(err)
    throw err
  }
  finally {
    inFlight.delete(compositeKey)
  }
}
