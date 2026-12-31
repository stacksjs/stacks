/**
 * SQLite stuck-transaction guard.
 *
 * SQLite shares a single connection per process. An open transaction left
 * behind on that connection pins a WAL read snapshot (so reads return stale
 * data, WAL checkpoints stall, and subsequent writes fail immediately with
 * SQLITE_BUSY_SNAPSHOT), and a failed COMMIT in bun-query-builder 0.6.x leaves
 * its internal transaction depth counter off by one
 * (stacksjs/bun-query-builder#1219).
 *
 * This module checks bun:sqlite's native `inTransaction` flag (an O(1) C-level
 * autocommit read) at transaction boundaries and lazily outside transactions:
 *
 * 1. Before an outermost `db.transaction()` begins: if `inTransaction` is
 *    already true, rolls back (or replaces a file-backed handle) so BEGIN does
 *    not fail with "cannot start a transaction within a transaction".
 * 2. After an outermost `db.transaction()` settles: if `inTransaction` is still
 *    true, rolls back and resets a file-backed handle; if COMMIT itself threw,
 *    resets a file-backed handle so the poisoned depth counter starts fresh.
 * 3. While an async `db.transaction()` stays open: arms an unref'd timer that
 *    warns past `longTransactionWarnMs` without aborting active work.
 * 4. Outside any `db.transaction()`: if `inTransaction` stays open past
 *    `strayTransactionTimeoutMs`, automatically rolls back (and replaces a
 *    file-backed handle if ROLLBACK cannot clear it), both on the next query
 *    and via an unref'd timer so an idle worker still unblocks WAL checkpoints.
 *
 * In-memory SQLite handles (`:memory:` / `mode=memory`) are never replaced,
 * because closing an in-memory handle discards its tables.
 */

export interface SqliteDatabaseHandle {
  readonly inTransaction?: boolean
  readonly filename?: string
  run: (sql: string) => unknown
}

export type SqliteTransactionGuardEventKind
  = | 'leaked-before-transaction'
    | 'leaked-after-transaction'
    | 'commit-failure-reset'
    | 'stray-transaction-recovered'
    | 'long-transaction'

export interface SqliteTransactionGuardEvent {
  kind: SqliteTransactionGuardEventKind
  message: string
  connectionReset: boolean
  rollbackAttempted: boolean
  rollbackSucceeded?: boolean
  durationMs?: number
  queuedCount?: number
}

export interface SqliteTransactionGuardOptions {
  /** Warn when an async SQLite `db.transaction()` stays open longer than this (ms). Set to 0 to disable. Default: 10_000. */
  longTransactionWarnMs?: number
  /** Recover an unmanaged open SQLite transaction after this grace period (ms). Set to 0 to disable. Default: 5_000. */
  strayTransactionTimeoutMs?: number
  /** Optional observer notified on every guard recovery or warning. */
  onEvent?: (event: SqliteTransactionGuardEvent) => void
  /** Suppress default console.warn output when an application handles events via `onEvent`. */
  silent?: boolean
}

export const DEFAULT_LONG_SQLITE_TRANSACTION_WARN_MS = 10_000
export const DEFAULT_STRAY_SQLITE_TRANSACTION_TIMEOUT_MS = 5_000

interface ResolvedGuardOptions {
  longTransactionWarnMs: number
  strayTransactionTimeoutMs: number
  onEvent?: (event: SqliteTransactionGuardEvent) => void
  silent: boolean
}

let guardOptions: ResolvedGuardOptions = {
  longTransactionWarnMs: DEFAULT_LONG_SQLITE_TRANSACTION_WARN_MS,
  strayTransactionTimeoutMs: DEFAULT_STRAY_SQLITE_TRANSACTION_TIMEOUT_MS,
  onEvent: undefined,
  silent: false,
}

interface StrayTransactionTracker {
  instance: object
  database: SqliteDatabaseHandle
  since: number
  timer?: ReturnType<typeof setTimeout>
}

let strayTracker: StrayTransactionTracker | undefined

function normalizeDurationMs(value: number | undefined, fallback: number): number {
  if (value === undefined)
    return fallback
  if (!Number.isFinite(value) || value < 0)
    return fallback

  return value
}

/** Configure thresholds and event handling for the SQLite stuck-transaction guard. */
export function configureSqliteTransactionGuard(options: SqliteTransactionGuardOptions): void {
  guardOptions = {
    longTransactionWarnMs: normalizeDurationMs(options.longTransactionWarnMs, guardOptions.longTransactionWarnMs),
    strayTransactionTimeoutMs: normalizeDurationMs(options.strayTransactionTimeoutMs, guardOptions.strayTransactionTimeoutMs),
    onEvent: 'onEvent' in options ? options.onEvent : guardOptions.onEvent,
    silent: options.silent ?? guardOptions.silent,
  }
}

/** Restore default SQLite transaction guard thresholds and clear any armed stray-transaction timer. */
export function resetSqliteTransactionGuard(): void {
  clearStraySqliteTransaction()
  guardOptions = {
    longTransactionWarnMs: DEFAULT_LONG_SQLITE_TRANSACTION_WARN_MS,
    strayTransactionTimeoutMs: DEFAULT_STRAY_SQLITE_TRANSACTION_TIMEOUT_MS,
    onEvent: undefined,
    silent: false,
  }
}

/** True when the SQLite handle is backed by a file on disk and safe to close and reopen. */
export function isFileBackedSqliteDatabase(database: Pick<SqliteDatabaseHandle, 'filename'> | undefined): boolean {
  const filename = database?.filename
  if (typeof filename !== 'string' || filename.length === 0)
    return false
  if (filename === ':memory:' || filename.startsWith('file::memory:'))
    return false
  if (/[?&]mode=memory(?:&|$)/i.test(filename))
    return false

  return true
}

/** Feature-detect bun-query-builder's underlying `bun:sqlite` `Database` handle. */
export function inspectSqliteDatabase(instance: unknown): SqliteDatabaseHandle | undefined {
  const sql = (instance as { sql?: { _wrapper?: { database?: unknown } } } | null | undefined)?.sql
  const database = sql?._wrapper?.database as Partial<SqliteDatabaseHandle> | undefined
  if (!database || typeof database.run !== 'function' || typeof database.inTransaction !== 'boolean')
    return undefined

  return database as SqliteDatabaseHandle
}

function emitGuardEvent(event: SqliteTransactionGuardEvent): void {
  if (!guardOptions.silent) {
    // eslint-disable-next-line no-console
    console.warn(event.message)
  }

  if (guardOptions.onEvent) {
    try {
      guardOptions.onEvent(event)
    }
    catch {
      // Diagnostic listeners must never interfere with connection recovery.
    }
  }
}

/** Clear any armed stray-transaction timer (called on connection reset, close, or transaction start). */
export function clearStraySqliteTransaction(): void {
  if (strayTracker?.timer !== undefined)
    clearTimeout(strayTracker.timer)
  strayTracker = undefined
}

/**
 * Roll back a leaked open SQLite transaction, and replace a file-backed
 * connection when ROLLBACK cannot clear it or when the caller requests a
 * clean handle. Returns `true` if `resetConnection()` was called.
 */
export function recoverLeakedSqliteTransaction(params: {
  kind: 'leaked-before-transaction' | 'leaked-after-transaction' | 'stray-transaction-recovered'
  database: SqliteDatabaseHandle
  resetConnection: () => void
  durationMs?: number
  resetAfterRollback?: boolean
}): boolean {

  clearStraySqliteTransaction()

  let rollbackError: unknown
  let rollbackSucceeded = false

  try {
    params.database.run('ROLLBACK')
    rollbackSucceeded = !params.database.inTransaction
  }
  catch (error) {
    rollbackError = error
    rollbackSucceeded = !params.database.inTransaction
  }

  const stillOpen = Boolean(params.database.inTransaction)
  const fileBacked = isFileBackedSqliteDatabase(params.database)
  const shouldReset = fileBacked && (stillOpen || params.resetAfterRollback === true)

  if (shouldReset)
    params.resetConnection()

  const reason = params.kind === 'leaked-before-transaction'
    ? 'Found a leaked open SQLite transaction before starting db.transaction()'
    : params.kind === 'leaked-after-transaction'
      ? 'SQLite connection still had an open transaction after db.transaction() ended'
      : `Recovered an unmanaged SQLite transaction that stayed open for ${params.durationMs ?? 0}ms outside db.transaction()`

  const detail = rollbackError instanceof Error
    ? ` (ROLLBACK failed: ${rollbackError.message})`
    : ''
  const action = shouldReset
    ? '; reset the SQLite connection to release the WAL snapshot.'
    : stillOpen
      ? '; ROLLBACK could not clear it and in-memory SQLite cannot be reset without losing tables.'
      : '; rolled back to release the WAL snapshot.'

  emitGuardEvent({
    kind: params.kind,
    message: `[database] ${reason}${detail}${action}`,
    connectionReset: shouldReset,
    rollbackAttempted: true,
    rollbackSucceeded,
    durationMs: params.durationMs,
  })

  return shouldReset
}

/**
 * Recover after a SQLite `COMMIT` threw inside `db.transaction()`.
 *
 * bun-query-builder 0.6.x decrements its internal transaction depth counter
 * twice when `COMMIT` throws (stacksjs/bun-query-builder#1219), leaving later
 * nested transactions broken on that wrapper. Replacing a file-backed
 * connection restores a clean counter while keeping all committed disk data.
 * Returns `true` if `resetConnection()` was called.
 */
export function recoverFailedSqliteCommit(params: {
  database: SqliteDatabaseHandle
  resetConnection: () => void
}): boolean {

  if (params.database.inTransaction) {
    return recoverLeakedSqliteTransaction({
      kind: 'leaked-after-transaction',
      database: params.database,
      resetConnection: params.resetConnection,
      resetAfterRollback: true,
    })
  }

  clearStraySqliteTransaction()

  if (!isFileBackedSqliteDatabase(params.database))
    return false

  params.resetConnection()
  emitGuardEvent({
    kind: 'commit-failure-reset',
    message: '[database] Reset the SQLite connection after a failed COMMIT so subsequent nested transactions start with a clean transaction depth.',
    connectionReset: true,
    rollbackAttempted: false,
  })
  return true
}

/**
 * Check whether an idle SQLite connection is unexpectedly inside a transaction
 * outside `db.transaction()`.
 *
 * Fast path when `!database.inTransaction`: one boolean check and return.
 * When `database.inTransaction` is true outside `db.transaction()`, allows a
 * short grace period (`strayTransactionTimeoutMs`) so manual `BEGIN`/`COMMIT`
 * scripts finish untouched, then rolls back (or resets a file-backed handle)
 * both on subsequent queries and via an unref'd timer if the worker goes idle.
 * Returns `true` if `resetConnection()` was called.
 */
export function checkStraySqliteTransaction(
  instance: object,
  database: SqliteDatabaseHandle,
  deps: {
    isTransactionActive: () => boolean
    isCurrentInstance: (inst: object) => boolean
    resetConnection: () => void
  },
): boolean {
  if (deps.isTransactionActive()) {
    clearStraySqliteTransaction()
    return false
  }

  if (!database.inTransaction) {
    if (strayTracker)
      clearStraySqliteTransaction()
    return false
  }

  const timeoutMs = guardOptions.strayTransactionTimeoutMs
  if (timeoutMs <= 0)
    return false

  const now = Date.now()

  if (!strayTracker || strayTracker.instance !== instance || strayTracker.database !== database) {
    clearStraySqliteTransaction()
    const tracker: StrayTransactionTracker = { instance, database, since: now }
    strayTracker = tracker
    const timer = setTimeout(() => {
      if (strayTracker !== tracker)
        return

      strayTracker = undefined
      if (!deps.isCurrentInstance(instance) || deps.isTransactionActive())
        return
      if (!database.inTransaction)
        return

      recoverLeakedSqliteTransaction({
        kind: 'stray-transaction-recovered',
        database,
        resetConnection: deps.resetConnection,
        durationMs: Date.now() - tracker.since,
      })
    }, timeoutMs)
    if (typeof timer.unref === 'function')
      timer.unref()
    tracker.timer = timer
    return false
  }

  const elapsed = now - strayTracker.since
  if (elapsed >= timeoutMs) {
    return recoverLeakedSqliteTransaction({
      kind: 'stray-transaction-recovered',
      database,
      resetConnection: deps.resetConnection,
      durationMs: elapsed,
    })
  }

  return false
}

/**
 * Arm an unref'd warning timer for an async SQLite `db.transaction()`.
 * Never aborts active work; returns a disposer called when the transaction settles.
 */
export function startLongSqliteTransactionWatchdog(getQueuedCount: () => number): () => void {
  const warnMs = guardOptions.longTransactionWarnMs
  if (warnMs <= 0)
    return () => {}

  const startedAt = Date.now()
  const timer = setTimeout(() => {
    const durationMs = Date.now() - startedAt
    const queuedCount = getQueuedCount()
    const queueNote = queuedCount > 0 ? ` (${queuedCount} queued transaction${queuedCount === 1 ? '' : 's'} waiting)` : ''
    emitGuardEvent({
      kind: 'long-transaction',
      message: `[database] SQLite db.transaction() has been open for ${durationMs}ms${queueNote}; an open SQLite transaction blocks other transactions and pins the WAL snapshot.`,
      connectionReset: false,
      rollbackAttempted: false,
      durationMs,
      queuedCount,
    })
  }, warnMs)
  if (typeof timer.unref === 'function')
    timer.unref()
  return () => {
    clearTimeout(timer)
  }
}
