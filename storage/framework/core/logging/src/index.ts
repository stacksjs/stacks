/* eslint no-console: 0 */
import type { HttpMethod, LogContext, LogLevel, LogRecord, LogTransport } from '@stacksjs/types'
import type { Logger } from '@stacksjs/ts-logs'
import { Exceptions } from '@stacksjs/error-handling/exceptions'
import { captureError, flushErrorReporters } from '@stacksjs/error-handling/reporters'
import { AsyncLocalStorage } from 'node:async_hooks'
import process from 'node:process'
import type { ChannelLogger, LogChannelConfig } from './channels'
import {
  channel,
  clearChannels,
  clearSharedContext,
  createScopedDefaultLogger,
  deriveWithContext,
  deriveWithoutContext,
  emptyScope,
  flushChannels,
  flushTransports,
  getChannel,
  getSharedContext,
  hasChannel,
  listChannels,
  registerChannel,
  setAmbientContextResolver,
  shareContext,
  stack,
  unregisterChannel,
} from './channels'
import { keepDailyLogsFor, resolveRetentionDays } from './retention'
import type { LogProcessor, ScrubOptions, ScrubPattern } from './scrub'
import {
  addProcessor,
  addScrubKeys,
  clearProcessors,
  DEFAULT_SCRUB_KEYS,
  getProcessors,
  getScrubKeys,
  isScrubbingEnabled,
  isSensitiveKey,
  readScrubSettings,
  REDACTED_VALUE,
  resetScrubKeys,
  runProcessors,
  scrubRecord,
  scrubValue,
  setScrubbing,
  setScrubPathPrefixes,
} from './scrub'

import {
  forwardRecordToErrorReporters,
  markReportedRecord,
} from './transports'
import { consumeExpectedLog } from './testing'
import { currentTraceContext, flushTraces } from './tracing'

export {
  buildOtlpTracePayload,
  configureTracing,
  currentTraceContext,
  flushTraces,
  formatTraceparent,
  generateSpanId,
  generateTraceId,
  isTracingExporterEnabled,
  parseTraceparent,
  resetTracing,
  runWithTraceContext,
  TRACE_CONTEXT_STORAGE_KEY,
  withSpan,
} from './tracing'

export type {
  RecordedSpan,
  SpanAttributes,
  SpanAttributeValue,
  SpanEvent,
  SpanHandle,
  SpanKind,
  SpanStatusCode,
  TraceContext,
  TracingExporterConfig,
} from './tracing'

export { DEFAULT_LOG_RETENTION_DAYS, pruneDailyLogs } from './retention'
/**
 * Augmentation target for named log channels configured in `config/logging.ts`.
 * Populated via `storage/framework/types/registries.d.ts` with zero codegen.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface LogChannels {}

/** Narrowed union of configured log channel names, or `string` when unaugmented. */
export type LogChannelName = keyof LogChannels extends never
  ? string
  : keyof LogChannels & string

export {
  channel,
  clearChannels,
  clearSharedContext,
  getChannel,
  getSharedContext,
  hasChannel,
  listChannels,
  registerChannel,
  shareContext,
  stack,
  unregisterChannel,
} from './channels'
export type { ChannelLogFormat, ChannelLogger, LogChannelConfig } from './channels'
export {
  addProcessor,
  addScrubKeys,
  clearProcessors,
  DEFAULT_SCRUB_KEYS,
  getProcessors,
  getScrubKeys,
  isScrubbingEnabled,
  isSensitiveKey,
  readScrubSettings,
  REDACTED_VALUE,
  resetScrubKeys,
  runProcessors,
  scrubRecord,
  scrubValue,
  setScrubbing,
} from './scrub'
export type { LogProcessor, ScrubOptions, ScrubPattern, ScrubSettings } from './scrub'
// The fields models register: every attribute declared `encrypted: true` (#3612).
export { addScrubFields, clearScrubFields, getScrubFields, isScrubField } from './sensitive-fields'
export {
  createBugHqTransport,
  createDiscordTransport,
  createSlackTransport,
  createWebhookTransport,
} from './transports'
export type {
  AlertFetch,
  BugHqTransportOptions,
  DiscordTransportOptions,
  SlackTransportOptions,
  WebhookTransportOptions,
} from './transports'

const EXIT_CODE_SUCCESS = 0
const EXIT_CODE_FATAL_ERROR = 1

// Lazy logger initialization to avoid circular dependency with path
let _logger: Logger | null = null
let _loggerInitPromise: Promise<void> | null = null

// In-flight async writes (stacksjs/stacks#1934). The fire-and-forget
// `log.struct.*` helpers used to `void` their promise, so a write
// kicked off right before shutdown could be lost — and `log.flush()`
// had no way to see it. Track every async write here so `flush()` can
// drain them, and register a `beforeExit` flush so a natural shutdown
// doesn't truncate buffered output.
const pendingWrites = new Set<Promise<unknown>>()

function track<T>(p: Promise<T>): Promise<T> {
  // `log` is a shared singleton that tests and apps replace or spy on, often
  // with a function that returns nothing. A write that is not a promise has
  // nothing to drain, and `report()` - the error path - must not throw on it.
  if (!p || typeof (p as { then?: unknown }).then !== 'function')
    return Promise.resolve(p)

  pendingWrites.add(p)
  // Always detach on settle so the set doesn't grow unbounded.
  p.finally(() => pendingWrites.delete(p)).catch(() => {})
  return p
}

let _flushOnExitRegistered = false

function registerFlushOnExit(): void {
  if (_flushOnExitRegistered) return

  _flushOnExitRegistered = true
  // `beforeExit` fires when the event loop empties (a natural exit),
  // and unlike `process.exit()` it can run async work. We drain there.
  // An explicit `process.exit` skips `beforeExit`: the console line is
  // covered by `writeLine` and its `exit` listener below, while transports
  // and the log file still need `await log.flush()` (or `log.exit`).
  //
  // `once`, not `on`. A `beforeExit` listener that schedules real
  // event-loop work gets `beforeExit` emitted AGAIN when the loop next
  // empties, and `flush()` schedules exactly that the moment a transport
  // or an error reporter does I/O: a file write, or the POST that LogHQ
  // and BugHQ make. With `on` the two never settle, so every process
  // that reaches a natural exit spins on the handler instead of exiting,
  // and `buddy typecheck` stayed alive indefinitely with its work long
  // since done (stacksjs/stacks#2868). Draining once is the entire
  // intent; re-arming was never part of it.
  process.once('beforeExit', () => {
    void log.flush()
  })
}

// --- Console writes that survive `process.exit` (stacksjs/stacks#3585) ------
//
// `log.info('x'); process.exit(1)` is how most commands end, and it printed
// nothing. Every method awaited the logger before writing, so the console
// line was always at least a microtask away, and `process.exit` runs before
// any microtask. On the first call it was further still: building the logger
// reads `config/logging.ts` and imports clarity.
//
// Two halves close it. Once the logger exists, a method calls it without an
// `await` in front, and clarity writes the console line synchronously before
// its own first `await` (only the file write stays async). Before the logger
// exists, the line is held here, and a synchronous `exit` listener prints
// whatever is still held, so a process that exits during initialization
// still shows what it logged.

interface UnwrittenLine {
  level: LogLevel
  message: string
}

/** Lines accepted for the console but not yet handed to the logger, in call order. */
const unwrittenLines = new Set<UnwrittenLine>()

let _syncFlushOnExitRegistered = false

function registerSyncFlushOnExit(): void {
  if (_syncFlushOnExitRegistered) return

  _syncFlushOnExitRegistered = true
  // `exit` listeners must be synchronous: the process ends as they return.
  process.on('exit', writeUnwrittenLinesSync)
}

/**
 * Print every held line to stderr, synchronously. clarity prints every level
 * to stderr, so this keeps them on the stream they would have reached.
 */
function writeUnwrittenLinesSync(): void {
  if (unwrittenLines.size === 0) return

  const json = parseLogFormat(process.env.LOG_FORMAT) === 'json'
  const lines = [...unwrittenLines].map(({ level, message }) => json
    ? safeJsonStringify({ timestamp: new Date().toISOString(), level, message })
    : `${level === 'error' ? 'ERROR: ' : level === 'warning' ? 'WARN: ' : ''}${message}`)
  unwrittenLines.clear()
  // `console.error`, not `fs.writeSync(2, ...)`. Once anything has touched
  // `process.stderr`, Bun makes a piped stderr nonblocking, and `writeSync`
  // on it stops at the pipe buffer (64 KiB), dropping the rest. Bun's console
  // writer finishes the write before the process ends, even from `exit`.
  console.error(lines.join('\n'))
}

/**
 * Hand `message` to the logger, synchronously when it already exists.
 *
 * `write` must call the logger without awaiting anything first, so the
 * console line lands before this returns. Lines held during initialization
 * are written in order before any later line, so the ready-logger fast path
 * waits until the hold is empty.
 */
function writeLine(level: LogLevel, message: string, write: (logger: Logger) => Promise<void>): Promise<void> {
  if (_logger && unwrittenLines.size === 0)
    return write(_logger)

  const line: UnwrittenLine = { level, message }
  unwrittenLines.add(line)
  registerSyncFlushOnExit()
  return getLogger().then((logger) => {
    // Already printed by the exit listener: writing it again would double it.
    if (!unwrittenLines.delete(line)) return

    return write(logger)
  })
}

// --- Transports -------------------------------------------------------------
//
// Everything the framework logs also goes to any registered transport, so a
// log service, an OTel exporter, or a test sink can see the stream without the
// application rewriting a single call site.
//
// Transports receive the record BEFORE formatting collapses it: `args` still
// holds the real `Error` and the real context object. That is the whole point
// of the seam. A formatter would only ever see the string.

const _transports: LogTransport[] = []

/** Transports that have thrown. Reported once each, then left alone. */
const _brokenTransports = new Set<string>()

/** Bounded pre-config record buffer so boot-time logs reach transports declared in `config/logging.ts`. */
const MAX_PRE_CONFIG_RECORDS = 200
interface BufferedLogEntry {
  level: LogLevel
  message: string
  args: unknown[]
  context: LogContext | undefined
  timestamp: string
  fromReport: boolean
  reportedToErrorReporters: boolean
  deliveredTo: Set<LogTransport>
}
let _configSettled = false
let _reportErrors = false
let _insideReport = 0
const _preConfigBuffer: BufferedLogEntry[] = []

/**
 * Enable or disable forwarding `log.error(...)` calls carrying an `Error` to
 * the configured error reporters (stacksjs/stacks#3728).
 */
export function setReportErrors(enabled: boolean): void {
  _reportErrors = enabled
}

/** Whether `log.error(...)` forwarding to error reporters is currently enabled. */
export function isReportErrorsEnabled(): boolean {
  return _reportErrors
}

/**
 * Severity ranking for a transport's own `level` filter.
 *
 * `success` ranks with `info` deliberately: it is an outcome, not a severity,
 * and a transport asking for `warning` and above does not want it.
 */
const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  success: 1,
  warning: 2,
  error: 3,
}

/**
 * Whether a record at `level` is below the level in force right now.
 *
 * Resolved per call rather than snapshotted, because `LOG_LEVEL` is routinely
 * set from inside the process - a `buddy` subcommand applying `--quiet`, a
 * test pinning a level - after the logger was built.
 */
export function suppressedAtCurrentLevel(level: LogLevel): boolean {
  return LEVEL_RANK[level] < LEVEL_RANK[currentLevel()]
}

function addTransport(candidate: unknown): (() => void) | null {
  const t = candidate as LogTransport | undefined

  if (!t || typeof t !== 'object' || typeof t.log !== 'function') {
    process.stderr.write('[logging] Ignoring a transport without a log() function.\n')
    return null
  }

  if (typeof t.name !== 'string' || !t.name) {
    process.stderr.write('[logging] Ignoring a transport without a name.\n')
    return null
  }

  _transports.push(t)
  return () => {
    const at = _transports.indexOf(t)
    if (at !== -1) _transports.splice(at, 1)
  }
}

/**
 * Attach a transport at runtime, and get back a function that detaches it.
 *
 * The alternative to declaring one in `config/logging.ts`, for a package that
 * has to attach without the application editing its config. Registering also
 * initializes the logger, so a transport attached at boot starts receiving
 * `debug` records immediately rather than waiting for the first console-visible
 * line to build the config.
 */
export function registerTransport(transport: LogTransport): () => void {
  const detach = addTransport(transport)
  if (!detach) return () => {}

  void initLogger()
  return detach
}

/** The transports currently attached. A copy, so callers cannot mutate the list. */
export function transports(): readonly LogTransport[] {
  return [..._transports]
}

/**
 * Hand one record to every transport that wants it.
 *
 * Synchronous and total: a transport that throws is contained and reported
 * once, because the logger is frequently the thing reporting a failure and it
 * must not become a second one. Cheap when nothing is attached, which is the
 * common case and the reason for the length check at every call site.
 */
function deliverToTransports(
  entry: Omit<BufferedLogEntry, 'deliveredTo'>,
  targets: readonly LogTransport[],
): void {
  if (targets.length === 0) return

  let record: LogRecord

  try {
    const rawRecord: LogRecord = {
      level: entry.level,
      message: entry.message,
      args: entry.args,
      context: entry.context,
      timestamp: entry.timestamp,
    }
    const processed = runProcessors(rawRecord)
    if (!processed)
      return

    record = scrubRecord(processed)
    if (entry.fromReport)
      markReportedRecord(record)
  }
  catch {
    // Building the record must never take a log call down with it.
    return
  }

  for (const transport of targets) {
    if (transport.level && LEVEL_RANK[record.level] < LEVEL_RANK[transport.level])
      continue

    try {
      transport.log(record)
    }
    catch (err) {
      if (!_brokenTransports.has(transport.name)) {
        _brokenTransports.add(transport.name)
        const reason = err instanceof Error ? err.message : String(err)
        process.stderr.write(`[logging] Transport "${transport.name}" threw: ${reason}. Further throws from it are silent.\n`)
      }
    }
  }
}

function reportEntryToErrorReporters(entry: Omit<BufferedLogEntry, 'deliveredTo'>): void {
  try {
    const rawRecord: LogRecord = {
      level: entry.level,
      message: entry.message,
      args: entry.args,
      context: entry.context,
      timestamp: entry.timestamp,
    }
    const processed = runProcessors(rawRecord)
    if (!processed)
      return

    forwardRecordToErrorReporters(processed)
  }
  catch {
    // Reporting a logged error must never take the log call down with it.
  }
}

function dispatch(
  level: LogLevel,
  message: string,
  args: unknown[],
  contextOverride?: { value: LogContext | undefined },
  options?: { skipErrorReport?: boolean },
): void {
  const fromReport = _insideReport > 0 || options?.skipErrorReport === true
  const shouldReport = _reportErrors && level === 'error' && !fromReport
  const shouldBuffer = !_configSettled
  if (_transports.length === 0 && !shouldReport && !shouldBuffer) return

  const context = contextOverride ? contextOverride.value : getLogContext()
  const timestamp = new Date().toISOString()
  const entry: BufferedLogEntry = {
    level,
    message,
    args,
    context,
    timestamp,
    fromReport,
    reportedToErrorReporters: false,
    deliveredTo: new Set(_transports),
  }

  if (shouldReport) {
    reportEntryToErrorReporters(entry)
    entry.reportedToErrorReporters = true
  }

  if (shouldBuffer) {
    if (_preConfigBuffer.length >= MAX_PRE_CONFIG_RECORDS)
      _preConfigBuffer.shift()
    _preConfigBuffer.push(entry)
  }

  if (_transports.length > 0)
    deliverToTransports(entry, _transports)
}

// Request context propagation for structured logging, and the transport
// contract. Both are declared in `@stacksjs/types` so `config/logging.ts` can
// reference them without importing this package, which would be a cycle. They
// are re-exported here because this is where consumers already import them
// from.
export type { LogContext, LogLevel, LogRecord, LogTransport } from '@stacksjs/types'

export type LogFormat = 'json' | 'text'

const VALID_LEVELS: ReadonlySet<string> = new Set<LogLevel>(['debug', 'info', 'success', 'warning', 'error'])

/**
 * Parse + validate `LOG_LEVEL` (stacksjs/stacks#1932). Previously the
 * env value was cast `as any` straight into the logger, so a typo
 * (`LOG_LEVEL=infoo`) silently produced undefined behavior. Now an
 * unknown value warns once and falls back. Accepts `warn` as an alias
 * for clarity's `warning`.
 */
export function parseLogLevel<L extends LogLevel>(raw: L, fallback?: LogLevel): L
export function parseLogLevel(raw: 'warn', fallback?: LogLevel): 'warning'
export function parseLogLevel(raw: string | undefined, fallback?: LogLevel): LogLevel

export function parseLogLevel(raw: string | undefined, fallback: LogLevel = 'info'): LogLevel {
  if (!raw) return fallback

  const v = raw.toLowerCase()
  if (v === 'warn') return 'warning'
  if (VALID_LEVELS.has(v)) return v as LogLevel

  process.stderr.write(`[logging] Ignoring invalid LOG_LEVEL="${raw}" (expected: ${[...VALID_LEVELS].join(', ')}); using "${fallback}".\n`)
  return fallback
}

/** `level` from `config/logging.ts`, once it has loaded. Set by the config refresh. */
let _configLevel: LogLevel | undefined

/** Memo for the env level, so an invalid `LOG_LEVEL` warns once and not per call. */
let _envLevelRaw: string | undefined
let _envLevelParsed: LogLevel | undefined

/**
 * The level in force right now, at the same precedence the logger itself was
 * built with: **env var > config file > default**.
 *
 * Exists because the synchronous fast paths need an answer without awaiting
 * the logger, and the env var is the only part of that answer available
 * synchronously. The config half arrives later and is filled in by the
 * refresh; until then this reports what the logger is actually doing.
 *
 * Env is re-read per call rather than snapshotted: `LOG_LEVEL` is routinely
 * set from inside a process (tests, `buddy` subcommands) after this module has
 * loaded, and a snapshot would ignore it.
 */
export function currentLevel(): LogLevel {
  const raw = process.env.LOG_LEVEL

  if (raw) {
    if (raw !== _envLevelRaw) {
      _envLevelRaw = raw
      _envLevelParsed = parseLogLevel(raw)
    }

    return _envLevelParsed!
  }

  return _configLevel ?? 'info'
}

/** Parse + validate `LOG_FORMAT`; defaults to json in prod, text in dev. */
export function parseLogFormat(raw: 'json'): 'json'
export function parseLogFormat(raw: 'text'): 'text'
export function parseLogFormat(raw: string | undefined): LogFormat

export function parseLogFormat(raw: string | undefined): LogFormat {
  if (raw === 'json' || raw === 'text') return raw

  if (raw)
    process.stderr.write(`[logging] Ignoring invalid LOG_FORMAT="${raw}" (expected "json" or "text").\n`)
  return process.env.NODE_ENV === 'production' ? 'json' : 'text'
}

export interface ResolvedLogSettings {
  level: LogLevel
  format: LogFormat
  writeToFile: boolean
}

/**
 * Resolve the effective logger settings with precedence
 * **env var > config file > default** (stacksjs/stacks#1935). Pure +
 * exported so the precedence is unit-testable without booting the
 * singleton logger.
 */
export function resolveLogSettings(input: {
  envLevel?: string
  envFormat?: string
  /** `LOG_TO_FILE`: `true` or `false`. A packaged app sets `false`, having no project folder to log into. */
  envWriteToFile?: string
  // eslint-disable-next-line ts/no-empty-object-type
  cfgLevel?: LogLevel | (string & {})
  // eslint-disable-next-line ts/no-empty-object-type
  cfgFormat?: LogFormat | (string & {})
  cfgWriteToFile?: boolean
  isProduction?: boolean
}): ResolvedLogSettings {

  const level: LogLevel = input.envLevel
    ? parseLogLevel(input.envLevel)
    : (input.cfgLevel ? parseLogLevel(input.cfgLevel) : 'info')

  const cfgFormat: string | undefined = input.cfgFormat
  const format: LogFormat = input.envFormat
    ? parseLogFormat(input.envFormat)
    : (cfgFormat === 'json' || cfgFormat === 'text'
        ? cfgFormat
        : (input.isProduction ? 'json' : 'text'))

  const envWriteToFile = input.envWriteToFile === 'true' ? true : input.envWriteToFile === 'false' ? false : undefined

  return { level, format, writeToFile: envWriteToFile ?? input.cfgWriteToFile ?? true }
}

/**
 * Normalize any thrown value into a stable, serializable shape
 * (stacksjs/stacks#1932). `JSON.stringify(new Error())` yields `{}`,
 * dropping the stack/message — so historically `log.error('x', err)`
 * lost the error entirely. This walks `.cause` (bounded) and always
 * captures name/message/stack.
 */
export interface NormalizedError {
  name: string
  message: string
  stack?: string
  cause?: NormalizedError
}

export function normalizeError(err: unknown, depth = 0): NormalizedError {
  if (depth > 8)
    return { name: 'Error', message: '[cause chain truncated]' }

  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message,
      stack: err.stack,
      cause: err.cause != null ? normalizeError(err.cause, depth + 1) : undefined,
    }
  }

  if (typeof err === 'string')
    return { name: 'Error', message: err }
  if (err == null)
    return { name: 'Error', message: String(err) }

  try {
    // Walk the object first so embedded Errors survive — a bare
    // `JSON.stringify` would erase them to `{}` (stacksjs/stacks#1956).
    // This is the path `log.error(msg, contextObject)` and the
    // `log.struct` error-level emits land on.
    return { name: 'Error', message: safeJsonStringify(normalizeContextValue(err)) }
  }
  catch {
    return { name: 'Error', message: String(err) }
  }
}

/** Render a normalized error (+ its cause chain) to a printable string. */
export function renderNormalizedError(n: NormalizedError): string {
  let out = n.stack || `${n.name}: ${n.message}`
  let cause = n.cause

  while (cause) {
    out += `\n  caused by: ${cause.stack || `${cause.name}: ${cause.message}`}`
    cause = cause.cause
  }

  return out
}

/**
 * Normalize context values so embedded `Error`s survive JSON
 * serialization (stacksjs/stacks#1956). `JSON.stringify(new Error())`
 * yields `{}` (message/stack are non-enumerable), so any Error placed
 * in a context object — `log.warn('…', { error: err })` — was silently
 * erased from the log line. Walks plain objects and arrays (bounded)
 * and converts each Error via {@link normalizeError}; everything else
 * passes through untouched.
 */
function normalizeContextValue(value: unknown, depth = 0): unknown {
  if (value instanceof Error)
    return normalizeError(value)
  if (depth >= 4 || value === null || typeof value !== 'object')
    return value
  if (Array.isArray(value))
    return value.map(v => normalizeContextValue(v, depth + 1))

  // Only walk plain objects — class instances (Date, Map, …) keep
  // their existing JSON.stringify behavior.
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null)
    return value

  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>))
    out[k] = normalizeContextValue(v, depth + 1)
  return out
}

/** Apply {@link normalizeContextValue} to a structured log context. */
export function normalizeContext(ctx: LogContext): LogContext {
  return normalizeContextValue(ctx) as LogContext
}

const logContextStorage = new AsyncLocalStorage<LogContext>()

/**
 * Run a function with an attached log context (e.g., request ID).
 * Use in HTTP middleware to propagate context through the request lifecycle.
 */
export function withLogContext<T>(context: LogContext, fn: () => T): T {
  return logContextStorage.run(context, fn)
}

/**
 * Get the current log context (if any), with the active trace id folded in.
 *
 * The trace is read from the router's own AsyncLocalStorage through the
 * process-global symbol it publishes, rather than by importing
 * `@stacksjs/router` - which would be a cycle, since the router imports this.
 * That symbol is already a deliberate cross-copy contract (see
 * `request-context.ts`), so reading it here is using the seam rather than
 * reaching around one.
 *
 * Why it belongs here at all: a log line without a request id is a log line
 * nobody can join to anything. The id follows a request into its jobs now, and
 * the only place that becomes *useful* is the log.
 *
 * An explicit context wins, so a caller who sets `trace_id` deliberately - a
 * migration script correlating to a deploy, say - is not overwritten by an
 * ambient one.
 */
export function getLogContext(): LogContext | undefined {
  const shared = getSharedContext()
  const appCtx = activeAppContext()
  const store = logContextStorage.getStore()
  const w3c = currentTraceContext()
  const trace = activeTraceId()

  if (!shared && !appCtx && !store && !trace && !w3c)
    return undefined

  const effectiveTraceId = w3c?.traceId ?? trace
  return {
    ...(effectiveTraceId ? { trace_id: effectiveTraceId } : {}),
    ...(w3c ? { traceId: w3c.traceId, spanId: w3c.spanId } : {}),
    ...shared,
    ...appCtx,
    ...store,
  }
}

setAmbientContextResolver(() => getLogContext())

/**
 * Visible (non-hidden) keys from the unified `@stacksjs/utils` `Context`
 * facade, read through its process-global symbols to avoid a circular
 * dependency between `@stacksjs/logging` and `@stacksjs/utils`.
 *
 * Hidden keys (`store.hidden`) are deliberately never read here so secrets
 * carried for downstream services/jobs cannot leak into logs.
 */
function activeAppContext(): Record<string, unknown> | undefined {
  try {
    const g = globalThis as Record<symbol, unknown>
    const storage = g[Symbol.for('stacks.utils.contextStorage')] as
      | { getStore: () => { data?: Record<string, unknown> } | undefined }
      | undefined
    const scoped = storage?.getStore?.()
    const data = scoped
      ? scoped.data
      : (g[Symbol.for('stacks.utils.contextFallback')] as { data?: Record<string, unknown> } | undefined)?.data

    if (!data || typeof data !== 'object')
      return undefined

    const keys = Object.keys(data)
    if (keys.length === 0)
      return undefined

    return { ...data }
  }
  catch {
    return undefined
  }
}

/**
 * The router's active trace id, if this process has a router and a request.
 *
 * Defensive to the point of paranoia on purpose: this runs inside the logger,
 * and a logger that throws while reporting a failure turns one problem into a
 * silent one.
 */
function activeTraceId(): string | undefined {
  try {
    const storage = (globalThis as Record<symbol, unknown>)[Symbol.for('stacks.router.traceStorage')] as
      | { getStore: () => string | undefined }
      | undefined

    const explicit = storage?.getStore?.()
    if (explicit)
      return explicit

    const requests = (globalThis as Record<symbol, unknown>)[Symbol.for('stacks.router.requestStorage')] as
      | { getStore: () => { _requestId?: string } | undefined }
      | undefined

    return requests?.getStore?.()?._requestId
  }
  catch {
    return undefined
  }
}

// --- Reading `config/logging.ts` --------------------------------------------
//
// `@stacksjs/config` loads the project's `config/*.ts` files asynchronously and
// signals completion with `overridesReady`, so anything this package reads
// during its own lazy init can predate them. That used to be permanent:
// the init was memoized behind `if (_logger) return`, transports were
// registered only inside it, and so whichever code logged first decided
// whether `config/logging.ts` counted at all. `LOG_LEVEL=debug` made losing
// that race routine rather than rare, because it makes boot-time `log.debug()`
// calls actually fire - so turning on debug logging to investigate a problem
// switched off the transports you would have read it in
// (stacksjs/stacks#2397).
//
// The fix is to revisit, not to wait. Waiting is not open to us: a
// `config/*.ts` file that logs while it is being evaluated would deadlock
// against its own load if the log call awaited `overridesReady`, and config
// files routinely import framework packages that log.

/** The shape this package reads out of `config/logging.ts`. */
interface LoggingConfigSection {
  level?: string
  format?: string
  writeToFile?: boolean
  logsPath?: string
  retentionDays?: number
  reportErrors?: boolean
  transports?: unknown
  scrub?: { enabled?: unknown, keys?: unknown, pathPrefixes?: unknown }
}

interface BuiltSettings extends ResolvedLogSettings {
  logDirectory: string
}

/**
 * Where `@stacksjs/config` anchors its readiness Promise on `globalThis`. It
 * does that so duplicate module instances coordinate; reading the same anchor
 * here means this package can see the project's config land without depending
 * on the config module resolving from its own location.
 */
const CONFIG_READY_KEY = Symbol.for('@stacksjs/config:overridesReady')

/** What `_logger` was built with, so a refresh can tell whether it is stale. */
let _builtWith: BuiltSettings | null = null

/** Read the config section as it stands right now, without awaiting readiness. */
async function readLoggingConfigNow(): Promise<LoggingConfigSection | null> {
  try {
    const cfg = await import('@stacksjs/config') as { logging?: LoggingConfigSection }
    return cfg.logging ?? null
  }
  catch {
    // Config layer unavailable (e.g. a compiled binary with config loading
    // skipped) - env + defaults still apply.
    return null
  }
}

/**
 * The readiness Promise `@stacksjs/config` anchors on `globalThis`, if the
 * config layer is present in this process at all.
 *
 * Preferred over importing `@stacksjs/config` and reading its exports: it
 * resolves to the very object the config loader mutates, so it carries the
 * project's `config/logging.ts` verbatim, and reading it does not require this
 * package to resolve the config module from its own location - which it cannot
 * always do (a compiled binary skips config loading; a package test run has no
 * built config package to resolve).
 */
function configReadySignal(): Promise<{ logging?: LoggingConfigSection } | undefined> | null {
  const anchored = (globalThis as Record<symbol, unknown>)[CONFIG_READY_KEY]
  if (!anchored || typeof (anchored as Promise<unknown>).then !== 'function')
    return null

  return anchored as Promise<{ logging?: LoggingConfigSection } | undefined>
}

/**
 * Settings + log directory for a given config section. Precedence: env >
 * config > default.
 *
 * `fallbackDirectory` is what the logger is already writing to, and is used
 * when the config section names no `logsPath` of its own. Without it a refresh
 * would re-derive the default and could move the log directory (the framework
 * default `logsPath` is relative; the derived fallback is absolute) purely as
 * a side effect of re-reading a config that never mentioned it.
 */
async function resolveSettings(logging: LoggingConfigSection | null, fallbackDirectory?: string): Promise<BuiltSettings> {
  const { level, format, writeToFile } = resolveLogSettings({
    envLevel: process.env.LOG_LEVEL,
    envFormat: process.env.LOG_FORMAT,
    envWriteToFile: process.env.LOG_TO_FILE,
    cfgLevel: logging?.level,
    cfgFormat: logging?.format,
    cfgWriteToFile: typeof logging?.writeToFile === 'boolean' ? logging.writeToFile : undefined,
    isProduction: process.env.NODE_ENV === 'production',
  })

  // Resolve the log directory: config's `logsPath` dir wins, else the
  // project's storage/logs, else a relative fallback.
  let logDirectory: string | undefined

  if (logging?.logsPath) {
    const np = await import('node:path')
    const dir = np.dirname(logging.logsPath)
    // A relative logsPath - the framework default is 'storage/logs/stacks.log'
    // - means "inside the project", so it gets the same outside-a-project
    // rule as the fallback below rather than landing in the cwd.
    logDirectory = np.isAbsolute(dir) ? dir : await projectLogDirectory(dir)
  }

  if (!logDirectory)
    logDirectory = fallbackDirectory
  if (!logDirectory)
    logDirectory = await projectLogDirectory('storage/logs')

  return { level, format, writeToFile, logDirectory }
}

/**
 * Where logs go when config names no absolute `logsPath`: the project's
 * storage/logs (or the relative directory config named), or, when the working
 * directory is not a project at all, a per-user cache.
 *
 * Commands run outside a project are real: `buddy new my-app` (often through
 * `panx buddy new`) runs from wherever the user happens to be. Resolving
 * storage/logs there made every such run leave a stray `storage/logs/` beside
 * the new app, in ~/Code or wherever it was started. A directory counts as a
 * project if it has a package.json or a storage/ of its own.
 */
export function defaultLogDirectory(projectRoot: string, exists: (path: string) => boolean, home: string, relativeDir = 'storage/logs'): string {
  const isProject = exists(`${projectRoot}/package.json`) || exists(`${projectRoot}/storage`)
  return isProject ? `${projectRoot}/${relativeDir}` : `${home}/.cache/stacks/logs`
}

async function projectLogDirectory(relativeDir: string): Promise<string> {
  try {
    // Lazy import path to avoid a circular dependency (path imports logging).
    const p = await import('@stacksjs/path')
    const { existsSync } = await import('node:fs')
    const { homedir } = await import('node:os')
    return defaultLogDirectory(p.projectPath(), existsSync, homedir(), relativeDir)
  }
  catch {
    return relativeDir
  }
}

/** Attach transports a config section declares, skipping any already attached, and replay boot records to newly attached ones. */
function attachDeclaredTransports(logging: LoggingConfigSection | null): void {
  if (!Array.isArray(logging?.transports))
    return

  const newlyAdded: LogTransport[] = []

  for (const transport of logging.transports) {
    // Identity-checked: the first init may already have attached these (when
    // config happened to be loaded by then), and a second copy of a transport
    // would deliver every record to it twice.
    if (!_transports.includes(transport as LogTransport)) {
      if (addTransport(transport))
        newlyAdded.push(transport as LogTransport)
    }
  }

  if (newlyAdded.length > 0 && _preConfigBuffer.length > 0) {
    for (const entry of _preConfigBuffer) {
      const targets = newlyAdded.filter(t => !entry.deliveredTo.has(t))
      if (targets.length === 0)
        continue

      deliverToTransports(entry, targets)
      for (const t of targets)
        entry.deliveredTo.add(t)
    }
  }
}

/** Scrub keys a config section already added, so applying it twice adds nothing twice. */
const _declaredScrubKeys = new Set<string>()

/**
 * Apply the `scrub` a config section declares: its keys join the defaults, and
 * `enabled: false` turns scrubbing off. Applied alongside the transports, so
 * every record a transport receives, and every error report, is scrubbed with
 * the app's keys as well as the framework's.
 */
function applyDeclaredScrubbing(logging: LoggingConfigSection | null): void {
  const scrub = logging?.scrub
  if (!scrub || typeof scrub !== 'object')
    return

  if (typeof scrub.enabled === 'boolean')
    setScrubbing(scrub.enabled)
  const settings = readScrubSettings(scrub)
  setScrubPathPrefixes(settings.pathPrefixes)

  for (const key of settings.keys) {
    const id = key instanceof RegExp ? `re:${key.source}/${key.flags}` : `s:${key}`
    if (_declaredScrubKeys.has(id))
      continue

    _declaredScrubKeys.add(id)
    addScrubKeys(key)
  }
}

/**
 * Apply `reportErrors` from `config/logging.ts`, replaying any buffered
 * boot-time error records once enabled (after scrubbing rules are applied).
 */
function applyDeclaredErrorReporting(logging: LoggingConfigSection | null): void {
  if (typeof logging?.reportErrors !== 'boolean')
    return

  _reportErrors = logging.reportErrors
  if (!_reportErrors || _preConfigBuffer.length === 0)
    return

  for (const entry of _preConfigBuffer) {
    if (entry.level !== 'error' || entry.fromReport || entry.reportedToErrorReporters)
      continue

    reportEntryToErrorReporters(entry)
    entry.reportedToErrorReporters = true
  }
}

/**
 * Apply `config/logging.ts` once it has actually loaded.
 *
 * Started by `initLogger` and deliberately never awaited by it - see the note
 * above on why the log path cannot block on config readiness. Runs once per
 * process; failures are swallowed because the config layer reports its own.
 */
let _configApplied: Promise<void> | null = null

function applyConfigWhenReady(): void {
  if (_configApplied) return

  const ready = configReadySignal()
  // Nothing to subscribe to yet. Deliberately not memoized as "no config":
  // the anchor is installed when `@stacksjs/config` is first imported, and
  // nothing guarantees that happens before the first log line.
  if (!ready) return

  _configApplied = ready.then(async (resolved) => {
    const logging = resolved?.logging
    if (!logging) return

    // Apply scrubbing before attaching declared transports so replayed boot-time
    // records are scrubbed with the app's declared rules as well.
    applyDeclaredScrubbing(logging)
    applyDeclaredErrorReporting(logging)
    attachDeclaredTransports(logging)
    _configSettled = true
    _preConfigBuffer.length = 0
    if (logging.level)
      _configLevel = parseLogLevel(logging.level)

    const built = _builtWith
    if (!built || !_logger)
      return

    const next = await resolveSettings(logging, built.logDirectory)
    if (built.level === next.level && built.format === next.format
      && built.writeToFile === next.writeToFile && built.logDirectory === next.logDirectory) {
      return
    }

    // Rebuild rather than reach into the instance: clarity reads its settings
    // from the config it was constructed with and exposes no setter for them.
    // Drain and destroy the old one first - it owns rotation intervals that
    // would otherwise keep firing (and hold the process open) alongside the
    // replacement's.
    const previous = _logger
    const { Logger } = await import('@stacksjs/ts-logs')
    _logger = new Logger('stacks', {
      level: next.level,
      logDirectory: next.logDirectory,
      showTags: false,
      fancy: next.format !== 'json',
      format: next.format,
      writeToFile: next.writeToFile,
    })
    _builtWith = next
    retainDailyLogs(next, logging)

    try {
      await (previous as unknown as { flush?: () => Promise<void> }).flush?.()
      await (previous as unknown as { destroy?: () => Promise<void> }).destroy?.()
    }
    catch {
      // Best effort. The replacement is already live either way.
    }
  }).catch(() => {
    // A config that fails to load or validate reports that itself; there is
    // nothing here to apply.
  }).finally(() => {
    _configSettled = true
    _preConfigBuffer.length = 0
  })
}

/**
 * Delete daily files past the retention window, now and once a day
 * (stacksjs/stacks#3365). Only when the logger writes files: a console-only
 * logger has no directory of its own to prune.
 */
function retainDailyLogs(settings: BuiltSettings, logging: LoggingConfigSection | null): void {
  if (!settings.writeToFile)
    return

  keepDailyLogsFor(settings.logDirectory, resolveRetentionDays({ env: process.env.LOG_RETENTION_DAYS, cfg: logging?.retentionDays }))
}

async function initLogger(): Promise<void> {
  if (_logger) return
  if (_loggerInitPromise) return _loggerInitPromise

  // Drain buffered/in-flight writes on a natural shutdown (#1934).
  registerFlushOnExit()

  _loggerInitPromise = (async () => {
    // Read the project's `config/logging.ts` so it's the source of
    // truth (stacksjs/stacks#1935). Best-effort + lazy: any failure
    // falls back to env + defaults (today's behavior). Precedence is
    // **env var > config file > default**.
    //
    // This read is unavoidably a snapshot - it is the one that may lose the
    // race described above - so `applyConfigWhenReady()` below revisits it.
    const logging = await readLoggingConfigNow()
    applyDeclaredScrubbing(logging)
    applyDeclaredErrorReporting(logging)
    attachDeclaredTransports(logging)
    if (logging?.level)
      _configLevel = parseLogLevel(logging.level)

    const settings = await resolveSettings(logging)

    const { Logger } = await import('@stacksjs/ts-logs')
    _logger = new Logger('stacks', {
      level: settings.level,
      logDirectory: settings.logDirectory,
      showTags: false,
      fancy: settings.format !== 'json',
      format: settings.format,
      writeToFile: settings.writeToFile,
    })
    _builtWith = settings
    retainDailyLogs(settings, logging)
  })()

  // Fire-and-forget: importing `@stacksjs/config` above installs the readiness
  // anchor, so by the time this runs there is something to subscribe to.
  void _loggerInitPromise.then(() => {
    applyConfigWhenReady()

    if (!_configApplied) {
      _configSettled = true
      _preConfigBuffer.length = 0
    }
  })

  return _loggerInitPromise
}

async function getLogger(): Promise<Logger> {
  await initLogger()
  return _logger!
}

/**
 * The configured logger.
 *
 * Unlike the accessor the `log.*` methods use internally, this one waits for
 * `config/logging.ts` to have been applied, so what it hands back is the
 * logger the project asked for rather than whatever was available the first
 * time something logged.
 *
 * The one thing not to do with it is call it from inside a `config/*.ts` file,
 * or from a module one of them imports at evaluation time: it waits on the
 * very load those files are part of. The `log.*` methods have no such
 * restriction - they never wait on config - and are what that code wants.
 */
export async function logger(): Promise<Logger> {
  await initLogger()
  applyConfigWhenReady()
  if (_configApplied) await _configApplied
  return _logger!
}

function safeJsonStringify(value: unknown, space?: number): string {
  const seen = new WeakSet<object>()
  return JSON.stringify(
    value,
    (_key, val) => {
      if (typeof val === 'bigint')
        return val.toString()

      if (typeof val === 'object' && val !== null) {
        if (seen.has(val))
          return '[Circular]'

        seen.add(val)
      }

      return val
    },
    space,
  )
}

/**
 * A message as the console and the log file may show it: a secret inside the
 * string (a bearer token, a URL's password, a sensitive query parameter)
 * redacted while scrubbing is on. Transports already received messages
 * scrubbed; `success`, `warning`, `warn`, `time` and `log.withContext()`
 * wrote theirs as given (stacksjs/stacks#3612).
 */
function scrubLine(line: string): string {
  return isScrubbingEnabled() ? String(scrubValue(line)) : line
}

// Helper function to format message for logging, including request context.
// Exported for direct unit testing of arg handling (stacksjs/stacks#2047).
export function formatMessage(...args: unknown[]): string {
  // Errors (bare or nested in object args) need normalizing first —
  // `JSON.stringify(new Error())` is `{}` (stacksjs/stacks#1956).
  const base = args
    // Drop `undefined` args so a call with a missing trailing context/format
    // arg — e.g. `log.warn(`... database "${name}"`, ctx)` where `ctx` is
    // undefined — doesn't leave a stray " undefined" at the end of the line
    // (stacksjs/stacks#2047). `null` is kept: it's usually a deliberate value.
    .filter(arg => arg !== undefined)
    .map((arg) => {
      const safeArg = isScrubbingEnabled() ? scrubValue(arg) : arg
      if (safeArg instanceof Error)
        return renderNormalizedError(normalizeError(safeArg))
      if (typeof safeArg === 'object' && safeArg !== null)
        return safeJsonStringify(normalizeContextValue(safeArg))

      return String(safeArg)
    }).join(' ')

  // Prepend request ID / trace ID if available
  const ctx = getLogContext()
  const correlationId = ctx?.requestId ?? (typeof ctx?.trace_id === 'string' ? ctx.trace_id : undefined)
  if (correlationId) {
    return `[${correlationId}] ${base}`
  }

  return base
}

export interface Log {
  info: (...args: unknown[]) => Promise<void>
  success: (msg: string) => Promise<void>
  /**
   * Log an error (stacksjs/stacks#1932).
   *
   * Preferred form: `log.error(message, error?, context?)` — `error`
   * is normalized (name/message/stack/cause) and folded into the line,
   * `context` is a typed {@link LogContext} attached as structured
   * fields. The first arg may also be the error itself
   * (`log.error(err)`).
   *
   * The legacy `log.error(err, { shouldExit })` options form still
   * works for back-compat but is deprecated — see {@link LogErrorOptions}.
   */
  error: (message: string | Error | unknown, error?: unknown, context?: LogContext) => Promise<void>
  warn: (arg: string, context?: unknown) => Promise<void>
  warning: (arg: string) => Promise<void>
  debug: (...args: unknown[]) => Promise<void>
  dump: (...args: unknown[]) => Promise<void>
  dd: (...args: unknown[]) => Promise<never>
  echo: (...args: unknown[]) => Promise<void>
  time: (label: string) => (metadata?: LogContext) => Promise<void>
  /**
   * Synchronously write a bare line to stderr, bypassing the logger, its
   * formatting and its transports. `log.warn` / `log.error` no longer lose
   * their console line to a `process.exit` right after them
   * (stacksjs/stacks#3585), so this is only for output that must not go
   * through the logger at all.
   */
  syncWarn: (msg: string) => void
  syncError: (msg: string) => void
  /**
   * Synchronously print a message to stderr and exit. Wraps the
   * "log a fatal then die" pattern so callers can't accidentally race
   * the async logger against `process.exit`.
   *
   * @example
   * if (!options.force) log.fatal('Aborting: clean state required')
   */
  fatal: (msg: string, exitCode?: number) => never
  /**
   * Await pending async log writes (the log file, transports, error
   * reporters) so a subsequent `process.exit` doesn't truncate them. The
   * console line never needs it: that is written before the `log.*` call
   * returns, or by an `exit` listener if the logger is still initializing.
   * Cheap when nothing is buffered.
   */
  flush: () => Promise<void>
  /**
   * Flush, then exit.
   *
   * The counterpart to {@link fatal} for the path a command actually takes
   * most often — it succeeded, it said so, and now it wants to end. Writing
   * that as `log.success(...)` followed by `process.exit(0)` drops the
   * message: the write is async and `process.exit` does not wait, so the one
   * line the operator was watching for is the one that never arrives, and the
   * command reads as having hung partway through work it in fact completed.
   *
   * The message is logged at the level the exit code implies: success when
   * exiting 0, error otherwise. A command that stops with a non-zero code is
   * reporting a failure, and printing that in green under a SUCCESS label
   * tells the operator the opposite of what happened.
   *
   * @example
   * await log.exit(`Indexed ${count} products`)
   * await log.exit(`No index to write to`, 1)
   */
  exit: (msg?: string, exitCode?: number) => Promise<never>
  /** Register additional sensitive key names or RegExp patterns to scrub. */
  addScrubKeys: (...keys: ScrubPattern[]) => void
  /** Enable or disable global sensitive-key scrubbing. */
  setScrubbing: (enabled: boolean) => void
  /** Enable or disable forwarding error-level logs carrying an Error to error reporters. */
  setReportErrors: (enabled: boolean) => void
  /** Register a global structured log processor invoked before delivery. */
  addProcessor: (fn: LogProcessor) => () => void
  /** Remove all registered global log processors. */
  clearProcessors: () => void
  /** Register a named logging channel with its own level, transports, and processors. */
  // eslint-disable-next-line ts/no-empty-object-type
  registerChannel: (name: LogChannelName | (string & {}), config: LogChannelConfig) => void
  /** Get a channel-scoped logger writing exclusively to the named channel. */
  channel: (name: LogChannelName) => ChannelLogger
  /** Create an ad-hoc composite logger fanning out to multiple named channels. */
  stack: (channelNames: readonly LogChannelName[]) => ChannelLogger
  /** Merge keys into persistent shared log context attached to all subsequent logs. */
  shareContext: (ctx: LogContext) => void
  /** Clear persistent shared log context. */
  clearSharedContext: () => void
  /** Return a child logger with merged extra context. */
  withContext: (ctx: LogContext) => ChannelLogger
  /** Return a child logger suppressing all context or only the specified keys. */
  withoutContext: (keys?: string | readonly string[]) => ChannelLogger
  /** Structured logging shorthands for HTTP requests, DB queries, jobs, and cache ops. */
  struct: LogStructured
}

export type ErrorMessage = string

/**
 * Options for the fatal path: `log.error(message, { shouldExit: true })`.
 *
 * Kept as an explicit object shape rather than folded into a union with
 * `Error`. The old union included `| any`, which collapsed the whole thing and
 * let `log.error(msg, anything)` type check while silently dropping the error
 * (stacksjs/stacks#1932). For ordinary reporting use
 * `log.error(message, error?, context?)`.
 */
export interface LogErrorOptions {
  shouldExit: boolean
  silent?: boolean
  message?: ErrorMessage
}

const LEGACY_ERROR_OPTION_KEYS: ReadonlySet<string> = new Set(['shouldExit', 'silent', 'message'])

/** Whether a value is the legacy `LogErrorOptions` object (not an Error). */
function isLegacyErrorOptions(v: unknown): v is LogErrorOptions {
  if (!v || typeof v !== 'object' || v instanceof Error)
    return false
  // Legacy options always carry an exit/silence flag. A bare `message`
  // key is not enough — real contexts like `{ type, message, error }`
  // matched the old "<= 3 keys with message" heuristic and were
  // swallowed whole (stacksjs/stacks#1956). Unknown keys also disqualify
  // so a context that happens to contain `shouldExit` can't trigger the
  // fatal-exit path.
  if (!('shouldExit' in v || 'silent' in v))
    return false

  return Object.keys(v).every(k => LEGACY_ERROR_OPTION_KEYS.has(k))
}

export const log: Log = {
  info: async (...args: unknown[]) => {
    // Level checked at EMIT time, the way `debug` below already does it.
    //
    // The underlying logger is constructed with a snapshot of the level, so a
    // `LOG_LEVEL` set after this module loaded had no effect on `info` - which
    // contradicts `currentLevel()`'s own contract, and made `buddy --quiet` a
    // flag that printed everything it promised to suppress
    // (stacksjs/stacks#853). A transport still sees the line: one may want
    // records the console does not.
    const suppressed = suppressedAtCurrentLevel('info')
    if (suppressed && _transports.length === 0)
      return

    const message = formatMessage(...args)

    if (suppressed) {
      dispatch('info', message, args)
      return
    }

    // Before the write, not after: a transport should still see the line if
    // the console or file write is the thing that fails.
    dispatch('info', message, args)
    // `writeLine`, not `await getLogger()`: the console line has to be written
    // before this returns, or `process.exit` right after drops it (#3585).
    await writeLine('info', message, logger => logger.info(message))
  },

  success: async (message: string) => {
    // `success` ranks with `info`, so it is suppressed with it. A "quiet"
    // deploy that still narrated every step it completed would not be quiet.
    const suppressed = suppressedAtCurrentLevel('success')
    if (suppressed && _transports.length === 0)
      return

    if (suppressed) {
      dispatch('success', message, [message])
      return
    }

    dispatch('success', message, [message])
    const line = scrubLine(message)
    await writeLine('success', line, logger => logger.success(line))
  },

  warn: async (message: string, context?: unknown) => {
    if (consumeExpectedLog('warn', message))
      return

    const suppressed = suppressedAtCurrentLevel('warning')
    if (suppressed && _transports.length === 0)
      return

    if (suppressed) {
      dispatch('warning', message, context === undefined ? [message] : [message, context])
      return
    }

    dispatch('warning', message, context === undefined ? [message] : [message, context])
    const line = scrubLine(message)

    // No context → call with a single arg. Passing a nullish second arg makes
    // clarity stringify it and append a stray " undefined" / " null" to the
    // line (e.g. `log.warn('… All data will be lost.')`, or `log.warn(msg,
    // null)`). `== null` catches both. Matches `warning`.
    if (context == null) {
      await writeLine('warning', line, logger => logger.warn(line))
      return
    }

    // Normalize so Errors in the context survive clarity's JSON.stringify
    // (stacksjs/stacks#1956), and scrub sensitive keys when enabled.
    const safeContext = isScrubbingEnabled() ? scrubValue(context) : context
    const normalized = normalizeContextValue(safeContext) as Record<string, unknown>
    await writeLine('warning', `${line} ${safeJsonStringify(normalized)}`, logger => logger.warn(line, normalized))
  },

  warning: async (message: string) => {
    if (consumeExpectedLog('warn', message))
      return

    const suppressed = suppressedAtCurrentLevel('warning')
    if (suppressed && _transports.length === 0)
      return

    if (suppressed) {
      dispatch('warning', message, [message])
      return
    }

    dispatch('warning', message, [message])
    const line = scrubLine(message)
    await writeLine('warning', line, logger => logger.warn(line))
  },

  error: async (message: string | Error | unknown, error?: unknown, context?: LogContext) => {
    // Three shapes, all typed now (stacksjs/stacks#1932):
    //   log.error('msg', err, ctx?)   — preferred
    //   log.error(err)                — error as the sole arg
    //   log.error(err, { shouldExit }) — legacy fatal options path
    const legacyOptions = isLegacyErrorOptions(error) ? error : undefined
    if (!legacyOptions?.shouldExit && consumeExpectedLog('error', message))
      return

    const shouldScrub = isScrubbingEnabled()
    const scrubbedMessage = shouldScrub
      ? scrubValue(message)
      : message
    const scrubbedError = shouldScrub && error !== undefined && !legacyOptions
      ? scrubValue(error)
      : error

    // Resolve the human-readable line.
    let line: string

    if (typeof scrubbedMessage === 'string') {
      line = scrubbedMessage
    }
    else {
      // First arg is itself the thrown value.
      const normalized = normalizeError(scrubbedMessage)
      line = shouldScrub ? String(scrubValue(renderNormalizedError(normalized))) : renderNormalizedError(normalized)
    }

    // Fold in the attached error (when the 2nd arg isn't legacy options).
    if (error !== undefined && !legacyOptions) {
      const normalizedErr = normalizeError(scrubbedError)
      const rendered = renderNormalizedError(normalizedErr)
      line = `${line} ${shouldScrub ? String(scrubValue(rendered)) : rendered}`
    }

    // Attach structured context (explicit arg merged over request-scoped ctx).
    const mergedCtx = { ...getLogContext(), ...context }
    const safeCtx = Object.keys(mergedCtx).length > 0
      ? (shouldScrub ? scrubValue(mergedCtx) as LogContext : mergedCtx)
      : undefined

    if (safeCtx) {
      try {
        line = `${line} ${safeJsonStringify(normalizeContext(safeCtx))}`
      }
      catch {
        // Non-serializable context — skip rather than throw on the error path.
      }
    }

    // Pass scrubbed arguments so transports never receive raw secrets.
    // Skip error-reporter forwarding on the legacy `shouldExit` path because
    // `handleError()` below already reports the failure.
    dispatch(
      'error',
      line,
      legacyOptions ? [scrubbedMessage] : [scrubbedMessage, scrubbedError, safeCtx].filter(a => a !== undefined),
      undefined,
      legacyOptions?.shouldExit ? { skipErrorReport: true } : undefined,
    )
    await writeLine('error', line, logger => logger.error(line))

    // Legacy fatal path: only exit when explicitly asked.
    if (legacyOptions?.shouldExit) {
      const { handleError } = await import('@stacksjs/error-handling/handler')
      handleError(message, legacyOptions)
    }
  },

  debug: async (...args: unknown[]) => {
    // Cheap-exit when the configured level suppresses debug (the default is
    // `info`). Hot paths call `log.debug` freely — per request through the
    // middleware chain, per route during registration — and without this
    // every call still ran formatMessage + getLogger + a level-filtered
    // logger.debug and left a floating Promise, despite emitting nothing.
    // Mirrors the underlying logger: debug ranks below info/warn/error.
    //
    // The level this consults has to be the *resolved* one. Reading
    // `process.env.LOG_LEVEL` straight, as this did, meant `level: 'debug'`
    // in `config/logging.ts` never enabled a single `log.debug` line - the
    // env var was the only thing that could (stacksjs/stacks#2397).
    const suppressed = currentLevel() !== 'debug'

    // The fast path is unchanged when nothing is attached, which is the common
    // case. A transport, though, is allowed to be more verbose than the
    // terminal: shipping debug lines to a log service while keeping the console
    // at info is a normal thing to want, and suppressing them here would make
    // it impossible.
    if (suppressed && _transports.length === 0) {
      // A suppressed debug line must still not leave `config/logging.ts`
      // unread: it may declare a transport that wants the debug records the
      // console does not, and reading that file is exactly what initializing
      // does. Both guards latch for the rest of the process, so this costs two
      // boolean checks per call once it has happened.
      // If config has not even installed its readiness signal yet, there is
      // nothing to discover and a suppressed debug line must stay allocation
      // free. A later real log or explicit logger() call initializes normally.
      // Once the signal exists we still initialize and buffer while config is
      // loading, because it may declare a transport that wants debug records.
      if (configReadySignal()) {
        if (!_configSettled)
          dispatch('debug', formatMessage(...args), args)
        if (!_logger && !_loggerInitPromise)
          void initLogger()
        else if (!_configApplied)
          applyConfigWhenReady()
      }

      return
    }

    const message = formatMessage(...args)

    if (suppressed) {
      dispatch('debug', message, args)
      return
    }

    dispatch('debug', message, args)
    await writeLine('debug', message, logger => logger.debug(message))
  },

  dump: async (...args: unknown[]) => {
    const message = formatMessage(...args)
    // `dump` is the user-facing fire-and-forget debug helper. Awaiting the
    // write makes sure the message survives a quick `process.exit` after
    // the call (otherwise the disk transport's pending write gets dropped
    // and the user sees the dump line vanish).
    await writeLine('debug', `DUMP: ${message}`, logger => logger.debug(`DUMP: ${message}`))
  },

  dd: async (...args: unknown[]): Promise<never> => {
    const message = formatMessage(...args)
    const logger = await getLogger()
    await logger.error(message)
    process.exit(EXIT_CODE_FATAL_ERROR)
  },

  echo: async (...args: unknown[]) => {
    const message = formatMessage(...args)
    await writeLine('info', `ECHO: ${message}`, logger => logger.info(`ECHO: ${message}`))
  },

  time: (label: string) => {
    const start = performance.now()
    return async (metadata?: LogContext) => {
      const duration = performance.now() - start
      const safeMetadata = metadata && isScrubbingEnabled() ? scrubValue(metadata) as LogContext : metadata
      const meta = safeMetadata ? ` ${safeJsonStringify(normalizeContext(safeMetadata))}` : ''
      const line = `${scrubLine(label)}: ${duration.toFixed(2)}ms${meta}`
      await writeLine('info', line, logger => logger.info(line))
    }
  },

  syncWarn: (msg: string) => {
    // Direct stderr write — does not go through the async logger pipeline,
    // so the byte hits the TTY before the next instruction. Use this
    // immediately before `process.exit`.
    process.stderr.write(`${msg}\n`)
  },

  syncError: (msg: string) => {
    process.stderr.write(`${msg}\n`)
  },

  fatal: (msg: string, exitCode = EXIT_CODE_FATAL_ERROR): never => {
    process.stderr.write(`${msg}\n`)
    process.exit(exitCode)
  },

  exit: async (msg?: string, exitCode = EXIT_CODE_SUCCESS): Promise<never> => {
    if (msg)
      await (exitCode === EXIT_CODE_SUCCESS ? log.success(msg) : log.error(msg))

    await log.flush()
    process.exit(exitCode)
  },

  flush: async (): Promise<void> => {
    // First drain any in-flight async writes (e.g. fire-and-forget
    // `log.struct.*`) so they reach the transport before we flush it
    // (stacksjs/stacks#1934). Settle, don't reject — a single failed
    // write must not abort the shutdown drain.
    if (pendingWrites.size > 0)
      await Promise.allSettled([...pendingWrites])

    // Transports drain after the in-flight writes, so a record dispatched by
    // one of those writes is in the transport's buffer before we ask it to
    // deliver. `beforeExit` already calls this, so a buffering transport gets
    // its chance on a natural shutdown without registering its own hook.
    await flushTransports(_transports)
    await flushChannels()
    await flushErrorReporters()
    await flushTraces()

    // If the logger never initialized there's nothing to flush — `getLogger`
    // would create one we don't need. Same for the init-in-flight case;
    // those callers already have a Promise to await.
    if (!_logger && !_loggerInitPromise) return

    try {
      const logger = await getLogger()
      // `clarity`'s Logger exposes a `flush()` for transports that buffer.
      // It's optional in the type, so we call it dynamically and ignore
      // the case where the runtime instance doesn't have one.
      const maybeFlush = (logger as unknown as { flush?: () => Promise<void> }).flush
      if (typeof maybeFlush === 'function') await maybeFlush.call(logger)
    }
    catch {
      // Best-effort — never let flush fail crash a shutdown path.
    }
  },

  addScrubKeys,
  setScrubbing,
  setReportErrors,
  addProcessor,
  clearProcessors,
  registerChannel,
  channel,
  stack,
  shareContext,
  clearSharedContext,
  withContext: (ctx: LogContext): ChannelLogger => createScopedDefaultLogger(
    defaultLoggerBridge,
    deriveWithContext(emptyScope(), ctx),
  ),
  withoutContext: (keys?: string | readonly string[]): ChannelLogger => createScopedDefaultLogger(
    defaultLoggerBridge,
    deriveWithoutContext(emptyScope(), keys),
  ),
  get struct(): LogStructured {
    return struct
  },
}

const defaultLoggerBridge = {
  emit: async (level: LogLevel, message: string, args: unknown[], context?: LogContext): Promise<void> => {
    const suppressed = level === 'debug' ? currentLevel() !== 'debug' : suppressedAtCurrentLevel(level)
    if (suppressed && _transports.length === 0)
      return

    dispatch(level, message, args, { value: context })
    if (suppressed)
      return

    const safeCtx = context && isScrubbingEnabled() ? scrubValue(context) : context
    const suffix = safeCtx && Object.keys(safeCtx).length > 0
      ? ` ${safeJsonStringify(normalizeContext(safeCtx))}`
      : ''
    const line = `${scrubLine(message)}${suffix}`

    if (level === 'debug')
      await writeLine('debug', line, logger => logger.debug(line))
    else if (level === 'info')
      await writeLine('info', line, logger => logger.info(line))
    else if (level === 'success')
      await writeLine('success', line, logger => logger.success(line))
    else if (level === 'warning')
      await writeLine('warning', line, logger => logger.warn(line))
    else
      await writeLine('error', line, logger => logger.error(line))
  },
  flush: () => log.flush(),
}

// A narrow runtime facade can suppress default-level debug calls without
// importing this complete implementation. Once any consumer has loaded the
// root module, delegation is the only way to preserve registered transports
// and live configuration exactly.
;(globalThis as Record<symbol, unknown>)[Symbol.for('@stacksjs/logging:implementation-loaded')] = true

// Export convenience functions
export async function dump(...args: unknown[]): Promise<void> {
  for (const arg of args) {
    await log.debug(arg)
  }
}

export async function dd(...args: unknown[]): Promise<never> {
  // Use console directly to guarantee output before exit
  const message = formatMessage(...args)
  console.log(message)
  process.exit(EXIT_CODE_FATAL_ERROR)
}

export async function echo(...args: unknown[]): Promise<void> {
  await log.debug(...args)
}

export interface ReportOptions {
  /** Override the detected HTTP status (otherwise read from the error). */
  status?: number
  /** Extra structured context merged into the log line. */
  context?: LogContext
  /** Short label prefixed to the message (e.g. the handler path). */
  label?: string
  /**
   * Report a 4xx error too. A request's 4xx is the client's mistake, so it is
   * logged at debug and not reported; a queued job or scheduled task has no
   * client, so the same error there is the app's own failure.
   */
  reportClientErrors?: boolean
}

/** Extract an HTTP status from a thrown value, if it carries one. */
function statusOf(error: unknown): number | undefined {
  if (error && typeof error === 'object') {
    const e = error as { status?: unknown, statusCode?: unknown }
    if (typeof e.status === 'number') return e.status
    if (typeof e.statusCode === 'number') return e.statusCode
  }

  return undefined
}

/**
 * Single error→log chokepoint (stacksjs/stacks#1933) — Laravel's
 * `report()`. Every automatic error-logging path (router action catch,
 * request catch, process-level handlers) funnels through here so the
 * policy lives in one place:
 *
 *   - **4xx** (client errors — a thrown `HttpError(404)` / `422`) are
 *     NOT reported at error level; they're expected control flow, not
 *     server faults. Logged at debug so they stay traceable without
 *     spamming the error stream.
 *   - **5xx** and any non-HTTP throw are always reported at `error`
 *     with the full normalized stack + cause chain + request context.
 *
 * Fire-and-forget by design (callers are on a response / exit path);
 * the write is queued through the shared logger so a flush-on-exit
 * (stacksjs/stacks#1934) drains it.
 */
export function report(error: unknown, options: ReportOptions = {}): void {
  const mapped = Exceptions.mapError(error)
  const rawStatus = statusOf(error)
  const mappedStatus = statusOf(mapped)
  const status = options.status ?? mappedStatus ?? rawStatus
  const isClientError = !options.reportClientErrors && typeof status === 'number' && status >= 400 && status < 500
  const message = options.label ?? 'Unhandled error'
  const context: LogContext = { ...options.context, ...(status != null ? { status } : {}) }

  if (isClientError) {
    track(log.debug(`${message} (client error ${status}): ${mapped.message}`))
    return
  }

  // Consult app/Exceptions.ts (`dontReport`, `throttle`, `context`, `reportable`)
  // so declarative reporting rules govern HTTP, queue, scheduler, and process failures.
  const captured = { ...getLogContext(), ...context, ...(options.label ? { label: options.label } : {}) }
  const prepared = Exceptions.prepareReport(mapped, captured, { skipMap: true })

  if (!prepared.shouldReport) {
    track(log.debug(`${message} (suppressed by Exceptions): ${prepared.error.message}`))
    return
  }

  const mappedChanged = error instanceof Error
    ? prepared.error !== error
    : (prepared.error.name !== 'Error' || prepared.error.message !== normalizeError(error).message)
  const effectiveError = mappedChanged ? prepared.error : error

  // The reporter is sent what the log line carries: the ambient context (trace
  // id, shared and request context) under the caller's, so a BugHQ event can be
  // joined to its logs. It leaves the process, so both the Error and its
  // context are scrubbed whenever log lines are (stacksjs/stacks#3656, #3728).
  if (!prepared.halted) {
    const shouldScrub = isScrubbingEnabled()
    const scrubbedError = shouldScrub ? scrubValue(effectiveError) : effectiveError
    const scrubbedContext = shouldScrub ? scrubValue(prepared.context) : prepared.context
    const sourceError = effectiveError instanceof Error && scrubbedError !== effectiveError
      ? effectiveError
      : (error instanceof Error && scrubbedError !== error ? error : undefined)
    captureError(
      scrubbedError,
      scrubbedContext,
      sourceError ? { source: sourceError } : undefined,
    )
  }

  const logContext: LogContext = { ...prepared.context }
  if (options.label && logContext.label === options.label && !('label' in context))
    delete logContext.label
  _insideReport++

  try {
    track(log.error(message, effectiveError, logContext))
  }
  finally {
    _insideReport--
  }
}

/**
 * Structured logging shorthands for common framework events.
 *
 * The bare `log.info("…")` form is good for ad-hoc messages, but the
 * framework emits a predictable set of events (HTTP requests, DB
 * queries, queued jobs, cache operations) that benefit from a stable
 * shape so downstream log shippers can index on consistent field
 * names.
 *
 * Each helper:
 *   1. Attaches the current trace id (if any) automatically
 *   2. Picks the appropriate severity based on outcome
 *   3. Emits a consistent JSON shape in production (`event`, `level`,
 *      `traceId`, …) while keeping the human-readable form in dev
 *
 * Helpers are batched onto `log.struct` so they don't pollute the
 * top-level `log` namespace, and so users can opt out by routing
 * `log.struct` to a custom transport in tests.
 */
export type LogJobPhase = 'started' | 'succeeded' | 'failed' | 'released'
export type LogCacheOperation = 'hit' | 'miss' | 'set' | 'del'
export type StructuredFields = Readonly<Record<string, unknown>>

export interface LogStructured {
  // eslint-disable-next-line ts/no-empty-object-type
  request: (method: HttpMethod | (string & {}), path: string, status: number, durationMs: number, fields?: StructuredFields) => void
  query: (sql: string, durationMs: number, fields?: StructuredFields) => void
  slowQuery: (sql: string, durationMs: number, fields?: StructuredFields) => void
  job: (name: string, phase: LogJobPhase, fields?: StructuredFields) => void
  cache: (op: LogCacheOperation, key: string, fields?: StructuredFields) => void
}

function emit(level: 'debug' | 'info' | 'warn' | 'error', event: string, fields: StructuredFields): void {
  const ctx = getLogContext()
  const w3c = currentTraceContext()
  const payload = {
    ...(ctx ?? {}),
    event,
    traceId: w3c?.traceId ?? ctx?.requestId ?? (typeof ctx?.trace_id === 'string' ? ctx.trace_id : undefined),
    ...(w3c?.spanId ? { spanId: w3c.spanId } : {}),
    ...fields,
  }

  // The underlying logger handles the dev vs prod formatting; we just
  // pass a single object so it prints as JSON in prod and as a
  // pretty key=value pairs view in dev. `warn` is typed as
  // `(string, options?)` so we serialise the payload before handing off.
  //
  // Tracked (not `void`-discarded) so `log.flush()` can drain these
  // before shutdown (stacksjs/stacks#1934).
  if (level === 'warn') {
    track(log.warn(`[${event}]`, payload as LogContext))
  }
  else {
    track(log[level](payload))
  }
}

export const struct: LogStructured = {
  /**
   * HTTP request completed. `status` is the response status code,
   * `durationMs` the wall time from request start to response sent.
   */
  // eslint-disable-next-line ts/no-empty-object-type
  request(method: HttpMethod | (string & {}), path: string, status: number, durationMs: number, fields: StructuredFields = {}): void {
    const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info'
    emit(level, 'http.request', { method, path, status, durationMs, ...fields })
  },

  /**
   * Database query completed. `durationMs` is the wall time at the
   * driver boundary.
   */
  query(sql: string, durationMs: number, fields: StructuredFields = {}): void {
    emit('debug', 'db.query', { sql, durationMs, ...fields })
  },

  /**
   * A slow query (over the slow-threshold) — emits at warn so it
   * surfaces in the default log filter.
   */
  slowQuery(sql: string, durationMs: number, fields: StructuredFields = {}): void {
    emit('warn', 'db.slow_query', { sql, durationMs, ...fields })
  },

  /**
   * Queue job lifecycle event. `phase` is `'started' | 'succeeded' |
   * 'failed' | 'released'`.
   */
  job(name: string, phase: LogJobPhase, fields: StructuredFields = {}): void {
    const level = phase === 'failed' ? 'error' : 'info'
    emit(level, `job.${phase}`, { jobName: name, ...fields })
  },

  /**
   * Cache hit/miss event for warm-path debugging.
   */
  cache(op: LogCacheOperation, key: string, fields: StructuredFields = {}): void {
    emit('debug', `cache.${op}`, { key, ...fields })
  },
}
