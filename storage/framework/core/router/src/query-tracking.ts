import type { EnhancedRequest } from '@stacksjs/bun-router'
import { AsyncLocalStorage } from 'node:async_hooks'
import process from 'node:process'
import { getCurrentRequest } from './request-context'

const MAX_QUERIES = 50
const DEFAULT_N1_THRESHOLD = 5

export type N1DetectionMode = 'warn' | 'throw' | 'off'

export interface N1Violation {
  shape: string
  count: number
  threshold: number
  query: string
  connection?: string
  callerFrame?: string
}

export interface N1DetectionConfig {
  /** Number of repeated identical read-query shapes allowed before triggering (default: `config.database?.n1Threshold ?? 5`). */
  threshold?: number
  /** Reaction to an N+1 violation: `'warn'` (default), `'throw'`, or `'off'`. */
  mode?: N1DetectionMode
  /** Capture a concise caller stack frame when a violation fires (default: `false`). */
  includeStack?: boolean
  /** Optional synchronous callback invoked on each N+1 violation. */
  onViolation?: (violation: N1Violation) => void
}

export interface ResolvedN1DetectionConfig {
  threshold: number
  mode: N1DetectionMode
  includeStack: boolean
  onViolation?: (violation: N1Violation) => void
}

/**
 * Thrown when N+1 detection is running in `'throw'` mode and a read query
 * shape executes more than `threshold` times in a single request or
 * `runWithQueryTracking` scope.
 */
export class NPlusOneQueryError extends Error {
  readonly shape: string
  readonly count: number
  readonly threshold: number
  readonly query: string
  readonly connection?: string
  readonly callerFrame?: string

  constructor(violation: N1Violation) {
    const stackLine = violation.callerFrame ? `\n  at ${violation.callerFrame}` : ''
    super(
      `[orm] N+1 query detected - query shape ran ${violation.count}× (threshold: ${violation.threshold}):\n  ${violation.shape}${stackLine}\n  Hint: load related rows with .with('relation') or eager-load via includes() before iterating.`,
    )
    this.name = 'NPlusOneQueryError'
    this.shape = violation.shape
    this.count = violation.count
    this.threshold = violation.threshold
    this.query = violation.query
    this.connection = violation.connection
    this.callerFrame = violation.callerFrame
  }
}

interface QueryTrack {
  buffer: Array<{ query: string, time?: number, connection?: string } | null>
  writeIndex: number
  count: number
  shapeCounts: Map<string, number>
  n1Warned: Set<string>
}

interface ScopedQueryTrack {
  track: QueryTrack
  options?: N1DetectionConfig
}

function newQueryTrack(): QueryTrack {
  return {
    buffer: new Array(MAX_QUERIES).fill(null),
    writeIndex: 0,
    count: 0,
    shapeCounts: new Map<string, number>(),
    n1Warned: new Set<string>(),
  }
}

const REQUEST_QUERY_TRACK_KEY = Symbol.for('stacks.queryTracking')
const QUERY_TRACKING_ALS_KEY = Symbol.for('stacks.queryTracking.als')

function getQueryTrackingAls(): AsyncLocalStorage<ScopedQueryTrack> {
  const g = globalThis as Record<symbol, unknown>
  let als = g[QUERY_TRACKING_ALS_KEY] as AsyncLocalStorage<ScopedQueryTrack> | undefined

  if (!als) {
    als = new AsyncLocalStorage<ScopedQueryTrack>()
    g[QUERY_TRACKING_ALS_KEY] = als
  }

  return als
}

let fallbackTrack: QueryTrack | undefined
let globalN1Config: N1DetectionConfig = {}
let cachedConfigRuntime: { config?: { database?: { n1Threshold?: unknown } } } | null | undefined

function readConfigThreshold(): number | undefined {
  if (cachedConfigRuntime === undefined) {
    try {
      // Lazy require avoids pulling `@stacksjs/config` into router cold-start graph;
      // cache the module ref so we never re-run require() on every SQL query.
      // eslint-disable-next-line ts/no-require-imports
      cachedConfigRuntime = require('@stacksjs/config/runtime') as { config?: { database?: { n1Threshold?: unknown } } }
    }
    catch {
      // Config runtime unavailable in isolated unit tests — fall back to default.
      cachedConfigRuntime = null
    }
  }

  const raw = cachedConfigRuntime?.config?.database?.n1Threshold
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1)
    return Math.floor(raw)

  return undefined
}

function resolveN1Config(scopeOptions?: N1DetectionConfig): ResolvedN1DetectionConfig {
  const rawThreshold = scopeOptions?.threshold ?? globalN1Config.threshold ?? readConfigThreshold() ?? DEFAULT_N1_THRESHOLD
  const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 1
    ? Math.floor(rawThreshold)
    : DEFAULT_N1_THRESHOLD
  const mode: N1DetectionMode = scopeOptions?.mode ?? globalN1Config.mode ?? 'warn'
  const includeStack = scopeOptions?.includeStack ?? globalN1Config.includeStack ?? false
  const onViolation = scopeOptions?.onViolation ?? globalN1Config.onViolation
  return { threshold, mode, includeStack, onViolation }
}

/**
 * Configure global N+1 query detection defaults.
 */
export function configureN1Detection(options: N1DetectionConfig): void {
  globalN1Config = {
    ...globalN1Config,
    ...options,
  }
}

/**
 * Reset N+1 detection configuration back to defaults (`config.database?.n1Threshold ?? 5`, mode `'warn'`).
 */
export function resetN1DetectionConfig(): void {
  globalN1Config = {}
}

/**
 * Inspect the currently effective N+1 detection configuration.
 */
export function getN1DetectionConfig(): ResolvedN1DetectionConfig {
  return resolveN1Config()
}

/**
 * Execute `fn` within an isolated `AsyncLocalStorage` query-tracking scope.
 *
 * Gives queue jobs, CLI commands, and tests isolated N+1 tracking without
 * requiring an HTTP request context or polluting the process-wide fallback buffer.
 */
export function runWithQueryTracking<T>(fn: () => T, opts?: N1DetectionConfig): T {
  const scoped: ScopedQueryTrack = {
    track: newQueryTrack(),
    options: opts,
  }
  return getQueryTrackingAls().run(scoped, fn)
}

function getRequestTrack(req: EnhancedRequest & { [k: symbol]: unknown }): QueryTrack {
  let track = req[REQUEST_QUERY_TRACK_KEY] as QueryTrack | undefined

  if (!track) {
    track = newQueryTrack()
    ;(req as Record<symbol, unknown>)[REQUEST_QUERY_TRACK_KEY] = track
  }

  return track
}

function getActiveScope(): { track: QueryTrack, active: boolean, options?: N1DetectionConfig, explicitScope: boolean } {
  const scoped = getQueryTrackingAls().getStore()
  if (scoped)
    return { track: scoped.track, active: true, options: scoped.options, explicitScope: true }

  const req = getCurrentRequest() as (EnhancedRequest & { [k: symbol]: unknown }) | undefined
  if (req)
    return { track: getRequestTrack(req), active: true, explicitScope: false }

  return { track: fallbackTrack ??= newQueryTrack(), active: false, explicitScope: false }
}

let cachedDebugAppEnv: string | undefined
let cachedDebugNodeEnv: string | undefined
let cachedDebugAllowed = false
let cachedDebugInitialized = false

export function isDebugAllowed(): boolean {
  const rawAppEnv = process.env.APP_ENV
  const rawNodeEnv = process.env.NODE_ENV
  if (cachedDebugInitialized && rawAppEnv === cachedDebugAppEnv && rawNodeEnv === cachedDebugNodeEnv)
    return cachedDebugAllowed

  const appEnv = (rawAppEnv ?? '').toLowerCase()
  const allowed = appEnv === 'development' || (!appEnv && rawNodeEnv === 'development')
  cachedDebugAppEnv = rawAppEnv
  cachedDebugNodeEnv = rawNodeEnv
  cachedDebugAllowed = allowed
  cachedDebugInitialized = true
  return allowed
}

function isAsciiOrUnicodeWhitespace(str: string, index: number): boolean {
  const code = str.charCodeAt(index)
  if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11)
    return true

  return code > 127 && /\s/.test(str[index]!)
}

/**
 * Strip leading whitespace and SQL comments (`/* ... *\/` and `-- ...`) in
 * linear O(n) time without backtracking regex quantifiers.
 */
function stripLeadingSqlComments(query: string): string {
  let i = 0
  const len = query.length

  while (i < len) {
    while (i < len && isAsciiOrUnicodeWhitespace(query, i))
      i++

    if (i + 1 < len && query[i] === '/' && query[i + 1] === '*') {
      const end = query.indexOf('*/', i + 2)
      if (end === -1)
        return ''

      i = end + 2
      continue
    }

    if (i + 1 < len && query[i] === '-' && query[i + 1] === '-') {
      i += 2
      while (i < len && query[i] !== '\n' && query[i] !== '\r')
        i++
      if (i < len && query[i] === '\r')
        i++
      if (i < len && query[i] === '\n')
        i++
      continue
    }
    break
  }

  return query.slice(i)
}

/**
 * True when a SQL statement is a read query (`SELECT` or `WITH` CTE).
 * Write loops (`INSERT` / `UPDATE` / `DELETE`) and `EXPLAIN` queries are
 * excluded from N+1 detection to prevent false positives on legitimate batch writes.
 */
function isReadQuery(query: string): boolean {
  const stripped = stripLeadingSqlComments(query)
  return /^(?:SELECT|WITH)\b/i.test(stripped)
}

function normalizeQueryShape(query: string): string {
  return query
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/"(?:[^"]|"")*"/g, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/IN\s*\([^)]*\)/gi, 'IN (?)')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
}

function captureCallerFrame(): string | undefined {
  // eslint-disable-next-line unicorn/error-message
  const stack = new Error().stack
  if (!stack)
    return undefined

  for (const rawLine of stack.split('\n').slice(1)) {
    const line = rawLine.trim()
    if (!line)
      continue
    if (line.includes('query-tracking.ts') || line.includes('query-tracking.js'))
      continue

    return line.replace(/^at\s+/, '')
  }

  return undefined
}

export function trackQuery(query: string, time?: number, connection?: string): void {
  const { track, active, options, explicitScope } = getActiveScope()
  track.buffer[track.writeIndex] = { query, time, connection }
  track.writeIndex = (track.writeIndex + 1) % MAX_QUERIES
  if (track.count < MAX_QUERIES) track.count++

  // N+1 detection only runs inside an HTTP request or an explicit
  // `runWithQueryTracking` scope. Outside both, the fallback track lives for
  // the whole process and only retains recent queries for error pages.
  if (!active) return

  // Fast-path early return in production BEFORE resolving config/thresholds:
  // implicit HTTP scopes with default warn mode and no custom listener pay zero cost.
  const effectiveMode = options?.mode ?? globalN1Config.mode ?? 'warn'
  if (effectiveMode === 'off') return

  const effectiveOnViolation = options?.onViolation ?? globalN1Config.onViolation
  if (!explicitScope && effectiveMode === 'warn' && !effectiveOnViolation && !isDebugAllowed())
    return

  const resolved = resolveN1Config(options)
  if (resolved.mode === 'off') return

  if (!isReadQuery(query)) return

  const shape = normalizeQueryShape(query)
  if (shape.startsWith('EXPLAIN')) return

  const next = (track.shapeCounts.get(shape) ?? 0) + 1
  track.shapeCounts.set(shape, next)

  if (next === resolved.threshold + 1 && !track.n1Warned.has(shape)) {
    track.n1Warned.add(shape)
    const callerFrame = resolved.includeStack ? captureCallerFrame() : undefined
    const violation: N1Violation = {
      shape,
      count: next,
      threshold: resolved.threshold,
      query,
      connection,
      callerFrame,
    }

    resolved.onViolation?.(violation)

    if (resolved.mode === 'throw')
      throw new NPlusOneQueryError(violation)

    const stackLine = callerFrame ? `\n  at ${callerFrame}` : ''
    import('@stacksjs/logging').then(({ log }) => {
      log.warn(
        `[orm] Possible N+1 - query shape ran ${next}× in this request:\n  ${shape}${stackLine}\n  `
        + `Hint: load related rows with .with('relation') or eager-load via includes() before iterating.`,
      )
    }).catch(() => { /* logging unavailable - silently skip */ })
  }
}

const QUERY_TRACKER_KEY = Symbol.for('stacks.database.queryTracker')

export function registerQueryTracker(): void {
  ;(globalThis as Record<symbol, unknown>)[QUERY_TRACKER_KEY] = trackQuery
}

export function getRecentQueries(): Array<{ query: string, time?: number, connection?: string }> {
  const { track } = getActiveScope()
  if (track.count === 0) return []

  const result: Array<{ query: string, time?: number, connection?: string }> = []
  const start = track.count < MAX_QUERIES ? 0 : track.writeIndex

  for (let i = 0; i < track.count; i++) {
    const entry = track.buffer[(start + i) % MAX_QUERIES]
    if (entry) result.push(entry)
  }

  return result
}

export function getQueryShapeCounts(): ReadonlyMap<string, number> {
  return new Map(getActiveScope().track.shapeCounts)
}

export function clearTrackedQueries(): void {
  const scoped = getQueryTrackingAls().getStore()

  if (scoped) {
    scoped.track.buffer.fill(null)
    scoped.track.writeIndex = 0
    scoped.track.count = 0
    scoped.track.shapeCounts.clear()
    scoped.track.n1Warned.clear()
    return
  }

  const req = getCurrentRequest() as (EnhancedRequest & { [k: symbol]: unknown }) | undefined

  if (req) {
    if (req[REQUEST_QUERY_TRACK_KEY])
      delete (req as Record<symbol, unknown>)[REQUEST_QUERY_TRACK_KEY]
    return
  }

  fallbackTrack = undefined
}
