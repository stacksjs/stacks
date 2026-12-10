import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'stacks-sqlite-tx-guard-'))
const dbPath = join(dir, 'guard.sqlite')

process.env.APP_ENV = 'test'
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = dbPath

const databaseMod = await import('../../src/utils') as Record<string, any>
const {
  closeDatabaseConnection,
  db,
  ensureDatabaseConfigLoaded,
  initializeDbConfig,
} = databaseMod

const configureSqliteTransactionGuard = databaseMod.configureSqliteTransactionGuard as
  | ((options: {
    longTransactionWarnMs?: number
    strayTransactionTimeoutMs?: number
    onEvent?: (event: any) => void
  }) => void)
  | undefined
const resetSqliteTransactionGuard = databaseMod.resetSqliteTransactionGuard as (() => void) | undefined

function assert(condition: unknown, message: string): asserts condition {
  if (!condition)
    throw new Error(`ASSERTION FAILED: ${message}`)
}

const events: any[] = []
let writer: Database | undefined

try {
  await ensureDatabaseConfigLoaded()
  initializeDbConfig({
    app: { env: 'test' },
    database: {
      default: 'sqlite',
      connections: { sqlite: { database: dbPath } },
    },
  })

  assert(typeof configureSqliteTransactionGuard === 'function', 'configureSqliteTransactionGuard must be exported')
  assert(typeof resetSqliteTransactionGuard === 'function', 'resetSqliteTransactionGuard must be exported')

  configureSqliteTransactionGuard({
    strayTransactionTimeoutMs: 50,
    longTransactionWarnMs: 50,
    onEvent: event => events.push(event),
  })

  await db.unsafe(`
    CREATE TABLE items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL
    )
  `).execute()
  await db.unsafe(`
    CREATE TABLE parents (
      id INTEGER PRIMARY KEY
    )
  `).execute()
  await db.unsafe(`
    CREATE TABLE children (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_id INTEGER NOT NULL REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED
    )
  `).execute()
  await db.insertInto('items').values({ name: 'v1' }).execute()

  writer = new Database(dbPath)
  writer.run('PRAGMA journal_mode = WAL')
  writer.run('PRAGMA busy_timeout = 5000')

  // Case 1: Stray unmanaged transaction pinning a WAL snapshot recovers on the
  // next query once the grace period passes, unblocking checkpoints and writes.
  events.length = 0
  db.unsafe('BEGIN').executeSync()
  const pinnedRow = db.selectFrom('items').where('id', '=', 1).first() as any
  assert(pinnedRow?.name === 'v1', `Case 1 expected v1 while pinned, got ${JSON.stringify(pinnedRow)}`)

  writer.run("UPDATE items SET name = 'v2' WHERE id = 1")
  const staleRow = db.selectFrom('items').where('id', '=', 1).first() as any
  assert(staleRow?.name === 'v1', `Case 1 expected stale snapshot v1 before timeout, got ${JSON.stringify(staleRow)}`)

  await Bun.sleep(90)
  const freshRow = db.selectFrom('items').where('id', '=', 1).first() as any
  assert(freshRow?.name === 'v2', `Case 1 expected fresh v2 after stray recovery, got ${JSON.stringify(freshRow)}`)
  assert(events.some(e => e.kind === 'stray-transaction-recovered'), `Case 1 expected stray-transaction-recovered event, got ${JSON.stringify(events)}`)

  const ckpt1 = writer.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as any
  assert(ckpt1?.busy === 0 && ckpt1?.log === 0, `Case 1 expected unblocked WAL checkpoint, got ${JSON.stringify(ckpt1)}`)

  // Writes must work again (no SQLITE_BUSY_SNAPSHOT).
  db.updateTable('items').set({ name: 'v2-updated' }).where('id', '=', 1).execute()
  assert((writer.query('SELECT name FROM items WHERE id = 1').get() as any)?.name === 'v2-updated', 'Case 1 expected write to succeed after recovery')
  console.log('PASS case-1-stray-query-recovery')

  // Case 2: Stray unmanaged transaction recovers even on an IDLE worker via
  // the unref'd timer, unblocking WAL checkpoints for other connections.
  events.length = 0
  db.unsafe('BEGIN').executeSync()
  const pinnedIdle = db.selectFrom('items').where('id', '=', 1).first() as any
  assert(pinnedIdle?.name === 'v2-updated', `Case 2 expected v2-updated while pinned, got ${JSON.stringify(pinnedIdle)}`)

  writer.run("UPDATE items SET name = 'v3' WHERE id = 1")
  // No queries arrive on `db`; wait for the unref'd timer to heal the idle worker.
  await Bun.sleep(110)

  const ckpt2 = writer.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as any
  assert(ckpt2?.busy === 0 && ckpt2?.log === 0, `Case 2 expected idle worker timer to unblock WAL checkpoint, got ${JSON.stringify(ckpt2)}`)
  assert(events.some(e => e.kind === 'stray-transaction-recovered'), `Case 2 expected stray-transaction-recovered event, got ${JSON.stringify(events)}`)
  const afterIdle = db.selectFrom('items').where('id', '=', 1).first() as any
  assert(afterIdle?.name === 'v3', `Case 2 expected fresh v3 after idle recovery, got ${JSON.stringify(afterIdle)}`)
  console.log('PASS case-2-stray-idle-timer-recovery')

  // Case 3: A legitimate short manual BEGIN/COMMIT within the grace period
  // finishes cleanly without tripping the guard.
  events.length = 0
  configureSqliteTransactionGuard({
    strayTransactionTimeoutMs: 500,
    longTransactionWarnMs: 50,
    onEvent: event => events.push(event),
  })
  await db.unsafe('BEGIN').execute()
  await db.insertInto('items').values({ name: 'manual-ok' }).execute()
  await db.unsafe('COMMIT').execute()
  const manualRow = db.selectFrom('items').where('name', '=', 'manual-ok').first() as any
  assert(manualRow?.name === 'manual-ok', 'Case 3 expected manual BEGIN/COMMIT to commit')
  assert(events.length === 0, `Case 3 expected no guard events for short manual tx, got ${JSON.stringify(events)}`)
  console.log('PASS case-3-short-manual-tx-preserved')

  // Case 4: A leaked transaction right before a new top-level db.transaction()
  // is rolled back immediately so the new transaction succeeds instead of
  // failing with "cannot start a transaction within a transaction".
  events.length = 0
  db.unsafe('BEGIN').executeSync()
  db.selectFrom('items').where('id', '=', 1).first()
  const syncResult = db.transaction((tx: any) => {
    tx.insertInto('items').values({ name: 'after-pre-tx-cleanup' }).execute()
    return 'sync-committed'
  })
  assert(!(syncResult && typeof (syncResult as any).then === 'function'), 'Case 4 expected synchronous db.transaction() to answer in place')
  assert(syncResult === 'sync-committed', `Case 4 expected sync-committed, got ${String(syncResult)}`)
  assert(events.some(e => e.kind === 'leaked-before-transaction'), `Case 4 expected leaked-before-transaction event, got ${JSON.stringify(events)}`)
  const preCleanupRow = db.selectFrom('items').where('name', '=', 'after-pre-tx-cleanup').first() as any
  assert(preCleanupRow?.name === 'after-pre-tx-cleanup', 'Case 4 expected committed row after pre-tx cleanup')
  console.log('PASS case-4-leaked-before-transaction')

  // Case 5: Failed COMMIT (bun-query-builder#1219 double-decrement bug) on a
  // file-backed SQLite database resets the poisoned connection, re-applies all
  // bootstrap pragmas, and lets a concurrently queued db.transaction() with a
  // nested savepoint commit cleanly on the replacement connection.
  events.length = 0
  const t1 = db.transaction(async (tx: any) => {
    await tx.insertInto('children').values({ parent_id: 999 }).execute()
    await Bun.sleep(20)
  })
  const t2 = db.transaction(async (tx: any) => {
    await tx.insertInto('items').values({ name: 'queued-outer' }).execute()
    return await db.transaction(async (inner: any) => {
      await inner.insertInto('items').values({ name: 'queued-inner' }).execute()
      return 'nested-after-commit-fail-ok'
    })
  })

  const [r1, r2] = await Promise.allSettled([t1, t2])
  assert(r1.status === 'rejected' && /FOREIGN KEY constraint failed/i.test(String(r1.reason)), `Case 5 expected t1 FK commit error, got ${JSON.stringify(r1)}`)
  assert(r2.status === 'fulfilled' && r2.value === 'nested-after-commit-fail-ok', `Case 5 expected t2 nested tx to succeed on fresh connection, got ${JSON.stringify(r2)}`)
  assert(events.some(e => e.kind === 'commit-failure-reset' && e.connectionReset === true), `Case 5 expected commit-failure-reset event, got ${JSON.stringify(events)}`)

  const queuedOuter = db.selectFrom('items').where('name', '=', 'queued-outer').first() as any
  const queuedInner = db.selectFrom('items').where('name', '=', 'queued-inner').first() as any
  assert(queuedOuter?.name === 'queued-outer' && queuedInner?.name === 'queued-inner', 'Case 5 expected both queued rows committed')

  // Verify bootstrap pragmas were re-applied on the replaced connection.
  const cacheRows = await db.unsafe('PRAGMA cache_size').execute()
  const fkRows = await db.unsafe('PRAGMA foreign_keys').execute()
  assert(cacheRows[0]?.cache_size === -16000, `Case 5 expected cache_size -16000 after reset, got ${JSON.stringify(cacheRows)}`)
  assert(fkRows[0]?.foreign_keys === 1, `Case 5 expected foreign_keys 1 after reset, got ${JSON.stringify(fkRows)}`)
  console.log('PASS case-5-commit-failure-reset-and-queued-nested-tx')

  // Case 6: Long-running async db.transaction() logs a warning without aborting
  // the active transaction, and commits normally.
  events.length = 0
  configureSqliteTransactionGuard({
    strayTransactionTimeoutMs: 500,
    longTransactionWarnMs: 40,
    onEvent: event => events.push(event),
  })
  const longResult = await db.transaction(async (tx: any) => {
    await Bun.sleep(90)
    await tx.insertInto('items').values({ name: 'long-tx-ok' }).execute()
    return 'long-ok'
  })
  assert(longResult === 'long-ok', 'Case 6 expected long async tx to return long-ok')
  const longEvent = events.find(e => e.kind === 'long-transaction')
  assert(longEvent && longEvent.durationMs >= 35, `Case 6 expected long-transaction warning event, got ${JSON.stringify(events)}`)
  const longRow = db.selectFrom('items').where('name', '=', 'long-tx-ok').first() as any
  assert(longRow?.name === 'long-tx-ok', 'Case 6 expected long async tx row committed')
  console.log('PASS case-6-long-transaction-watchdog')

  // Case 7: :memory: database is NEVER replaced by recovery (tables survive).
  events.length = 0
  await closeDatabaseConnection()
  initializeDbConfig({
    app: { env: 'test' },
    database: {
      default: 'sqlite',
      connections: { sqlite: { database: ':memory:' } },
    },
  })
  configureSqliteTransactionGuard({
    strayTransactionTimeoutMs: 40,
    longTransactionWarnMs: 500,
    onEvent: event => events.push(event),
  })
  await db.unsafe('CREATE TABLE mem_keep (id INTEGER PRIMARY KEY, val TEXT)').execute()
  await db.unsafe('CREATE TABLE mem_p (id INTEGER PRIMARY KEY)').execute()
  await db.unsafe('CREATE TABLE mem_c (id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES mem_p(id) DEFERRABLE INITIALLY DEFERRED)').execute()
  await db.insertInto('mem_keep').values({ id: 1, val: 'still-here' }).execute()

  // Stray tx on :memory: -> rolled back in place, NOT reset.
  db.unsafe('BEGIN').executeSync()
  db.selectFrom('mem_keep').where('id', '=', 1).first()
  await Bun.sleep(80)
  const memAfterStray = db.selectFrom('mem_keep').where('id', '=', 1).first() as any
  assert(memAfterStray?.val === 'still-here', 'Case 7 expected :memory: table to survive stray tx recovery')
  assert(events.some(e => e.kind === 'stray-transaction-recovered' && e.connectionReset === false), `Case 7 expected rollback without reset on :memory:, got ${JSON.stringify(events)}`)

  // Failed COMMIT on :memory: -> NOT reset, table survives.
  let memCommitErr: unknown
  try {
    await db.transaction(async (tx: any) => {
      await tx.insertInto('mem_c').values({ id: 1, p_id: 999 }).execute()
    })
  }
  catch (err) {
    memCommitErr = err
  }
  assert(memCommitErr && /FOREIGN KEY constraint failed/i.test(String(memCommitErr)), 'Case 7 expected FK error on :memory: commit')
  const memAfterCommitFail = db.selectFrom('mem_keep').where('id', '=', 1).first() as any
  assert(memAfterCommitFail?.val === 'still-here', 'Case 7 expected :memory: table to survive failed commit')
  console.log('PASS case-7-memory-not-reset')

  resetSqliteTransactionGuard()
  console.log('sqlite-transaction-guard-ok')
}
finally {
  resetSqliteTransactionGuard?.()
  writer?.close()
  await closeDatabaseConnection()
  rmSync(dir, { recursive: true, force: true })
}
