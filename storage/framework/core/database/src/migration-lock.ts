/**
 * Distributed migration lock (stacksjs/stacks#1876 D-1).
 *
 * Background: `runDatabaseMigration()` reads the `migrations` table and
 * runs new entries — but two concurrent runners (two CI jobs, two app
 * instances on boot, two developer terminals) race against each other.
 * Both read the same state, both run the same migration, both insert
 * the same record. Result: constraint violations, half-applied
 * schemas, or — worst case — data corruption from a migration running
 * twice against a partially-applied schema.
 *
 * Fix: acquire a process-external mutex before reading the migrations
 * table. The mutex shape depends on the driver:
 *
 *   - **PostgreSQL** — session-scoped advisory lock via
 *     `pg_try_advisory_lock(key1, key2)`. Auto-releases on disconnect.
 *   - **MySQL** — named lock via `GET_LOCK('name', timeout)`. Auto-
 *     releases on session end.
 *   - **SQLite** — atomic file creation (`O_CREAT | O_EXCL`) on a
 *     lock file next to the DB. PID + start time written for forensic
 *     debugging. A lock older than 60s is reclaimed only when its owner
 *     process is no longer alive.
 *   - **Turso / libSQL** — a row in the database itself, because the
 *     processes migrating it need not share a filesystem
 *     (`acquireLibsqlMigrationLock`).
 *
 * All three support a short polling loop with backoff: if another
 * process has the lock, we wait up to ~30s before giving up with a
 * clear "another migration is in progress" error. That window is
 * long enough to absorb a slow CI sibling job but short enough that a
 * crashed lock-holder doesn't strand the next deploy forever.
 */

import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import process from 'node:process'
import { userDatabasePath } from '@stacksjs/path'

export type Dialect = 'sqlite' | 'mysql' | 'vitess' | 'postgres'

/**
 * Total time we'll wait for an existing lock-holder to release before
 * giving up. 30s is long enough to absorb a slow concurrent migration
 * (small schemas typically finish in seconds), short enough that a
 * crashed holder doesn't block deploys for minutes.
 */
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Initial backoff between retry attempts. Grows exponentially up to
 * 2000ms. Jitter is added each iteration to keep multiple waiters
 * from synchronizing on the retry boundary.
 */
const INITIAL_BACKOFF_MS = 100
const MAX_BACKOFF_MS = 2000

/**
 * SQLite lock files older than this are eligible for stale-owner checks.
 * The age alone is not enough to reclaim a lock: a migration can
 * legitimately run longer than this, so the recorded owner PID must also
 * be dead. Keep this comfortably larger than DEFAULT_TIMEOUT_MS so a
 * waiter does not reclaim a lock while its owner is still starting up.
 */
const STALE_LOCK_MS = 60_000

/**
 * Stable, dialect-agnostic name. Lives once in code so the lock
 * acquired by a PG migration matches the lock the next PG migration
 * tries to acquire — strings have to be byte-identical for MySQL's
 * `GET_LOCK`, and the int hash for PG must be derived from the same
 * seed.
 */
const LOCK_NAME = 'stacks_migrations'

/**
 * Returned by `acquireMigrationLock()`. Callers MUST invoke `release`
 * in a finally block; the lock is process-external (file, advisory,
 * or named) so leaking it strands future migration runs.
 */
export interface MigrationLockHandle {
  release: () => Promise<void>
}

/**
 * Acquire the distributed migration lock for the given dialect.
 * Returns a handle whose `release()` method MUST be called in a
 * `finally` to free the lock — even on error paths.
 *
 * @param dialect - which database driver is being migrated against
 * @param adminDb - the bun-query-builder connection to issue lock SQL
 *                  through (PG / MySQL). Ignored for SQLite.
 * @param opts.timeoutMs - max time to wait for an existing holder
 * @param opts.sqliteLockPath - override the file path SQLite uses
 *
 * Throws an error if the lock can't be acquired within `timeoutMs`.
 */
export async function acquireMigrationLock(
  dialect: Dialect,
  adminDb: { unsafe: (sql: string) => Promise<unknown> } | null,
  opts: { timeoutMs?: number, sqliteLockPath?: string } = {},
): Promise<MigrationLockHandle> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS

  // Check dialect FIRST so an unsupported value surfaces a clear
  // "unknown dialect" message rather than the misleading "requires a
  // database connection" path.
  if (dialect !== 'sqlite' && dialect !== 'postgres' && dialect !== 'mysql' && dialect !== 'vitess')
    throw new Error(`[migration-lock] unknown dialect: ${String(dialect)}`)

  if (dialect === 'sqlite')
    return acquireSqliteLock(opts.sqliteLockPath, timeoutMs)

  if (!adminDb)
    throw new Error(`[migration-lock] ${dialect} requires a database connection to acquire the lock`)

  if (dialect === 'postgres')
    return acquirePostgresLock(adminDb, timeoutMs)

  return acquireMySqlLock(adminDb, timeoutMs)
}

/**
 * Hash the lock name to a stable 64-bit-ish integer pair for PG's
 * `pg_try_advisory_lock(key1, key2)` two-argument form. Two 32-bit
 * ints give us 2^64 of namespace, dwarfing the chance of accidental
 * collision with any other library that uses advisory locks.
 */
function lockKeysForPostgres(): { key1: number, key2: number } {
  const hash = createHash('sha256').update(LOCK_NAME).digest()
  const key1 = hash.readInt32BE(0)
  const key2 = hash.readInt32BE(4)
  return { key1, key2 }
}

interface LockSession {
  unsafe: (sql: string) => unknown
  release?: () => void | Promise<void>
}

interface LockableDb extends LockSession {
  reserve?: () => LockSession | Promise<LockSession>
  sql?: { reserve?: () => LockSession | Promise<LockSession> }
  client?: { reserve?: () => LockSession | Promise<LockSession> }
}

async function execLockSql(session: LockSession, sql: string): Promise<unknown> {
  const result = session.unsafe(sql)
  if (result && typeof result === 'object' && typeof (result as { execute?: unknown }).execute === 'function')
    return await (result as { execute: () => Promise<unknown> }).execute()

  return await result
}

async function openLockSession(adminDb: LockableDb): Promise<LockSession> {
  if (typeof adminDb.reserve === 'function')
    return await adminDb.reserve()
  // bun-query-builder instances expose the underlying Bun.SQL pool at `.sql` (or `.client`).
  // Reserving a dedicated connection ensures session-scoped advisory/named locks are acquired
  // and released on the exact same physical connection rather than leaking across pooled ones.
  if (adminDb.sql && typeof adminDb.sql.reserve === 'function')
    return await adminDb.sql.reserve()
  if (adminDb.client && typeof adminDb.client.reserve === 'function')
    return await adminDb.client.reserve()

  return adminDb
}

async function acquirePostgresLock(
  adminDb: LockableDb,
  timeoutMs: number,
): Promise<MigrationLockHandle> {
  const { key1, key2 } = lockKeysForPostgres()
  const start = Date.now()
  let backoff = INITIAL_BACKOFF_MS
  const session = await openLockSession(adminDb)

  try {
    while (true) {
      const result = await execLockSql(session, `SELECT pg_try_advisory_lock(${key1}, ${key2}) AS acquired`)
      const acquired = extractFirstBool(result, 'acquired')

      if (acquired) {
        let released = false
        return {
          release: async () => {
            if (released) return

            released = true

            try {
              await execLockSql(session, `SELECT pg_advisory_unlock(${key1}, ${key2})`)
            }
            catch {
              // Best effort. If the connection died we've already lost the
              // lock anyway (advisory locks auto-release on disconnect).
            }
            finally {
              await session.release?.()
            }
          },
        }
      }

      if (Date.now() - start >= timeoutMs)
        throw new Error('[migration-lock] another migration is in progress - could not acquire postgres advisory lock within timeout')

      await sleepWithJitter(backoff)
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
    }
  }
  catch (err) {
    await session.release?.()
    throw err
  }
}

async function acquireMySqlLock(
  adminDb: LockableDb,
  timeoutMs: number,
): Promise<MigrationLockHandle> {
  const start = Date.now()
  let backoff = INITIAL_BACKOFF_MS
  const session = await openLockSession(adminDb)

  try {
    while (true) {
      // MySQL's GET_LOCK returns 1 on success, 0 on timeout, NULL on
      // error. Pass timeout=0 so each attempt returns immediately and
      // our outer loop owns the backoff schedule.
      const result = await execLockSql(session, `SELECT GET_LOCK('${LOCK_NAME}', 0) AS acquired`)
      const acquired = extractFirstInt(result, 'acquired') === 1

      if (acquired) {
        let released = false
        return {
          release: async () => {
            if (released) return

            released = true

            try {
              await execLockSql(session, `SELECT RELEASE_LOCK('${LOCK_NAME}')`)
            }
            catch {
              // Same best-effort rationale as PG.
            }
            finally {
              await session.release?.()
            }
          },
        }
      }

      if (Date.now() - start >= timeoutMs)
        throw new Error('[migration-lock] another migration is in progress - could not acquire MySQL named lock within timeout')

      await sleepWithJitter(backoff)
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
    }
  }
  catch (err) {
    await session.release?.()
    throw err
  }
}

function defaultSqliteLockPath(): string {
  // Project-aware: resolves `<project>/database/.migration.lock`
  // regardless of cwd. The previous `join(process.cwd(), 'database', ...)`
  // ENOENT'd when migrations ran from a package directory (e.g.
  // `bun test` inside storage/framework/core/*), aborting the run.
  return userDatabasePath('.migration.lock')
}

async function acquireSqliteLock(
  lockPath: string | undefined,
  timeoutMs: number,
): Promise<MigrationLockHandle> {
  const path = lockPath ?? defaultSqliteLockPath()
  const start = Date.now()
  let backoff = INITIAL_BACKOFF_MS

  while (true) {
    const token = randomUUID()

    if (tryCreateLockFile(path, token)) {
      let released = false
      return {
        release: async () => {
          if (released) return

          released = true

          try {
            // Verify we still own the lock file before unlinking it so a
            // stalled holder cannot delete a peer's freshly reclaimed lock.
            const raw = readFileSync(path, 'utf8')
            const parsed = JSON.parse(raw) as { token?: unknown }
            if (parsed.token !== token)
              return

            unlinkSync(path)
          }
          catch {
            // Lock file already gone or unreadable — nothing more to do.
          }
        },
      }
    }

    // Lock file exists. If its owner has exited (or, when the owner is
    // unreadable, the file is older than STALE_LOCK_MS), reclaim and retry.
    reclaimIfStale(path)

    if (Date.now() - start >= timeoutMs)
      throw new Error(`[migration-lock] another migration is in progress - lock file ${path} held within timeout`)

    await sleepWithJitter(backoff)
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
  }
}

/**
 * Try to create the lock file atomically via `O_CREAT | O_EXCL`. POSIX
 * guarantees this either creates the file or fails with EEXIST — no
 * TOCTOU window between "check if exists" and "create". The file body
 * captures the holder's PID and start time for forensic debugging
 * when a deploy gets stuck and someone has to look at what's holding it.
 */
function tryCreateLockFile(path: string, token: string): boolean {
  try {
    const fd = openSync(path, 'wx')

    try {
      const payload = JSON.stringify({ pid: process.pid, host: hostname(), token, startedAt: new Date().toISOString() })
      writeFileSync(fd, Buffer.from(payload, 'utf8'))
    }
    finally {
      closeSync(fd)
    }

    return true
  }
  catch (e) {
    if ((e as { code?: string }).code === 'EEXIST') return false
    // Anything other than "already exists" is a real problem — surface it.
    throw e
  }
}

function reclaimIfStale(path: string): void {
  try {
    // A recorded owner that has exited cannot be holding the lock, whatever
    // its age: reclaim it now rather than make every waiter time out first
    // (a crashed test run blocked the next one for STALE_LOCK_MS, longer
    // than DEFAULT_TIMEOUT_MS). Only a lock whose owner cannot be read (a
    // legacy file, or one caught between create and write) waits for age.
    const owner = lockOwner(path)
    if (owner === 'alive') return
    if (owner === 'unknown' && Date.now() - statSync(path).mtimeMs <= STALE_LOCK_MS) return

    try {
      unlinkSync(path)
    }
    catch {
      // Lost the race to another reclaimer - fine, they'll be the
      // ones to acquire next iteration.
    }
  }
  catch {
    // File was deleted between our open-attempt and the stat — fine,
    // next loop iteration will see it gone.
  }
}

/**
 * Check the PID written by the lock holder. `kill(pid, 0)` does not send a
 * signal; it only asks the OS whether that PID currently exists. EPERM also
 * means the process exists, just without permission to signal it.
 *
 * A PID only means something on the host that wrote it (two containers
 * sharing a database volume see each other's PIDs as dead), so a lock
 * written elsewhere, a malformed or legacy file without a host, and one
 * read between its creation and the write of its payload are `unknown`:
 * age-based recovery remains available for those.
 */
function lockOwner(path: string): 'alive' | 'dead' | 'unknown' {
  let pid: unknown
  let host: unknown

  try {
    ({ pid, host } = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown, host?: unknown })
  }
  catch {
    return 'unknown'
  }

  if (host !== hostname())
    return 'unknown'
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0)
    return 'unknown'

  try {
    process.kill(pid, 0)
    return 'alive'
  }
  catch (error) {
    return (error as { code?: string }).code === 'EPERM' ? 'alive' : 'dead'
  }
}

/**
 * Sleep with up to 25% jitter. Jitter keeps multiple waiters from
 * synchronizing on the same backoff schedule (which would amplify
 * contention).
 */
function sleepWithJitter(ms: number): Promise<void> {
  const jittered = ms * (1 + Math.random() * 0.25)
  return new Promise(resolve => setTimeout(resolve, jittered))
}

/**
 * bun-query-builder's `unsafe()` returns different shapes depending
 * on driver (array of rows for one driver, `{ rows: [...] }` for
 * another). Walk both shapes to pluck the first column value out.
 */
function extractFirstBool(result: unknown, column: string): boolean {
  const row = pluckFirstRow(result)
  if (!row) return false

  const value = firstColumnValue(row, column)
  return value === true || value === 1 || value === '1' || value === 't'
}

function extractFirstInt(result: unknown, column: string): number | null {
  const row = pluckFirstRow(result)
  if (!row) return null

  const value = firstColumnValue(row, column)
  if (typeof value === 'number') return value
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number.parseInt(value, 10)

  return null
}

/**
 * Vitess may discard an alias on scalar functions and return the expression
 * itself as the field name (for example `get_lock('name', 0)`). The lock
 * queries select exactly one value, so falling back to that sole field keeps
 * the parser driver-agnostic without accepting an ambiguous multi-column row.
 */
function firstColumnValue(row: unknown, column: string): unknown {
  if (!row || typeof row !== 'object') return undefined

  const record = row as Record<string, unknown>
  if (column in record) return record[column]

  const values = Object.values(record)
  return values.length === 1 ? values[0] : undefined
}

function pluckFirstRow(result: unknown): unknown {
  if (!result) return null
  if (Array.isArray(result)) return result[0]
  if (typeof result === 'object' && 'rows' in result && Array.isArray((result as { rows: unknown[] }).rows))
    return (result as { rows: unknown[] }).rows[0]

  return null
}

/** The table the libSQL lock lives in. */
export const LIBSQL_LOCK_TABLE = 'stacks_migration_lock'

/** How often a held libSQL lock proves its holder is alive. */
const LIBSQL_HEARTBEAT_MS = 15_000

interface LockStatementRunner {
  unsafe: (sql: string, params?: unknown[]) => PromiseLike<unknown> | unknown
}

/**
 * The migration lock for a libSQL (Turso) database.
 *
 * A lock FILE only serialises processes on one machine, and a Turso database
 * is reached from many: two deploy hosts migrating at once would both get a
 * local file and both run the batch. There is no advisory-lock primitive to
 * borrow either, so the lock is a row in the database itself - the one thing
 * every migrating process shares. Inserting it is atomic (the name is the
 * primary key), the holder refreshes it while working, and a row nobody has
 * refreshed for {@link STALE_LOCK_MS} belongs to a process that died and is
 * cleared by the next one to try.
 */
export async function acquireLibsqlMigrationLock(
  adminDb: LockStatementRunner,
  opts: { timeoutMs?: number, staleMs?: number, heartbeatMs?: number } = {},
): Promise<MigrationLockHandle> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const staleMs = opts.staleMs ?? STALE_LOCK_MS
  const heartbeatMs = opts.heartbeatMs ?? LIBSQL_HEARTBEAT_MS
  const holder = `${hostname()}:${process.pid}:${randomUUID()}`
  const run = async (sql: string, params: unknown[] = []): Promise<unknown> => await adminDb.unsafe(sql, params)

  await run(`CREATE TABLE IF NOT EXISTS "${LIBSQL_LOCK_TABLE}" (name TEXT PRIMARY KEY, holder TEXT NOT NULL, heartbeat_at INTEGER NOT NULL)`)

  const start = Date.now()
  let backoff = INITIAL_BACKOFF_MS

  while (true) {
    await run(`DELETE FROM "${LIBSQL_LOCK_TABLE}" WHERE name = ? AND heartbeat_at < ?`, [LOCK_NAME, Date.now() - staleMs])
    await run(`INSERT INTO "${LIBSQL_LOCK_TABLE}" (name, holder, heartbeat_at) VALUES (?, ?, ?) ON CONFLICT (name) DO NOTHING`, [LOCK_NAME, holder, Date.now()])
    const rows = await run(`SELECT holder FROM "${LIBSQL_LOCK_TABLE}" WHERE name = ?`, [LOCK_NAME])
    const current = Array.isArray(rows) ? (rows[0] as { holder?: unknown } | undefined)?.holder : undefined

    if (current === holder) {
      const heartbeat = setInterval(() => {
        void Promise.resolve(run(`UPDATE "${LIBSQL_LOCK_TABLE}" SET heartbeat_at = ? WHERE name = ? AND holder = ?`, [Date.now(), LOCK_NAME, holder])).catch(() => {})
      }, heartbeatMs)
      ;(heartbeat as { unref?: () => void }).unref?.()

      let released = false
      return {
        release: async () => {
          if (released) return

          released = true
          clearInterval(heartbeat)

          try {
            await run(`DELETE FROM "${LIBSQL_LOCK_TABLE}" WHERE name = ? AND holder = ?`, [LOCK_NAME, holder])
          }
          catch {
            // Best effort: an unreleased row goes stale and the next run
            // clears it.
          }
        },
      }
    }

    if (Date.now() - start >= timeoutMs)
      throw new Error(`[migration-lock] another migration is in progress - the libSQL lock row in "${LIBSQL_LOCK_TABLE}" was held within timeout`)

    await sleepWithJitter(backoff)
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
  }
}
