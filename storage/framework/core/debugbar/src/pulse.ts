/**
 * Self-hosted, production-safe Pulse APM recorder.
 *
 * Unlike the development Debugbar, Pulse is designed to run safely in
 * production with low overhead, strictly bounded memory (ring buffers and
 * capped maps), automatic PII/secret redaction, and optional SQLite
 * persistence.
 */
import type { DebugbarHttpMethod } from './types'
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import os from 'node:os'
import { dirname } from 'node:path'
import process from 'node:process'
import { isSensitiveName, looksLikeSecret, REDACTED, redactString } from './redact'
import { normalizeSql } from './sql'

export interface PulseOptions {
  /** Requests at or above this duration (ms) are recorded as slow. Default: 1000. */
  slowRequestMs?: number
  /** SQL queries at or above this duration (ms) are recorded as slow. Default: 100. */
  slowQueryMs?: number
  /** Outbound HTTP calls at or above this duration (ms) are recorded as slow. Default: 1000. */
  slowOutboundMs?: number
  /** Background jobs at or above this duration (ms) are recorded as slow. Default: 1000. */
  slowJobMs?: number
  /** Maximum entries retained in each in-memory ring buffer / aggregation bucket. Default: 200. */
  maxEntriesPerBucket?: number
  /** Master switch. When false, all record* calls are zero-allocation no-ops. Default: true. */
  enabled?: boolean
  /** Optional SQLite file path (or `:memory:`) for durable persistence across restarts. */
  sqlitePath?: string
  /** Async batch flush interval in milliseconds for SQLite persistence. Default: 250. */
  flushIntervalMs?: number
}

export interface PulseRequestInput {
  method: DebugbarHttpMethod
  path: string
  status: number
  durationMs: number
  userId?: string | number
}

export interface PulseQueryInput {
  sql: string
  durationMs: number
  connection?: string
  location?: string
}

export interface PulseOutboundHttpInput {
  method: DebugbarHttpMethod
  url: string
  status: number
  durationMs: number
}

export type PulseJobStatus = 'processed' | 'failed' | 'released'

export interface PulseJobInput {
  name: string
  queue: string
  status: PulseJobStatus
  durationMs: number
  error?: string
}

export interface PulseCacheInput {
  key: string
  hit: boolean
}

export interface PulseExceptionInput {
  name: string
  message: string
  file?: string
  line?: number
  count?: number
}

export interface PulseSlowRequest {
  method: DebugbarHttpMethod
  path: string
  status: number
  durationMs: number
  userId?: string
  recordedAt: string
}

export interface PulseSlowQuery {
  sql: string
  durationMs: number
  connection: string
  location?: string
  recordedAt: string
}

export interface PulseSlowOutboundHttp {
  method: DebugbarHttpMethod
  url: string
  host: string
  status: number
  durationMs: number
  recordedAt: string
}

export interface PulseSlowJob {
  name: string
  queue: string
  status: PulseJobStatus
  durationMs: number
  error?: string
  recordedAt: string
}

export interface PulseExceptionRecord {
  name: string
  message: string
  file?: string
  line?: number
  count: number
  firstSeenAt: string
  lastSeenAt: string
}

export interface PulseCacheKeyStat {
  key: string
  hits: number
  misses: number
  total: number
  hitRate: number
}

export interface PulseCacheStats {
  hits: number
  misses: number
  hitRate: number
  topKeys: PulseCacheKeyStat[]
}

export interface PulseQueueStats {
  processed: number
  failed: number
  released: number
  total: number
  avgDurationMs: number
}

export interface PulseUserStat {
  userId: string
  requests: number
  lastSeenAt: string
}

export interface PulseSystemVitals {
  rssMb: number
  heapUsedMb: number
  heapTotalMb: number
  externalMb: number
  uptimeSeconds: number
  cpuUserMs: number
  cpuSystemMs: number
  bunVersion: string
  platform: string
  arch: string
  loadAvg: [number, number, number]
}

export interface PulseSnapshot {
  timestamp: string
  enabled: boolean
  thresholds: {
    slowRequestMs: number
    slowQueryMs: number
    slowOutboundMs: number
    slowJobMs: number
    maxEntriesPerBucket: number
  }
  totals: {
    requests: number
    queries: number
    outboundHttp: number
    jobs: number
    exceptions: number
  }
  slowRequests: PulseSlowRequest[]
  slowQueries: PulseSlowQuery[]
  slowOutboundHttp: PulseSlowOutboundHttp[]
  slowJobs: PulseSlowJob[]
  exceptions: PulseExceptionRecord[]
  cacheStats: PulseCacheStats
  queueStats: PulseQueueStats
  topUsers: PulseUserStat[]
  systemVitals: PulseSystemVitals
}

export interface PulseRecorder {
  readonly enabled: boolean
  configure: (options: PulseOptions) => void
  recordRequest: (input: PulseRequestInput) => void
  recordQuery: (input: PulseQueryInput) => void
  recordOutboundHttp: (input: PulseOutboundHttpInput) => void
  recordJob: (input: PulseJobInput) => void
  recordCache: (input: PulseCacheInput) => void
  recordException: (input: PulseExceptionInput) => void
  recordUserRequest: (userId: string | number) => void
  slowRequests: (limit?: number) => PulseSlowRequest[]
  slowQueries: (limit?: number) => PulseSlowQuery[]
  slowOutboundHttp: (limit?: number) => PulseSlowOutboundHttp[]
  slowJobs: (limit?: number) => PulseSlowJob[]
  exceptions: (limit?: number) => PulseExceptionRecord[]
  cacheStats: (topLimit?: number) => PulseCacheStats
  queueStats: () => PulseQueueStats
  topUsers: (limit?: number) => PulseUserStat[]
  systemVitals: () => PulseSystemVitals
  snapshot: (limit?: number) => PulseSnapshot
  /** Immediately flush any buffered SQLite writes to disk. */
  flush: () => void
  reset: () => void
  close: () => void
}

/** Fixed-capacity O(1) ring buffer. Overwrites oldest items once full. */
class RingBuffer<T> {
  private items: Array<T | undefined>
  private head = 0
  private count = 0
  private cap: number

  constructor(capacity: number) {
    this.cap = Math.max(1, Math.floor(capacity))
    this.items = Array.from({ length: this.cap })
  }

  push(item: T): void {
    this.items[this.head] = item
    this.head = (this.head + 1) % this.cap
    if (this.count < this.cap)
      this.count++
  }

  toArray(): T[] {
    if (this.count === 0)
      return []

    const out: T[] = []
    const start = (this.head - this.count + this.cap) % this.cap

    for (let i = 0; i < this.count; i++) {
      const item = this.items[(start + i) % this.cap]
      if (item !== undefined)
        out.push(item)
    }

    return out
  }

  resize(newCapacity: number): void {
    const nextCap = Math.max(1, Math.floor(newCapacity))
    if (nextCap === this.cap)
      return

    const current = this.toArray().slice(-nextCap)
    this.cap = nextCap
    this.items = Array.from({ length: this.cap })
    this.head = 0
    this.count = 0
    for (const item of current)
      this.push(item)
  }

  clear(): void {
    this.items = Array.from({ length: this.cap })
    this.head = 0
    this.count = 0
  }
}

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi
const ALL_PERSISTED_BUCKETS = ['slow_request', 'slow_query', 'slow_outbound', 'slow_job', 'exception'] as const

/** Sanitize arbitrary error text or message to strip PII/credentials. */
export function sanitizePulseText(text: string, maxLength = 500): string {
  const cleaned = redactString(text).replace(EMAIL_RE, REDACTED)
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}...` : cleaned
}

/** Normalize SQL and redact literals/PII for production-safe APM storage. */
export function sanitizePulseSql(sql: string): string {
  const base = normalizeSql(sql)
  return redactString(base)
    .replace(EMAIL_RE, '?')
    .replace(/=\s*"[^"]*"/g, '= ?')
    .slice(0, 2000)
}

/** Sanitize request path: keep route path, redact sensitive/PII query values. */
export function sanitizePulsePath(path: string): string {
  try {
    const parsed = new URL(path, 'http://pulse.local')
    const pathname = redactString(parsed.pathname).replace(EMAIL_RE, REDACTED)
    if (!parsed.search)
      return pathname

    const parts: string[] = []

    for (const [key, value] of parsed.searchParams) {
      const safeVal = isSensitiveName(key) || looksLikeSecret(value) || EMAIL_RE.test(value)
        ? REDACTED
        : redactString(value).slice(0, 120)
      EMAIL_RE.lastIndex = 0
      parts.push(`${encodeURIComponent(key)}=${safeVal === REDACTED ? REDACTED : encodeURIComponent(safeVal)}`)
    }

    return `${pathname}?${parts.join('&')}`
  }
  catch {
    return sanitizePulseText(path, 300)
  }
}

/** Sanitize outbound URL: strip embedded credentials and redact all query values. */
export function sanitizePulseUrl(rawUrl: string): { url: string, host: string } {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.host
    const base = `${parsed.protocol}//${parsed.host}${redactString(parsed.pathname).replace(EMAIL_RE, REDACTED)}`
    if (!parsed.search)
      return { url: base, host }

    const keys = [...new Set(parsed.searchParams.keys())]
    const qs = keys.map(k => `${encodeURIComponent(k)}=${REDACTED}`).join('&')
    return { url: `${base}?${qs}`, host }
  }
  catch {
    return { url: sanitizePulseText(rawUrl, 300), host: 'unknown' }
  }
}

function sanitizeCacheKey(key: string): string {
  const scrubbedSegments = key
    .split(/([:/=?&])/)
    .map(segment => (segment.length <= 1 || !looksLikeSecret(segment)) ? segment : REDACTED)
    .join('')
  return redactString(scrubbedSegments).replace(EMAIL_RE, REDACTED).slice(0, 200)
}

function sanitizeUserId(userId: string | number): string {
  const raw = String(userId).trim()
  if (!raw)
    return ''
  if (looksLikeSecret(raw))
    return REDACTED

  return redactString(raw).replace(EMAIL_RE, REDACTED).slice(0, 128)
}

function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

function clampLimit(limit: number | undefined, fallback = 50): number {
  if (limit === undefined || !Number.isFinite(limit))
    return fallback

  return Math.max(1, Math.min(1000, Math.floor(limit)))
}

function positiveThreshold(value: unknown, fallback: number): number {
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? num : fallback
}

function positiveCap(value: unknown, fallback: number): number {
  const num = Number(value)
  return Number.isFinite(num) && num >= 1 ? Math.floor(num) : fallback
}

/**
 * Create a self-contained Pulse APM recorder instance.
 */
export function createPulseRecorder(options: PulseOptions = {}): PulseRecorder {
  let slowRequestMs = positiveThreshold(options.slowRequestMs, 1000)
  let slowQueryMs = positiveThreshold(options.slowQueryMs, 100)
  let slowOutboundMs = positiveThreshold(options.slowOutboundMs, 1000)
  let slowJobMs = positiveThreshold(options.slowJobMs, 1000)
  let maxEntriesPerBucket = positiveCap(options.maxEntriesPerBucket, 200)
  let enabled = options.enabled !== false
  let flushIntervalMs = positiveCap(options.flushIntervalMs, 250)

  const slowReqBuf = new RingBuffer<PulseSlowRequest>(maxEntriesPerBucket)
  const slowQueryBuf = new RingBuffer<PulseSlowQuery>(maxEntriesPerBucket)
  const slowOutBuf = new RingBuffer<PulseSlowOutboundHttp>(maxEntriesPerBucket)
  const slowJobBuf = new RingBuffer<PulseSlowJob>(maxEntriesPerBucket)

  const exceptionMap = new Map<string, PulseExceptionRecord>()
  const cacheKeyMap = new Map<string, { hits: number, misses: number }>()
  const userMap = new Map<string, { requests: number, lastSeenAt: string }>()

  let totalRequests = 0
  let totalQueries = 0
  let totalOutbound = 0
  let totalExceptions = 0

  let cacheHits = 0
  let cacheMisses = 0

  let jobsProcessed = 0
  let jobsFailed = 0
  let jobsReleased = 0
  let jobsTotalDurationMs = 0

  let db: Database | null = null
  let dbWrites = 0
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  const pendingRows: Array<{ bucket: string, payload: string, createdAt: number }> = []
  const pendingExceptions = new Map<string, { payload: string, createdAt: number }>()

  function trimMapToCap<K, V>(map: Map<K, V>, cap: number): void {
    while (map.size > cap) {
      const oldestKey = map.keys().next().value
      if (oldestKey === undefined)
        break

      map.delete(oldestKey)
    }
  }

  function evictIfNeeded<K, V>(map: Map<K, V>): void {
    trimMapToCap(map, Math.max(0, maxEntriesPerBucket - 1))
  }

  function pruneAllBuckets(database: Database): void {
    const pruneStmt = database.query(`
      DELETE FROM pulse_events
      WHERE bucket = ? AND id NOT IN (
        SELECT id FROM pulse_events WHERE bucket = ? ORDER BY id DESC LIMIT ?
      )
    `)
    for (const bucket of ALL_PERSISTED_BUCKETS)
      pruneStmt.run(bucket, bucket, maxEntriesPerBucket)
  }

  function flushNow(): void {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }

    if (!db || (pendingRows.length === 0 && pendingExceptions.size === 0))
      return

    const rowsBatch = pendingRows.splice(0, pendingRows.length)
    const exBatch = [...pendingExceptions.entries()]
    pendingExceptions.clear()

    const database = db

    try {
      const insertRow = database.query('INSERT INTO pulse_events (bucket, payload, created_at) VALUES (?, ?, ?)')
      const upsertException = database.query(`
        INSERT INTO pulse_events (bucket, signature, payload, created_at)
        VALUES ('exception', ?, ?, ?)
        ON CONFLICT(bucket, signature) WHERE signature IS NOT NULL
        DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at
      `)
      const runBatch = database.transaction(() => {
        for (const row of rowsBatch)
          insertRow.run(row.bucket, row.payload, row.createdAt)
        for (const [sig, item] of exBatch)
          upsertException.run(sig, item.payload, item.createdAt)
        dbWrites += rowsBatch.length + exBatch.length

        if (dbWrites >= 50) {
          dbWrites = 0
          pruneAllBuckets(database)
        }
      })
      runBatch()
    }
    catch {
      // Persistence errors must never impact production traffic.
    }
  }

  function scheduleFlush(): void {
    if (!db || flushTimer !== null)
      return

    flushTimer = setTimeout(() => {
      flushTimer = null
      flushNow()
    }, flushIntervalMs)

    ;(flushTimer as { unref?: () => void }).unref?.()
  }

  function initSqlite(sqlitePath: string): void {
    try {
      if (sqlitePath !== ':memory:')
        mkdirSync(dirname(sqlitePath), { recursive: true })
      db = new Database(sqlitePath, { create: true })
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec(`
        CREATE TABLE IF NOT EXISTS pulse_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          bucket TEXT NOT NULL,
          signature TEXT,
          payload TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_pulse_events_bucket_id ON pulse_events (bucket, id);
      `)

      try {
        db.exec('ALTER TABLE pulse_events ADD COLUMN signature TEXT;')
      }
      catch {
        // Column already exists on newer schemas.
      }

      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_pulse_events_bucket_sig ON pulse_events (bucket, signature) WHERE signature IS NOT NULL;')

      // Hydrate recent persisted slow events from SQLite
      const rows = db.query('SELECT bucket, payload FROM pulse_events ORDER BY id ASC').all() as Array<{ bucket: string, payload: string }>

      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.payload)
          if (row.bucket === 'slow_request')
            slowReqBuf.push(parsed as PulseSlowRequest)
          else if (row.bucket === 'slow_query')
            slowQueryBuf.push(parsed as PulseSlowQuery)
          else if (row.bucket === 'slow_outbound')
            slowOutBuf.push(parsed as PulseSlowOutboundHttp)
          else if (row.bucket === 'slow_job')
            slowJobBuf.push(parsed as PulseSlowJob)
          else if (row.bucket === 'exception') {
            const ex = parsed as PulseExceptionRecord
            const key = `${ex.name}|${ex.file ?? ''}|${ex.line ?? ''}|${ex.message}`
            exceptionMap.delete(key)
            exceptionMap.set(key, ex)
          }
        }
        catch { /* ignore malformed historical row */ }
      }
      // Enforce maxEntriesPerBucket cap after hydration
      trimMapToCap(exceptionMap, maxEntriesPerBucket)
    }
    catch {
      db = null
    }
  }

  function persistEvent(bucket: string, payload: unknown, signature?: string): void {
    if (!db)
      return

    const now = Date.now()
    const serialized = JSON.stringify(payload)

    if (bucket === 'exception' && signature) {
      pendingExceptions.set(signature, { payload: serialized, createdAt: now })
    }
    else {
      pendingRows.push({ bucket, payload: serialized, createdAt: now })
      // Bound pending buffer if disk writes stall under extreme load
      const maxPending = Math.max(200, maxEntriesPerBucket * 8)
      if (pendingRows.length > maxPending)
        pendingRows.splice(0, pendingRows.length - Math.floor(maxPending / 2))
    }

    scheduleFlush()
  }

  if (options.sqlitePath)
    initSqlite(options.sqlitePath)

  function recordUserRequestInternal(userId: string | number): void {
    const id = sanitizeUserId(userId)
    if (!id)
      return

    const now = new Date().toISOString()
    const existing = userMap.get(id)

    if (existing) {
      existing.requests++
      existing.lastSeenAt = now
      // Refresh insertion order for LRU eviction
      userMap.delete(id)
      userMap.set(id, existing)
      return
    }

    evictIfNeeded(userMap)
    userMap.set(id, { requests: 1, lastSeenAt: now })
  }

  const recorder: PulseRecorder = {
    get enabled(): boolean {
      return enabled
    },

    configure(next: PulseOptions): void {
      if (next.slowRequestMs !== undefined)
        slowRequestMs = positiveThreshold(next.slowRequestMs, slowRequestMs)
      if (next.slowQueryMs !== undefined)
        slowQueryMs = positiveThreshold(next.slowQueryMs, slowQueryMs)
      if (next.slowOutboundMs !== undefined)
        slowOutboundMs = positiveThreshold(next.slowOutboundMs, slowOutboundMs)
      if (next.slowJobMs !== undefined)
        slowJobMs = positiveThreshold(next.slowJobMs, slowJobMs)
      if (next.flushIntervalMs !== undefined)
        flushIntervalMs = positiveCap(next.flushIntervalMs, flushIntervalMs)

      if (next.maxEntriesPerBucket !== undefined) {
        maxEntriesPerBucket = positiveCap(next.maxEntriesPerBucket, maxEntriesPerBucket)
        slowReqBuf.resize(maxEntriesPerBucket)
        slowQueryBuf.resize(maxEntriesPerBucket)
        slowOutBuf.resize(maxEntriesPerBucket)
        slowJobBuf.resize(maxEntriesPerBucket)
        trimMapToCap(exceptionMap, maxEntriesPerBucket)
        trimMapToCap(cacheKeyMap, maxEntriesPerBucket)
        trimMapToCap(userMap, maxEntriesPerBucket)
      }

      if (next.enabled !== undefined)
        enabled = Boolean(next.enabled)

      if (next.sqlitePath) {
        flushNow()

        if (db) {
          try { db.close() }
          catch { /* ignore */ }
          db = null
        }

        initSqlite(next.sqlitePath)
      }
    },

    recordRequest(input: PulseRequestInput): void {
      if (!enabled)
        return

      totalRequests++
      const durationMs = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0)
      const safeUserId = input.userId !== undefined && input.userId !== null
        ? sanitizeUserId(input.userId)
        : ''
      if (safeUserId)
        recordUserRequestInternal(safeUserId)
      if (durationMs < slowRequestMs)
        return

      const entry: PulseSlowRequest = {
        method: String(input.method || 'GET').toUpperCase().slice(0, 16),
        path: sanitizePulsePath(input.path || '/'),
        status: Number.isFinite(input.status) ? Math.floor(input.status) : 200,
        durationMs: round(durationMs),
        ...(safeUserId ? { userId: safeUserId } : {}),
        recordedAt: new Date().toISOString(),
      }
      slowReqBuf.push(entry)
      persistEvent('slow_request', entry)
    },

    recordQuery(input: PulseQueryInput): void {
      if (!enabled)
        return

      totalQueries++
      const durationMs = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0)
      if (durationMs < slowQueryMs)
        return

      const entry: PulseSlowQuery = {
        sql: sanitizePulseSql(input.sql || ''),
        durationMs: round(durationMs),
        connection: String(input.connection || 'default').slice(0, 64),
        ...(input.location ? { location: String(input.location).slice(0, 300) } : {}),
        recordedAt: new Date().toISOString(),
      }
      slowQueryBuf.push(entry)
      persistEvent('slow_query', entry)
    },

    recordOutboundHttp(input: PulseOutboundHttpInput): void {
      if (!enabled)
        return

      totalOutbound++
      const durationMs = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0)
      if (durationMs < slowOutboundMs)
        return

      const { url, host } = sanitizePulseUrl(input.url || '')
      const entry: PulseSlowOutboundHttp = {
        method: String(input.method || 'GET').toUpperCase().slice(0, 16),
        url,
        host,
        status: Number.isFinite(input.status) ? Math.floor(input.status) : 0,
        durationMs: round(durationMs),
        recordedAt: new Date().toISOString(),
      }
      slowOutBuf.push(entry)
      persistEvent('slow_outbound', entry)
    },

    recordJob(input: PulseJobInput): void {
      if (!enabled)
        return

      const durationMs = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0)
      if (input.status === 'processed')
        jobsProcessed++
      else if (input.status === 'failed')
        jobsFailed++
      else if (input.status === 'released')
        jobsReleased++
      jobsTotalDurationMs += durationMs

      if (durationMs < slowJobMs)
        return

      const entry: PulseSlowJob = {
        name: String(input.name || 'AnonymousJob').slice(0, 200),
        queue: String(input.queue || 'default').slice(0, 100),
        status: input.status,
        durationMs: round(durationMs),
        ...(input.error ? { error: sanitizePulseText(input.error, 300) } : {}),
        recordedAt: new Date().toISOString(),
      }
      slowJobBuf.push(entry)
      persistEvent('slow_job', entry)
    },

    recordCache(input: PulseCacheInput): void {
      if (!enabled)
        return

      if (input.hit)
        cacheHits++
      else
        cacheMisses++
      const key = sanitizeCacheKey(input.key || '')
      if (!key)
        return

      const existing = cacheKeyMap.get(key)

      if (existing) {
        if (input.hit)
          existing.hits++
        else
          existing.misses++
        cacheKeyMap.delete(key)
        cacheKeyMap.set(key, existing)
        return
      }

      evictIfNeeded(cacheKeyMap)
      cacheKeyMap.set(key, { hits: input.hit ? 1 : 0, misses: input.hit ? 0 : 1 })
    },

    recordException(input: PulseExceptionInput): void {
      if (!enabled)
        return

      const rawCount = input.count
      const increment = typeof rawCount === 'number' && Number.isFinite(rawCount)
        ? Math.max(1, Math.floor(rawCount))
        : 1
      totalExceptions += increment
      const name = String(input.name || 'Error').slice(0, 120)
      const message = sanitizePulseText(String(input.message || ''), 400)
      const file = input.file ? String(input.file).slice(0, 300) : undefined
      const line = typeof input.line === 'number' && Number.isFinite(input.line) ? Math.floor(input.line) : undefined
      const key = `${name}|${file ?? ''}|${line ?? ''}|${message}`
      const now = new Date().toISOString()

      const existing = exceptionMap.get(key)

      if (existing) {
        existing.count += increment
        existing.lastSeenAt = now
        exceptionMap.delete(key)
        exceptionMap.set(key, existing)
        persistEvent('exception', existing, key)
        return
      }

      evictIfNeeded(exceptionMap)
      const created: PulseExceptionRecord = {
        name,
        message,
        ...(file ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
        count: increment,
        firstSeenAt: now,
        lastSeenAt: now,
      }
      exceptionMap.set(key, created)
      persistEvent('exception', created, key)
    },

    recordUserRequest(userId: string | number): void {
      if (!enabled)
        return

      recordUserRequestInternal(userId)
    },

    slowRequests(limit?: number): PulseSlowRequest[] {
      const cap = clampLimit(limit)
      return slowReqBuf.toArray().sort((a, b) => b.durationMs - a.durationMs).slice(0, cap)
    },

    slowQueries(limit?: number): PulseSlowQuery[] {
      const cap = clampLimit(limit)
      return slowQueryBuf.toArray().sort((a, b) => b.durationMs - a.durationMs).slice(0, cap)
    },

    slowOutboundHttp(limit?: number): PulseSlowOutboundHttp[] {
      const cap = clampLimit(limit)
      return slowOutBuf.toArray().sort((a, b) => b.durationMs - a.durationMs).slice(0, cap)
    },

    slowJobs(limit?: number): PulseSlowJob[] {
      const cap = clampLimit(limit)
      return slowJobBuf.toArray().sort((a, b) => b.durationMs - a.durationMs).slice(0, cap)
    },

    exceptions(limit?: number): PulseExceptionRecord[] {
      const cap = clampLimit(limit)
      return [...exceptionMap.values()]
        .sort((a, b) => b.count - a.count || b.lastSeenAt.localeCompare(a.lastSeenAt))
        .slice(0, cap)
        .map(item => ({ ...item }))
    },

    cacheStats(topLimit = 20): PulseCacheStats {
      const total = cacheHits + cacheMisses
      const hitRate = total === 0 ? 0 : round(cacheHits / total, 4)
      const topKeys: PulseCacheKeyStat[] = [...cacheKeyMap.entries()]
        .map(([key, stat]) => {
          const sum = stat.hits + stat.misses
          return {
            key,
            hits: stat.hits,
            misses: stat.misses,
            total: sum,
            hitRate: sum === 0 ? 0 : round(stat.hits / sum, 4),
          }
        })
        .sort((a, b) => b.total - a.total)
        .slice(0, clampLimit(topLimit, 20))
      return { hits: cacheHits, misses: cacheMisses, hitRate, topKeys }
    },

    queueStats(): PulseQueueStats {
      const total = jobsProcessed + jobsFailed + jobsReleased
      return {
        processed: jobsProcessed,
        failed: jobsFailed,
        released: jobsReleased,
        total,
        avgDurationMs: total === 0 ? 0 : round(jobsTotalDurationMs / total, 2),
      }
    },

    topUsers(limit = 20): PulseUserStat[] {
      const cap = clampLimit(limit, 20)
      return [...userMap.entries()]
        .map(([userId, stat]) => ({ userId, requests: stat.requests, lastSeenAt: stat.lastSeenAt }))
        .sort((a, b) => b.requests - a.requests || b.lastSeenAt.localeCompare(a.lastSeenAt))
        .slice(0, cap)
    },

    systemVitals(): PulseSystemVitals {
      const mem = process.memoryUsage()
      const cpu = process.cpuUsage()
      const rawLoad = typeof os.loadavg === 'function' ? os.loadavg() : [0, 0, 0]
      return {
        rssMb: round(mem.rss / 1048576, 2),
        heapUsedMb: round(mem.heapUsed / 1048576, 2),
        heapTotalMb: round(mem.heapTotal / 1048576, 2),
        externalMb: round(mem.external / 1048576, 2),
        uptimeSeconds: round(process.uptime(), 2),
        cpuUserMs: round(cpu.user / 1000, 2),
        cpuSystemMs: round(cpu.system / 1000, 2),
        bunVersion: typeof Bun !== 'undefined' ? Bun.version : process.version,
        platform: process.platform,
        arch: process.arch,
        loadAvg: [
          round(rawLoad[0] ?? 0, 2),
          round(rawLoad[1] ?? 0, 2),
          round(rawLoad[2] ?? 0, 2),
        ],
      }
    },

    snapshot(limit = 50): PulseSnapshot {
      return {
        timestamp: new Date().toISOString(),
        enabled,
        thresholds: {
          slowRequestMs,
          slowQueryMs,
          slowOutboundMs,
          slowJobMs,
          maxEntriesPerBucket,
        },
        totals: {
          requests: totalRequests,
          queries: totalQueries,
          outboundHttp: totalOutbound,
          jobs: jobsProcessed + jobsFailed + jobsReleased,
          exceptions: totalExceptions,
        },
        slowRequests: recorder.slowRequests(limit),
        slowQueries: recorder.slowQueries(limit),
        slowOutboundHttp: recorder.slowOutboundHttp(limit),
        slowJobs: recorder.slowJobs(limit),
        exceptions: recorder.exceptions(limit),
        cacheStats: recorder.cacheStats(limit),
        queueStats: recorder.queueStats(),
        topUsers: recorder.topUsers(limit),
        systemVitals: recorder.systemVitals(),
      }
    },

    flush(): void {
      flushNow()
    },

    reset(): void {
      if (flushTimer !== null) {
        clearTimeout(flushTimer)
        flushTimer = null
      }

      pendingRows.length = 0
      pendingExceptions.clear()
      dbWrites = 0
      slowReqBuf.clear()
      slowQueryBuf.clear()
      slowOutBuf.clear()
      slowJobBuf.clear()
      exceptionMap.clear()
      cacheKeyMap.clear()
      userMap.clear()
      totalRequests = 0
      totalQueries = 0
      totalOutbound = 0
      totalExceptions = 0
      cacheHits = 0
      cacheMisses = 0
      jobsProcessed = 0
      jobsFailed = 0
      jobsReleased = 0
      jobsTotalDurationMs = 0

      if (db) {
        try {
          db.exec('DELETE FROM pulse_events;')
        }
        catch { /* ignore */ }
      }
    },

    close(): void {
      flushNow()

      if (db) {
        try {
          db.close()
        }
        catch { /* ignore */ }
        db = null
      }
    },
  }

  return recorder
}

/** Process-wide production-safe Pulse APM singleton. */
export const Pulse: PulseRecorder = createPulseRecorder()

;(globalThis as Record<symbol, unknown>)[Symbol.for('stacks.pulse.recorder')] = Pulse

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export interface PulseDashboardOptions {
  /** Optional auto-refresh interval in seconds (5..300) rendered via CSP-safe `<meta http-equiv="refresh">`. */
  refreshSeconds?: number
  /** Base URL for auto-refresh toggle links (defaults to current path). */
  baseUrl?: string
  /** Optional current `?limit=` parameter to preserve across auto-refresh toggles. */
  limit?: number
}

/** Render a clean, self-hosted HTML APM dashboard for a Pulse snapshot. */
export function renderPulseDashboardHtml(snapshot: PulseSnapshot, options: PulseDashboardOptions = {}): string {
  const vitals = snapshot.systemVitals
  const cachePct = `${(snapshot.cacheStats.hitRate * 100).toFixed(1)}%`
  const refreshSeconds = typeof options.refreshSeconds === 'number' && Number.isFinite(options.refreshSeconds) && options.refreshSeconds > 0
    ? Math.max(5, Math.min(300, Math.floor(options.refreshSeconds)))
    : 0
  const baseUrl = options.baseUrl ?? ''

  const refreshHref = (seconds: number): string => {
    const params = new URLSearchParams()
    if (options.limit && Number.isFinite(options.limit))
      params.set('limit', String(options.limit))
    if (seconds > 0)
      params.set('refresh', String(seconds))
    const qs = params.toString()
    return qs ? `${baseUrl}?${qs}` : (baseUrl || '?')
  }

  const refreshLinks = [0, 5, 15, 30].map((sec) => {
    const label = sec === 0 ? 'Off' : `${sec}s`
    const active = refreshSeconds === sec
    return `<a class="refresh-link${active ? ' active' : ''}" href="${escapeHtml(refreshHref(sec))}">${escapeHtml(label)}</a>`
  }).join('')

  const tableRows = (rows: string[], cols: number, emptyMsg: string): string =>
    rows.length === 0
      ? `<tr><td colspan="${cols}" class="empty">${escapeHtml(emptyMsg)}</td></tr>`
      : rows.join('\n')

  const slowReqRows = snapshot.slowRequests.map(r =>
    `<tr><td><span class="pill">${escapeHtml(r.method)}</span></td><td class="mono">${escapeHtml(r.path)}</td><td>${escapeHtml(r.status)}</td><td class="num">${escapeHtml(r.durationMs)} ms</td></tr>`,
  )
  const slowQueryRows = snapshot.slowQueries.map(q =>
    `<tr><td class="mono">${escapeHtml(q.sql)}</td><td>${escapeHtml(q.connection)}</td><td class="num">${escapeHtml(q.durationMs)} ms</td></tr>`,
  )
  const slowOutRows = snapshot.slowOutboundHttp.map(o =>
    `<tr><td><span class="pill">${escapeHtml(o.method)}</span></td><td class="mono">${escapeHtml(o.url)}</td><td>${escapeHtml(o.status)}</td><td class="num">${escapeHtml(o.durationMs)} ms</td></tr>`,
  )
  const slowJobRows = snapshot.slowJobs.map(j =>
    `<tr><td class="mono">${escapeHtml(j.name)}</td><td>${escapeHtml(j.queue)}</td><td>${escapeHtml(j.status)}</td><td class="num">${escapeHtml(j.durationMs)} ms</td></tr>`,
  )
  const exceptionRows = snapshot.exceptions.map(e =>
    `<tr><td class="mono">${escapeHtml(e.name)}</td><td>${escapeHtml(e.message)}</td><td class="num">${escapeHtml(e.count)}</td></tr>`,
  )
  const userRows = snapshot.topUsers.map(u =>
    `<tr><td class="mono">${escapeHtml(u.userId)}</td><td class="num">${escapeHtml(u.requests)}</td><td>${escapeHtml(u.lastSeenAt)}</td></tr>`,
  )

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${refreshSeconds > 0 ? `<meta http-equiv="refresh" content="${escapeHtml(refreshSeconds)}" />` : ''}
  <title>Stacks Pulse APM</title>
  <style>
    :root { color-scheme: dark; --bg: #0b1120; --panel: #111827; --border: #1f2937; --text: #f3f4f6; --muted: #9ca3af; --accent: #6366f1; --ok: #10b981; --err: #ef4444; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.75rem; padding: 1rem 1.5rem; border-bottom: 1px solid var(--border); background: var(--panel); }
    h1 { margin: 0; font-size: 1.15rem; }
    .header-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }
    .ts { font-size: 0.8rem; color: var(--muted); }
    .refresh-ctrl { display: inline-flex; align-items: center; gap: 0.25rem; font-size: 0.78rem; color: var(--muted); }
    .refresh-link { text-decoration: none; color: var(--muted); padding: 0.15rem 0.45rem; border-radius: 4px; border: 1px solid var(--border); }
    .refresh-link.active { background: var(--accent); color: #fff; border-color: var(--accent); font-weight: 600; }
    main { max-width: 1400px; margin: 0 auto; padding: 1.25rem 1.5rem; display: grid; gap: 1.25rem; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 0.85rem; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 1rem; }
    .card-label { font-size: 0.78rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .card-value { font-size: 1.5rem; font-weight: 700; margin-top: 0.35rem; font-variant-numeric: tabular-nums; }
    .card-sub { font-size: 0.78rem; color: var(--muted); margin-top: 0.25rem; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(460px, 1fr)); gap: 1.25rem; }
    section { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
    section h2 { margin: 0; padding: 0.8rem 1rem; font-size: 0.95rem; border-bottom: 1px solid var(--border); }
    table { width: 100%; border-collapse: collapse; font-size: 0.84rem; }
    th, td { text-align: left; padding: 0.55rem 0.9rem; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; font-size: 0.75rem; text-transform: uppercase; }
    .mono { font-family: ui-monospace, SFMono-Regular, monospace; word-break: break-all; }
    .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .pill { display: inline-block; padding: 0.1rem 0.45rem; border-radius: 4px; background: #1e293b; font-size: 0.72rem; font-weight: 600; }
    .empty { text-align: center; color: var(--muted); padding: 1.5rem; }
  </style>
</head>
<body>
  <header>
    <h1>Stacks Pulse APM</h1>
    <div class="header-meta">
      <span class="refresh-ctrl">Auto-refresh: ${refreshLinks}</span>
      <span class="ts">Snapshot: ${escapeHtml(snapshot.timestamp)} &middot; Bun ${escapeHtml(vitals.bunVersion)}</span>
    </div>
  </header>
  <main>
    <div class="cards">
      <div class="card">
        <div class="card-label">Memory (RSS / Heap)</div>
        <div class="card-value">${escapeHtml(vitals.rssMb)} MB</div>
        <div class="card-sub">Heap: ${escapeHtml(vitals.heapUsedMb)} / ${escapeHtml(vitals.heapTotalMb)} MB</div>
      </div>
      <div class="card">
        <div class="card-label">Uptime &amp; Load</div>
        <div class="card-value">${escapeHtml(vitals.uptimeSeconds)} s</div>
        <div class="card-sub">Load: ${escapeHtml(vitals.loadAvg.join(', '))}</div>
      </div>
      <div class="card">
        <div class="card-label">Cache Hit Rate</div>
        <div class="card-value">${escapeHtml(cachePct)}</div>
        <div class="card-sub">${escapeHtml(snapshot.cacheStats.hits)} hits / ${escapeHtml(snapshot.cacheStats.misses)} misses</div>
      </div>
      <div class="card">
        <div class="card-label">Queue Throughput</div>
        <div class="card-value">${escapeHtml(snapshot.queueStats.processed)} ok</div>
        <div class="card-sub">${escapeHtml(snapshot.queueStats.failed)} failed &middot; ${escapeHtml(snapshot.queueStats.released)} released &middot; avg ${escapeHtml(snapshot.queueStats.avgDurationMs)} ms</div>
      </div>
      <div class="card">
        <div class="card-label">Exceptions</div>
        <div class="card-value">${escapeHtml(snapshot.totals.exceptions)}</div>
        <div class="card-sub">${escapeHtml(snapshot.exceptions.length)} distinct signatures</div>
      </div>
    </div>

    <div class="grid-2">
      <section>
        <h2>Slow Requests (&ge; ${escapeHtml(snapshot.thresholds.slowRequestMs)} ms)</h2>
        <table><thead><tr><th>Method</th><th>Path</th><th>Status</th><th class="num">Duration</th></tr></thead><tbody>${tableRows(slowReqRows, 4, 'No slow requests recorded.')}</tbody></table>
      </section>
      <section>
        <h2>Slow Queries (&ge; ${escapeHtml(snapshot.thresholds.slowQueryMs)} ms)</h2>
        <table><thead><tr><th>SQL</th><th>Connection</th><th class="num">Duration</th></tr></thead><tbody>${tableRows(slowQueryRows, 3, 'No slow queries recorded.')}</tbody></table>
      </section>
      <section>
        <h2>Slow Outbound HTTP (&ge; ${escapeHtml(snapshot.thresholds.slowOutboundMs)} ms)</h2>
        <table><thead><tr><th>Method</th><th>URL</th><th>Status</th><th class="num">Duration</th></tr></thead><tbody>${tableRows(slowOutRows, 4, 'No slow outbound HTTP calls recorded.')}</tbody></table>
      </section>
      <section>
        <h2>Slow Jobs (&ge; ${escapeHtml(snapshot.thresholds.slowJobMs)} ms)</h2>
        <table><thead><tr><th>Job</th><th>Queue</th><th>Status</th><th class="num">Duration</th></tr></thead><tbody>${tableRows(slowJobRows, 4, 'No slow jobs recorded.')}</tbody></table>
      </section>
      <section>
        <h2>Exceptions</h2>
        <table><thead><tr><th>Type</th><th>Message</th><th class="num">Count</th></tr></thead><tbody>${tableRows(exceptionRows, 3, 'No exceptions recorded.')}</tbody></table>
      </section>
      <section>
        <h2>Top Active Users</h2>
        <table><thead><tr><th>User</th><th class="num">Requests</th><th>Last Seen</th></tr></thead><tbody>${tableRows(userRows, 3, 'No user activity recorded.')}</tbody></table>
      </section>
    </div>
  </main>
</body>
</html>`
}
