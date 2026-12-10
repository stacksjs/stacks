import { afterEach, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import {
  checkStraySqliteTransaction,
  configureSqliteTransactionGuard,
  isFileBackedSqliteDatabase,
  recoverFailedSqliteCommit,
  recoverLeakedSqliteTransaction,
  resetSqliteTransactionGuard,
  startLongSqliteTransactionWatchdog,
  type SqliteDatabaseHandle,
  type SqliteTransactionGuardEvent,
} from '../src/sqlite-transaction-guard'

afterEach(() => {
  resetSqliteTransactionGuard()
})

describe('sqlite transaction guard', () => {
  it('distinguishes file-backed SQLite handles from in-memory handles', () => {
    expect(isFileBackedSqliteDatabase({ filename: '/tmp/app.sqlite' })).toBe(true)
    expect(isFileBackedSqliteDatabase({ filename: 'database/stacks.sqlite' })).toBe(true)
    expect(isFileBackedSqliteDatabase({ filename: ':memory:' })).toBe(false)
    expect(isFileBackedSqliteDatabase({ filename: '' })).toBe(false)
    expect(isFileBackedSqliteDatabase({ filename: 'file::memory:?cache=shared' })).toBe(false)
    expect(isFileBackedSqliteDatabase({ filename: 'file:memdb1?mode=memory&cache=shared' })).toBe(false)
    expect(isFileBackedSqliteDatabase(undefined)).toBe(false)
  })

  it('resets a file-backed connection when ROLLBACK throws and leaves inTransaction true', () => {
    const events: SqliteTransactionGuardEvent[] = []
    configureSqliteTransactionGuard({ silent: true, onEvent: event => events.push(event) })

    let resetCount = 0
    const stuckHandle: SqliteDatabaseHandle = {
      filename: '/tmp/stuck.sqlite',
      inTransaction: true,
      run() {
        throw new Error('SQLITE_BUSY: cannot rollback')
      },
    }

    const wasReset = recoverLeakedSqliteTransaction({
      kind: 'leaked-after-transaction',
      database: stuckHandle,
      resetConnection: () => { resetCount++ },
    })

    expect(wasReset).toBe(true)
    expect(resetCount).toBe(1)
    expect(events).toHaveLength(1)
    expect(events[0]?.kind).toBe('leaked-after-transaction')
    expect(events[0]?.rollbackAttempted).toBe(true)
    expect(events[0]?.rollbackSucceeded).toBe(false)
    expect(events[0]?.connectionReset).toBe(true)
    expect(events[0]?.message).toContain('cannot rollback')
  })

  it('never resets an in-memory database even when ROLLBACK fails', () => {
    const events: SqliteTransactionGuardEvent[] = []
    configureSqliteTransactionGuard({ silent: true, onEvent: event => events.push(event) })

    let resetCount = 0
    const memHandle: SqliteDatabaseHandle = {
      filename: ':memory:',
      inTransaction: true,
      run() {
        throw new Error('simulated rollback failure')
      },
    }

    const wasReset = recoverLeakedSqliteTransaction({
      kind: 'leaked-after-transaction',
      database: memHandle,
      resetConnection: () => { resetCount++ },
      resetAfterRollback: true,
    })

    expect(wasReset).toBe(false)
    expect(resetCount).toBe(0)
    expect(events).toHaveLength(1)
    expect(events[0]?.connectionReset).toBe(false)
    expect(events[0]?.message).toContain('in-memory SQLite')
  })

  it('resets a file-backed handle on failed COMMIT and rolls back first if still inTransaction', () => {
    const events: SqliteTransactionGuardEvent[] = []
    configureSqliteTransactionGuard({ silent: true, onEvent: event => events.push(event) })

    let resetCount = 0
    let inTx = true
    const handle: SqliteDatabaseHandle = {
      filename: '/tmp/commit-fail.sqlite',
      get inTransaction() { return inTx },
      run(sql) {
        if (sql === 'ROLLBACK')
          inTx = false
      },
    }

    // Still inTransaction after a failed COMMIT: rolls back AND resets.
    expect(recoverFailedSqliteCommit({
      database: handle,
      resetConnection: () => { resetCount++ },
    })).toBe(true)
    expect(inTx).toBe(false)
    expect(resetCount).toBe(1)
    expect(events[0]?.kind).toBe('leaked-after-transaction')

    // Already rolled back after a failed COMMIT: resets to clear poisoned depth.
    expect(recoverFailedSqliteCommit({
      database: handle,
      resetConnection: () => { resetCount++ },
    })).toBe(true)
    expect(resetCount).toBe(2)
    expect(events[1]?.kind).toBe('commit-failure-reset')
    expect(events[1]?.rollbackAttempted).toBe(false)

    // In-memory handle: never resets.
    expect(recoverFailedSqliteCommit({
      database: { filename: ':memory:', inTransaction: false, run() {} },
      resetConnection: () => { resetCount++ },
    })).toBe(false)
    expect(resetCount).toBe(2)
  })

  it('reports queued count on long async transaction warnings and respects disabled thresholds', async () => {
    const events: SqliteTransactionGuardEvent[] = []
    configureSqliteTransactionGuard({
      silent: true,
      longTransactionWarnMs: 25,
      strayTransactionTimeoutMs: 0,
      onEvent: event => events.push(event),
    })

    // Stray recovery is disabled when strayTransactionTimeoutMs is 0.
    let resetCount = 0
    const leaked: SqliteDatabaseHandle = {
      filename: '/tmp/disabled.sqlite',
      inTransaction: true,
      run() {},
    }
    expect(checkStraySqliteTransaction({}, leaked, {
      isTransactionActive: () => false,
      isCurrentInstance: () => true,
      resetConnection: () => { resetCount++ },
    })).toBe(false)
    await Bun.sleep(40)
    expect(resetCount).toBe(0)
    expect(events).toHaveLength(0)

    // Long transaction watchdog fires with queuedCount and stops when disposed.
    const stopEarly = startLongSqliteTransactionWatchdog(() => 2)
    stopEarly()
    await Bun.sleep(40)
    expect(events).toHaveLength(0)

    const stopLate = startLongSqliteTransactionWatchdog(() => 3)
    await Bun.sleep(45)
    stopLate()
    expect(events).toHaveLength(1)
    expect(events[0]?.kind).toBe('long-transaction')
    expect(events[0]?.queuedCount).toBe(3)
    expect(events[0]?.message).toContain('3 queued transactions waiting')
  })

  it('recovers leaked transactions, protects against failed-commit counter drift, and warns on long async transactions', async () => {
    const fixture = join(import.meta.dir, 'fixtures', 'sqlite-transaction-guard.ts')
    const child = Bun.spawn([process.execPath, '--no-env-file', fixture], {
      cwd: join(import.meta.dir, '..', '..', '..', '..', '..'),
      env: { ...process.env },
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const watchdog = setTimeout(() => child.kill(), 20000)
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])

      expect(exitCode, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain('PASS case-1-stray-query-recovery')
      expect(stdout).toContain('PASS case-2-stray-idle-timer-recovery')
      expect(stdout).toContain('PASS case-3-short-manual-tx-preserved')
      expect(stdout).toContain('PASS case-4-leaked-before-transaction')
      expect(stdout).toContain('PASS case-5-commit-failure-reset-and-queued-nested-tx')
      expect(stdout).toContain('PASS case-6-long-transaction-watchdog')
      expect(stdout).toContain('PASS case-7-memory-not-reset')
      expect(stdout).toContain('sqlite-transaction-guard-ok')
    }
    finally {
      clearTimeout(watchdog)
      child.kill()
    }
  }, 25000)
})
