import type { UnsafeRowsResult } from './utils'
import { sqlDateTime } from './sql-helpers'
import { memoryUsage } from 'node:process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { config } from '@stacksjs/config/runtime'
import { env as envVars } from '@stacksjs/env/runtime'
import { log } from '@stacksjs/logging/runtime'
import { parseCaptureBindings, parseSensitiveColumn, persistQueryLogValues, queryLogError } from './query-log-bindings'
import { normalizeQuery, parseQuery } from './query-parser'
import { activeSqliteTransactionOwner, db, getDatabaseDialect, serializeSqliteWrite } from './utils'
import { isLibsqlDriver, isMysqlWire } from './dialect'
import { recordQueryExecution } from './slow-query'

export {
  clearSlowQueryListeners,
  getCurrentQueryDurationMs,
  registerPulseQueryBridge,
  recordQueryExecution,
  runWithQueryDurationBudget,
  whenQueryingForLongerThan,
} from './slow-query'

export type {
  PulseQueryEntry,
  PulseQueryRecorder,
  SlowQueryCallback,
  SlowQueryEvent,
  WhenQueryingForLongerThanOptions,
} from './slow-query'

/**
 * Soft dependency on the router's query tracker. Importing it directly
 * creates the cycle `database → router → database` (router uses db
 * helpers transitively via middleware). The DI shape below lets the
 * router register its tracker at module-init time and lets the database
 * package stay leaf-node — runs that don't load the router (CLI tools,
 * cron tasks) silently no-op the tracker call.
 */
// eslint-disable-next-line pickier/no-unused-vars
type QueryTracker = (query: string, durationMs?: number, connection?: string) => void
const QUERY_TRACKER_KEY = Symbol.for('stacks.database.queryTracker')
let configuredQueryTracker: QueryTracker = () => { /* no-op until set */ }

export function setQueryTracker(fn: QueryTracker): void {
  configuredQueryTracker = fn
}

function trackQuery(query: string, durationMs?: number, connection?: string): void {
  const shared = (globalThis as Record<symbol, unknown>)[QUERY_TRACKER_KEY]
  const tracker = typeof shared === 'function' ? shared as QueryTracker : configuredQueryTracker
  tracker(query, durationMs, connection)
}

/**
 * Query log event type - compatible with bun-query-builder hooks
 */
interface LogEvent {
  query?: {
    sql?: string
    parameters?: unknown[]
  }
  queryDurationMillis?: number
  error?: Error | unknown
  __observedBySlowQuery?: boolean
}

interface QueryLogRecord {
  query: string
  normalized_query: string
  duration: number
  connection: string
  status: 'completed' | 'failed' | 'slow'
  error?: string
  executed_at?: string
  bindings?: string
  trace?: string
  model?: string
  method?: string
  file?: string
  line?: number
  memory_usage?: number
  rows_affected?: number
  transaction_id?: string
  tags?: string
  affected_tables?: string
  indexes_used?: string
  missing_indexes?: string
  explain_plan?: string
  optimization_suggestions?: string
}

// Only suppress queries descended from a log write. A process-wide flag
// drops unrelated requests while an asynchronous INSERT is still pending.
const queryLogContext = new AsyncLocalStorage<boolean>()

interface PendingQueryLog {
  record: QueryLogRecord
  resolve: () => void
}

interface QueryLogQueue {
  pending: PendingQueryLog[]
  scheduled: boolean
  timer: ReturnType<typeof setTimeout> | null
  inFlight: boolean
}

const QUERY_LOG_BATCH_SIZE = 100
const QUERY_LOG_BATCH_DELAY_MS = 5
// Partition active SQLite transaction logs from background logs so a flush
// timer or in-flight background batch queued behind `sqliteTxTail` cannot
// capture or block diagnostics awaited from inside the open transaction.
const backgroundQueryLogQueue: QueryLogQueue = { pending: [], scheduled: false, timer: null, inFlight: false }
const transactionQueryLogQueues = new WeakMap<object, QueryLogQueue>()
// Set when an INSERT reports that query_logs does not exist. Until a probe
// finds the table, flushes ask the catalog instead of inserting: a missing
// table otherwise cost one failed INSERT per batch plus one per record in the
// retry, each an ERROR line in the database server's own log.
let queryLogTableMissing = false

function resolveQueryLogQueue(): QueryLogQueue {
  const owner = activeSqliteTransactionOwner()
  if (!owner)
    return backgroundQueryLogQueue

  let queue = transactionQueryLogQueues.get(owner)

  if (!queue) {
    queue = { pending: [], scheduled: false, timer: null, inFlight: false }
    transactionQueryLogQueues.set(owner, queue)
  }

  return queue
}

function clearScheduledFlush(queue: QueryLogQueue): void {
  if (queue.timer !== null) {
    clearTimeout(queue.timer)
    queue.timer = null
  }

  queue.scheduled = false
}

function scheduleQueueFlush(queue: QueryLogQueue): void {
  if (queue.scheduled)
    return

  queue.scheduled = true
  queue.timer = setTimeout(() => {
    queue.timer = null
    queue.scheduled = false
    void flushQueuedQueryLogs(queue)
  }, QUERY_LOG_BATCH_DELAY_MS)
}

/** Persist query diagnostics in bounded multi-row inserts. */
function enqueueQueryLog(record: QueryLogRecord): Promise<void> {
  const queue = resolveQueryLogQueue()
  const settled = new Promise<void>((resolve) => {
    queue.pending.push({ record, resolve })
  })

  if (queue.pending.length >= QUERY_LOG_BATCH_SIZE) {
    clearScheduledFlush(queue)
    void flushQueuedQueryLogs(queue)
  }
  else {
    scheduleQueueFlush(queue)
  }

  return settled
}

async function flushQueuedQueryLogs(queue: QueryLogQueue): Promise<void> {
  if (queue.inFlight)
    return

  queue.inFlight = true

  try {
    while (queue.pending.length > 0) {
      const batch = queue.pending.splice(0, QUERY_LOG_BATCH_SIZE)
      const recordsByShape = Map.groupBy(
        batch.map(item => item.record),
        record => Object.keys(record).join('\0'),
      )
      if (queryLogTableMissing)
        queryLogTableMissing = !await queryLogContext.run(true, queryLogTableExists)

      for (const records of recordsByShape.values()) {
        if (queryLogTableMissing)
          break

        const stored = await queryLogContext.run(true, () => storeQueryLogs(records, records.length === 1))

        if (stored === 'failed') {
          for (const record of records) {
            if (await queryLogContext.run(true, () => storeQueryLogs([record])) === 'missing')
              break
          }
        }
      }

      for (const item of batch)
        item.resolve()
      if (!queryLogTableMissing && queue === backgroundQueryLogQueue)
        maybePruneQueryLogs()
    }
  }
  finally {
    queue.inFlight = false
    if (queue.pending.length > 0)
      scheduleQueueFlush(queue)
  }
}

/**
 * Process an executed query and store it in the database
 */
export async function logQuery(event: LogEvent): Promise<void> {
  // Prevent infinite recursion: skip logging our own query_logs INSERT
  if (queryLogContext.getStore()) return

  try {
    // Extract basic information from the event
    const { query, durationMs, error, parameters } = extractQueryInfo(event)

    // Always track query for error page context (even if logging is disabled).
    // Skipped without usable SQL text: an unattributable entry on the error page
    // is worse than one fewer entry, and it would poison N+1 shape counting.
    if (query) {
      const connectionName = config.database?.default || 'unknown'

      if (!event.__observedBySlowQuery) {
        recordQueryExecution({
          sql: query,
          durationMs,
          connection: connectionName,
          bindings: Array.isArray(parameters) ? parameters : undefined,
          slowThresholdMs: config.database?.queryLogging?.slowThreshold || 100,
        })
      }

      try {
        trackQuery(query, durationMs, connectionName)
      }
      catch {
        // Ignore if router not available
      }
    }

    // Skip database logging if disabled
    if (!config.database?.queryLogging?.enabled)
      return

    const excludedQueries = config.database?.queryLogging?.excludedQueries
    if (!query.trim() || isExcludedQuery(query, Array.isArray(excludedQueries) ? excludedQueries : []))
      return

    // Determine query status based on duration and error
    const status = determineQueryStatus(durationMs, error)

    // The queue asks "is there a job?" several times a second, for ever. Those
    // rows say nothing about the application and, written one per poll, were
    // 99.5% of a 6 GB query_logs table on an app with three users. A poll that
    // is slow or fails is still recorded: that one is worth reading.
    if (status === 'completed' && !config.database?.queryLogging?.logHousekeeping && isHousekeepingQuery(query))
      return

    // Create the base log record
    const logRecord = await createQueryLogRecord(query, durationMs, status, error, parameters)

    // Add additional query analysis if necessary
    if (config.database?.queryLogging?.analysis?.enabled && (status === 'slow' || config.database.queryLogging.analysis.analyzeAll)) {
      await queryLogContext.run(true, () => enhanceWithQueryAnalysis(logRecord, Array.isArray(parameters) ? parameters : undefined))
    }

    // Deferred query hooks inherit this context, so the INSERT cannot log
    // itself while other requests remain free to record their own queries.
    await enqueueQueryLog(logRecord)

    // Log slow or failed queries to the application log
    if (status !== 'completed') {
      const logMethod = status === 'failed' ? 'error' : 'warn'

      log[logMethod](`Query ${status}:`, {
        query: logRecord.query,
        duration: logRecord.duration,
        connection: logRecord.connection,
        ...(error ? { error } : {}),
      })
    }
  }
  catch (err) {
    // Log error but don't throw - this is a background operation
    log.error('Failed to log query:', err)
  }
}

/**
 * The tables the framework polls on a timer, whatever the application does:
 * the queue's job reservation and reaping, its workers' heartbeats, and the
 * circuit state it reads on every tick.
 */
const HOUSEKEEPING_TABLES = ['jobs', 'queue_workers', 'queue_circuit_state'] as const
const HOUSEKEEPING_QUERY = new RegExp(`\\b(?:from|update|into|join)\\s+["\`]?(?:${HOUSEKEEPING_TABLES.join('|')})["\`]?(?![\\w"\`])`, 'i')

/**
 * True for a statement against one of the framework's own polling tables.
 *
 * Matched on the table a statement reads or writes, not on its text, so a
 * query that merely mentions `jobs` in a value or names `user_jobs` is not
 * taken for one.
 */
export function isHousekeepingQuery(query: string): boolean {
  return HOUSEKEEPING_QUERY.test(query)
}

export function isExcludedQuery(query: string, excludedQueries: readonly string[]): boolean {
  const normalizedQuery = query.toLowerCase()
  return excludedQueries.some((pattern) => {
    const normalizedPattern = pattern.trim().toLowerCase()
    return normalizedPattern.length > 0 && normalizedQuery.includes(normalizedPattern)
  })
}

/**
 * Extract basic information from a query event
 */
/**
 * The SQL text of an event, or '' when the driver did not give us one.
 *
 * Not every driver hands over a string: the Postgres path can pass the pending
 * query object, and coercing that yields the literal `[object Promise]`. Doing
 * so filled query_logs with rows that record nothing, and made the N+1 detector
 * report `[OBJECT PROMISE]` as the repeating shape. A thenable is never awaited
 * here — that would run the query a second time — so an event without usable
 * text is dropped instead.
 */
function queryText(sql: unknown): string {
  if (typeof sql === 'string')
    return usableQueryText(sql)

  if (sql && typeof sql === 'object' && typeof (sql as { then?: unknown }).then === 'function')
    return ''

  if (sql && typeof (sql as { toString?: unknown }).toString === 'function')
    return usableQueryText(String(sql))

  return ''
}

/**
 * `[object Promise]` and friends arrive as real strings, because the coercion
 * already happened in the driver before the event reached us. No SQL statement
 * starts with `[object `, so treating those as absent costs nothing.
 */
function usableQueryText(text: string): string {
  return text.startsWith('[object ') ? '' : text
}

interface QueryLogEvent {
  query?: { sql?: unknown, parameters?: unknown }
  queryDurationMillis?: number
  error?: unknown
}

function extractQueryInfo(event: QueryLogEvent) {
  const query = queryText(event.query?.sql)
  const durationMs = event.queryDurationMillis || 0
  const error = event.error
  // Serialized only once the query is known to be persisted: see
  // `createQueryLogRecord`.
  const parameters: unknown = event.query?.parameters

  return { query, durationMs, error, parameters }
}

/**
 * Determine the status of a query based on duration and error
 */
function determineQueryStatus(durationMs: number, error?: unknown): 'completed' | 'failed' | 'slow' {
  const slowThreshold = config.database?.queryLogging?.slowThreshold || 100 // in ms

  if (error)
    return 'failed'

  if (durationMs > slowThreshold)
    return 'slow'

  return 'completed'
}

// Each unrecognised `captureBindings` is reported once, not on every query.
const warnedCaptureBindings = new Set<string>()

/**
 * Whether `query_logs.bindings` keeps values or only their types.
 *
 * An app config written before `captureBindings` existed has no key, so the
 * environment variable is read here directly, as `initializeDbConfig` does
 * for `enabled`, and failing that it gets the split `enabled` has: values
 * outside production, types in production. A setting that is not a switch
 * keeps only types: a typo must not decide that user data is kept.
 */
function capturesBindingValues(): boolean {
  const setting = config.database?.queryLogging?.captureBindings ?? envVars.DB_QUERY_LOGGING_CAPTURE_BINDINGS
  const capture = parseCaptureBindings(setting)

  if (capture === null) {
    const shown = String(setting)

    if (!warnedCaptureBindings.has(shown)) {
      warnedCaptureBindings.add(shown)
      // eslint-disable-next-line no-console
      console.warn(`[database] queryLogging.captureBindings (DB_QUERY_LOGGING_CAPTURE_BINDINGS) is "${shown}", which is not true, false, 1, 0, yes, no, on or off; query logs keep only the type of each binding.`)
    }

    return false
  }

  if (capture !== undefined)
    return capture

  const appEnv = config.app?.env
  return appEnv !== 'production' && appEnv !== 'prod'
}

// Each unreadable `sensitiveColumns` entry is reported once, not on every query.
const warnedSensitiveColumns = new Set<string>()

/**
 * `queryLogging.sensitiveColumns`: the columns the application marks as
 * secret on top of the names the logger recognises by itself. An entry that
 * is neither `column` nor `table.column` marks nothing, so it is reported
 * rather than passed over in silence.
 */
function sensitiveColumns(): readonly unknown[] {
  const setting: unknown = config.database?.queryLogging?.sensitiveColumns
  if (setting === undefined || setting === null)
    return []

  const entries = Array.isArray(setting) ? setting : [setting]

  for (const entry of entries) {
    const shown = String(entry)

    if (parseSensitiveColumn(entry) === undefined && !warnedSensitiveColumns.has(shown)) {
      warnedSensitiveColumns.add(shown)
      // eslint-disable-next-line no-console
      console.warn(`[database] queryLogging.sensitiveColumns has "${shown}", which is not a column or table.column; it marks nothing as sensitive.`)
    }
  }

  return entries
}

/**
 * Create a base query log record
 */
async function createQueryLogRecord(
  query: string,
  durationMs: number,
  status: 'completed' | 'failed' | 'slow',
  error?: unknown,
  parameters?: unknown,
): Promise<QueryLogRecord> {
  // Get the current database connection
  const connection = config.database.default || 'unknown'

  // Get normalized query (replace specific values with placeholders)
  const normalizedQuery = normalizeQuery(query) || query

  // Caller traces are most useful when a query needs investigation. Capturing
  // an Error stack for every successful fast query is expensive and inflates
  // the log rows that dominate production traffic.
  const traceInfo = status === 'completed' && !config.database?.queryLogging?.captureAllTraces
    ? undefined
    : extractTraceInfo()

  // The bound values, minus anything that is or looks like a credential.
  // `GET /api/queries/:id` returns the whole row, so it must not become a copy
  // of every session id and password hash the application binds. A failed
  // query's error can print a bound value too, so the values the bindings
  // withhold are taken out of it where the driver printed them, and only its
  // first MAX_QUERY_LOG_ERROR_LENGTH characters are kept.
  const errorText = error ? String(error) : undefined
  const persisted = parameters
    ? persistQueryLogValues(query, parameters, errorText, { captureValues: capturesBindingValues(), sensitiveColumns: sensitiveColumns() })
    : { bindings: undefined, error: errorText === undefined ? undefined : queryLogError(errorText, [], []) }

  return {
    query,
    normalized_query: normalizedQuery,
    duration: durationMs,
    connection,
    status,
    error: persisted.error,
    executed_at: sqlDateTime(),
    bindings: persisted.bindings,
    trace: traceInfo?.trace,
    ...(traceInfo?.caller ?? {}),
    memory_usage: memoryUsage().heapUsed / 1024 / 1024, // in MB
  }
}

/**
 * Patterns that look secret-shaped in arbitrary text. We strip these
 * from stack traces before persisting because the trace ends up in
 * `query_logs.trace` and is visible to anyone with read access to that
 * table — including users with the operator dashboard role. Function
 * names and local variable contents can leak API keys, tokens, and
 * credentials when devs (or library code) bake secrets into identifiers.
 *
 * The patterns are intentionally aggressive: false positives just mean
 * an extra `<redacted>` in a trace, which is harmless. The opposite
 * (an unredacted secret in a long-lived audit log) is the bug we're
 * trying to prevent.
 */
const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:sk|pk|rk|api|secret|token|bearer|password|pwd|key)[_-]?[A-Za-z0-9]{12,}/gi,
  /\bsk_(?:live|test)_[A-Za-z0-9]{20,}/g, // Stripe-shaped
  /\bAKIA[0-9A-Z]{16}/g, // AWS access key id
  /\b[A-Za-z0-9_-]{40,}\b(?=\s|$|['"])/g, // long opaque blobs (JWTs, AKSKs)
]

function sanitizeStackTrace(stack: string): string {
  let out = stack
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '<redacted>')
  return out
}

interface QueryTraceInfo {
  trace: string
  caller: Pick<QueryLogRecord, 'model' | 'method' | 'file' | 'line'>
}

// Keep only one bounded, already-sanitized trace. Repeated queries often
// originate from the same call site, but every call still captures its stack.
let lastTraceInfo: QueryTraceInfo | undefined

/**
 * Extract stack trace and caller information
 */
function extractTraceInfo(): QueryTraceInfo {
  try {
    // Get the current stack trace
    const stack = new Error('Stack trace capture').stack || ''
    if (lastTraceInfo?.trace === stack)
      return lastTraceInfo

    // Get the caller information (skipping this file's functions)
    const stackLines = stack.split('\n').slice(1)
    const callerLine = stackLines.find(line => !line.includes('query-logger.ts'))

    let caller = {}

    if (callerLine) {
      // Parse out model/method name and file/line information
      const methodMatch = callerLine.match(/at (.+?) \(/)
      const fileMatch = callerLine.match(/\((.+?):(\d+):(\d+)\)/)

      if (methodMatch && methodMatch[1]) {
        const methodParts = methodMatch[1].split('.')
        caller = {
          model: methodParts.length > 1 ? methodParts[0] : undefined,
          method: methodParts.length > 1 ? methodParts[1] : methodParts[0],
        }
      }

      if (fileMatch && fileMatch[1] && fileMatch[2]) {
        caller = {
          ...caller,
          file: fileMatch[1],
          line: Number.parseInt(fileMatch[2], 10),
        }
      }
    }

    const result = { trace: sanitizeStackTrace(stack), caller }
    // Do not retain secret-bearing originals as cache keys or keep an
    // unbounded custom Error.prepareStackTrace result alive.
    if (result.trace === stack && stack.length <= 8192)
      lastTraceInfo = result
    return result
  }
  catch {
    return { trace: '', caller: {} }
  }
}

/**
 * Enhance the query log with additional analysis
 */
async function enhanceWithQueryAnalysis(logRecord: QueryLogRecord, parameters?: readonly unknown[]): Promise<void> {
  try {
    // Parse the query to get affected tables
    const { tables, type } = parseQuery(logRecord.query)
    logRecord.affected_tables = JSON.stringify(tables || [])

    // If it's a SELECT query, try to get EXPLAIN plan
    if (type === 'SELECT' && config.database?.queryLogging?.analysis?.explainPlan) {
      const explainResult = await getExplainPlan(logRecord.query, parameters)

      if (explainResult) {
        logRecord.explain_plan = explainResult.plan
        logRecord.indexes_used = JSON.stringify(explainResult.indexesUsed || [])
        logRecord.missing_indexes = JSON.stringify(explainResult.missingIndexes || [])

        // Generate optimization suggestions
        if (config.database?.queryLogging?.analysis?.suggestions) {
          logRecord.optimization_suggestions = JSON.stringify(
            generateOptimizationSuggestions(explainResult, logRecord),
          )
        }
      }
    }

    // Try to capture rows affected if available from the connection
    if (type !== 'SELECT') {
      // This will be populated when possible by the database driver
      // in real implementation. For now, it stays undefined.
    }

    // Add tags based on query type and tables
    const tags = [type]

    if (tables && tables.length > 0) {
      tags.push(...tables.map(table => `table:${table}`))
    }

    logRecord.tags = JSON.stringify(tags)
  }
  catch (error) {
    log.debug('Error during query analysis:', error)
  }
}

interface ExplainResult {
  plan: string
  indexesUsed: string[]
  missingIndexes: string[]
}

/**
 * Run EXPLAIN against a SELECT query and parse the output for the
 * driver's "uses index" / "no index" signals.
 *
 * Best-effort: returns null on any error so a flaky EXPLAIN never breaks
 * the request that triggered the query log. The driver-specific parsing
 * is intentionally lenient — we surface plan text verbatim so users can
 * read it even if the heuristic misses.
 */
// Whitelist of dialects we know how to EXPLAIN. Anything outside this
// set short-circuits to null — without the whitelist, a future config
// path that lets `database.default` come from user-controllable input
// (e.g. a multi-tenant DB picker) could let an attacker steer EXPLAIN's
// keyword fragment, which is interpolated directly into the SQL we send.
const EXPLAIN_DIALECTS = new Set(['sqlite', 'turso', 'mysql', 'postgres'])

async function getExplainPlan(query: string, parameters?: readonly unknown[]): Promise<ExplainResult | null> {
  // SQLite & MySQL/PostgreSQL all accept `EXPLAIN <select>` as a prefix.
  // We re-enter `db.unsafe(...)` inside queryLogContext so EXPLAIN itself
  // doesn't end up logged (which would recurse through the slow-query path).
  try {
    const rawDriver = (await import('@stacksjs/config/runtime')).config?.database?.default
    // Turso runs SQLite, so it explains like SQLite.
    const driver = typeof rawDriver === 'string' ? (isLibsqlDriver(rawDriver) ? 'sqlite' : rawDriver) : 'sqlite'
    if (!EXPLAIN_DIALECTS.has(driver)) return null

    let sqlText: string
    if (driver === 'mysql') sqlText = `EXPLAIN FORMAT=JSON ${query}`
    else if (driver === 'postgres') sqlText = `EXPLAIN (FORMAT JSON) ${query}`
    else sqlText = `EXPLAIN QUERY PLAN ${query}`

    const result = parameters && parameters.length > 0
      ? await db.unsafe?.(sqlText, [...parameters])
      : await db.unsafe?.(sqlText)
    if (!result) return null

    const raw = result as UnsafeRowsResult
    const rows = Array.isArray(raw) ? raw : (raw?.rows ?? [])
    const planText = JSON.stringify(rows)

    // Heuristics for missing indexes
    const indexesUsed: string[] = []
    const missingIndexes: string[] = []

    if (driver === 'sqlite') {
      // SQLite EXPLAIN QUERY PLAN rows look like { detail: 'SCAN tablename' }
      // (no index) vs { detail: 'SEARCH tablename USING INDEX idx_x' }.
      for (const row of rows as Array<{ detail?: string }>) {
        const detail = row?.detail || ''
        const idxMatch = detail.match(/USING (?:COVERING )?INDEX (\w+)/i)

        if (idxMatch && idxMatch[1]) {
          indexesUsed.push(idxMatch[1])
        }
        else {
          const scanMatch = detail.match(/^SCAN\s+(\w+)/i)
          if (scanMatch && scanMatch[1]) missingIndexes.push(scanMatch[1])
        }
      }
    }
    else if (driver === 'mysql') {
      // EXPLAIN FORMAT=JSON nests `query_block.table.access_type === 'ALL'` as
      // the "no index" signal. We do a flat scan of the JSON for `key` (used)
      // and `access_type: ALL` (full scan).
      const text = planText

      for (const m of text.matchAll(/"key"\s*:\s*"([^"]+)"/g)) {
        if (m[1]) indexesUsed.push(m[1])
      }

      for (const m of text.matchAll(/"table_name"\s*:\s*"([^"]+)"[^}]*"access_type"\s*:\s*"ALL"/g)) {
        if (m[1]) missingIndexes.push(m[1])
      }
    }
    else if (driver === 'postgres') {
      // PG `EXPLAIN (FORMAT JSON)` returns one row with a Plan tree. The
      // signal we want is `Node Type: Seq Scan` on a relation.
      const text = planText

      for (const m of text.matchAll(/"Index Name"\s*:\s*"([^"]+)"/g)) {
        if (m[1]) indexesUsed.push(m[1])
      }

      for (const m of text.matchAll(/"Node Type"\s*:\s*"Seq Scan"[^}]*"Relation Name"\s*:\s*"([^"]+)"/g)) {
        if (m[1]) missingIndexes.push(m[1])
      }
    }

    return {
      plan: planText.length > 4000 ? `${planText.slice(0, 4000)}…` : planText,
      indexesUsed: Array.from(new Set(indexesUsed)),
      missingIndexes: Array.from(new Set(missingIndexes)),
    }
  }
  catch (err) {
    log.debug('[query-logger] EXPLAIN failed (non-fatal):', err)
    return null
  }
}

/**
 * Generate optimization suggestions based on query analysis
 */
function generateOptimizationSuggestions(explainResult: ExplainResult, logRecord: QueryLogRecord): string[] {
  const suggestions: string[] = []

  // Check for missing indexes
  if (explainResult.missingIndexes && explainResult.missingIndexes.length > 0) {
    suggestions.push(`Consider adding index on ${explainResult.missingIndexes.join(', ')}`)
  }

  // Check for slow queries
  if (logRecord.status === 'slow') {
    suggestions.push('Consider optimizing this query to reduce execution time')

    // Look for SELECT * pattern
    if (logRecord.query.toLowerCase().includes('select *')) {
      suggestions.push('Specify only needed columns instead of using SELECT *')
    }

    // Look for missing LIMIT
    if (!logRecord.query.toLowerCase().includes('limit')) {
      suggestions.push('Consider adding LIMIT clause to reduce result set size')
    }
  }

  return suggestions
}

/**
 * Whether query_logs exists, asked of the catalog so a missing table is an
 * empty answer rather than a failed statement.
 */
async function queryLogTableExists(): Promise<boolean> {
  try {
    const dialect = getDatabaseDialect()
    const sql = dialect === 'postgres'
      ? `SELECT 1 AS present WHERE to_regclass('query_logs') IS NOT NULL`
      : isMysqlWire(dialect)
        ? `SELECT 1 AS present FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'query_logs'`
        : `SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'query_logs'`
    const rows = await db.unsafe(sql).execute() as unknown[]
    return rows.length > 0
  }
  catch {
    return false
  }
}

/**
 * Retention, enforced by the writer.
 *
 * `queryLogging.retention` used to be honoured only by `PruneQueryLogsJob`,
 * which nothing ran: job discovery scans the application's own `app/Jobs`,
 * the default scheduler does not list it, and the job skipped itself whenever
 * logging was off. A production app that logged every query kept every row it
 * ever wrote - ReviewOS reached 39 GB in 25 days (2026-10-31), filled its
 * server's disk and took Postgres down with it.
 *
 * So the process that writes rows also expires them: once after it starts
 * writing and then every `pruneFrequency` hours, in the background, in bounded
 * batches so a long backlog never becomes one enormous DELETE. A retention of
 * zero keeps everything, as documented.
 */
const QUERY_LOG_PRUNE_BATCH = 5000
const QUERY_LOG_PRUNE_PAUSE_MS = 10
let lastQueryLogPrune = 0
let queryLogPruneInFlight: Promise<number> | null = null

/** The `executed_at` before which rows have outlived `retentionDays`, or null to keep everything. */
export function queryLogRetentionCutoff(retentionDays: unknown, now: number = Date.now()): string | null {
  const days = Number(retentionDays ?? 7)
  if (!Number.isFinite(days) || days <= 0)
    return null

  return sqlDateTime(new Date(now - days * 86_400_000))
}

function maybePruneQueryLogs(now: number = Date.now()): void {
  const logging = config.database?.queryLogging
  const cutoff = queryLogRetentionCutoff(logging?.retention, now)
  if (!cutoff || queryLogPruneInFlight)
    return

  const hours = Number(logging?.pruneFrequency ?? 24)
  const interval = (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3_600_000
  if (lastQueryLogPrune && now - lastQueryLogPrune < interval)
    return

  lastQueryLogPrune = now
  queryLogPruneInFlight = queryLogContext.run(true, () => pruneExpiredQueryLogs(cutoff))
    .catch((error) => {
      log.error('Failed to prune expired query logs:', error)
      return 0
    })
    .finally(() => {
      queryLogPruneInFlight = null
    })
}

/** The background prune in progress, so a caller (or a test) can wait for it. */
export function queryLogPruneSettled(): Promise<number> {
  return queryLogPruneInFlight ?? Promise.resolve(0)
}

/**
 * Delete the rows written before `cutoff`, `batch` at a time, and return how
 * many went. Ids are read first and deleted by id, which is the one shape every
 * dialect accepts (MySQL refuses LIMIT inside an IN subquery, PostgreSQL has no
 * DELETE ... LIMIT), and a short pause between batches leaves room for the
 * application's own writes.
 */
export async function pruneExpiredQueryLogs(cutoff: string, batch: number = QUERY_LOG_PRUNE_BATCH): Promise<number> {
  let pruned = 0

  for (;;) {
    const rows = await db
      .selectFrom('query_logs')
      .select(['id'])
      .where('executed_at', '<', cutoff)
      .limit(batch)
      .execute()
    if (rows.length === 0)
      return pruned

    await db.deleteFrom('query_logs').where('id', 'in', rows.map(row => row.id)).execute()
    pruned += rows.length
    if (rows.length < batch)
      return pruned

    await new Promise(resolve => setTimeout(resolve, QUERY_LOG_PRUNE_PAUSE_MS))
  }
}

/**
 * Store the query log in the database
 */
async function storeQueryLogs(logRecords: QueryLogRecord[], reportFailure = true): Promise<'stored' | 'failed' | 'missing'> {
  try {
    const values = logRecords as unknown as Record<string, unknown>[]
    const libsql = isLibsqlDriver(config.database?.default)
    const batch = libsql ? (db as unknown as { sql?: { batch?: (statements: Array<{ sql: string, args: unknown[] }>) => Promise<unknown> } }).sql?.batch : undefined

    if (values.length > 1 && getDatabaseDialect() === 'sqlite' && batch) {
      // Turso / libSQL: an atomic batch on its own server stream. Nothing
      // else can join it, and a failure (including a partial RAISE(FAIL)
      // insert) undoes all of it - what the savepoint below does for a file.
      const columns = Object.keys(values[0]!)
      const identifiers = columns.map(column => `"${column.replaceAll('"', '""')}"`).join(', ')
      const row = `(${columns.map(() => '?').join(', ')})`
      const statement = `INSERT INTO query_logs (${identifiers}) VALUES ${values.map(() => row).join(', ')}`
      const bindings = values.flatMap(value => columns.map(column => value[column] ?? null))
      await batch([{ sql: statement, args: bindings }])
    }
    else if (values.length > 1 && getDatabaseDialect() === 'sqlite' && !libsql) {
      // SQLite shares one connection. An awaited transaction lets unrelated
      // application writes join this batch and be undone by its rollback.
      // Keep the savepoint, INSERT and release synchronous as one operation.
      // The savepoint also protects partial RAISE(FAIL) inserts before retry.
      const columns = Object.keys(values[0]!)
      const identifiers = columns.map(column => `"${column.replaceAll('"', '""')}"`).join(', ')
      const row = `(${columns.map(() => '?').join(', ')})`
      const statement = `INSERT INTO query_logs (${identifiers}) VALUES ${values.map(() => row).join(', ')}`
      const bindings = values.flatMap(value => columns.map(column => value[column] ?? null))
      await serializeSqliteWrite(() => {
        db.unsafe('SAVEPOINT stacks_query_log_batch').executeSync()

        try {
          db.unsafe(statement, bindings).executeSync()
          db.unsafe('RELEASE SAVEPOINT stacks_query_log_batch').executeSync()
        }
        catch (error) {
          try {
            db.unsafe('ROLLBACK TO SAVEPOINT stacks_query_log_batch').executeSync()
          }
          finally {
            try {
              db.unsafe('RELEASE SAVEPOINT stacks_query_log_batch').executeSync()
            }
            catch {
              // If RELEASE also fails, the SQLite transaction guard recovers
              // the connection so the WAL snapshot is not left pinned.
            }
          }

          throw error
        }
      })
    }
    else {
      // Postgres and MySQL (InnoDB) undo a failed INSERT statement as a whole,
      // so a batch needs no transaction to stay all-or-nothing. It must not
      // open one: db.transaction() applies the application's
      // setTransactionDefaults, which ran the app's rollback observers for a
      // missing query_logs table, and an afterCommit that threw sent the
      // committed batch to the per-row retry, storing every row twice.
      // Vitess and SingleStore take this branch too, as they took the
      // single-row one. Whether a multi-row INSERT is all-or-nothing there
      // has not been measured; one that kept part of a batch would have the
      // per-row retry store those rows again.
      await db.insertInto('query_logs').values(values).execute()
    }

    return 'stored'
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)

    if (/no such table|does not exist|doesn't exist/i.test(message) && /query_logs/i.test(message)) {
      if (!queryLogTableMissing)
        log.debug('Query logging will start after the query_logs table is migrated.')
      queryLogTableMissing = true
      return 'missing'
    }

    if (reportFailure)
      log.error('Failed to store query log:', error)
    return 'failed'
  }
}
