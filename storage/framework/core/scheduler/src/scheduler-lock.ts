/**
 * Distributed scheduler lock (stacksjs/stacks#1877 Cr-3, Cr-2).
 *
 * Background: `Schedule.acquireLock()` used a per-instance filesystem
 * lock. That works for `withoutOverlapping()` against a single
 * process, but `onOneServer()` claims to serialize across the entire
 * cluster — and silently no-ops the moment you scale past one
 * instance, because each instance has its own lock directory and
 * neither sees the other's state.
 *
 * Fix: pair the file lock with a DB-backed advisory lock when a SQL
 * connection is available. Mirrors the migration-lock module from
 * `@stacksjs/database` (stacksjs/stacks#1876 D-1):
 *
 *   - **PostgreSQL** — `pg_try_advisory_lock(key)`, session-scoped
 *     so a crashed holder's lock auto-releases on disconnect.
 *   - **MySQL** — `GET_LOCK('name', 0)`, same auto-release.
 *   - **SQLite** — falls back to the file lock (SQLite is
 *     single-writer anyway; multi-instance SQLite is its own bug).
 *
 * The file lock is still acquired alongside the DB lock so
 * intra-process overlap is also caught — DB lock costs a round-trip
 * each tick, file lock is essentially free for the common case where
 * the previous tick's task hasn't finished yet.
 *
 * Lock body shape: `{ acquiredAt: <ms wall>, monotonicStart: <ms perf>, holder: <pid> }`
 * stored as JSON inside the file. The monotonic-start is used to
 * compute lock age robustly against NTP clock shifts (Cr-2) — if
 * `Date.now() - acquiredAt` ever goes negative, we trust the
 * monotonic value or fail safe (treat the lock as held).
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { frameworkPath } from '@stacksjs/path'

export type Dialect = 'sqlite' | 'mysql' | 'postgres'

export interface SchedulerLockHandle {
  release: () => Promise<void>
}

export interface LockFileBody {
  token: string
  acquiredAt: number
  monotonicStart: number
  holder: number
  /** The machine and process start time behind `holder`, since a PID alone is reused. */
  host?: string
  processStartedAt?: number
}

const PROCESS_STARTED_AT = Math.round(performance.timeOrigin)

/**
 * Whether the process that wrote this lock is certainly gone.
 *
 * A task that was running when its process was killed never releases its lock,
 * and used to be skipped as "still running" until the lock expired, a day
 * later by default. Only a process on this machine can be asked about; for any
 * other the expiry decides, as before.
 */
export function lockHolderIsGone(body: Partial<LockFileBody>): boolean {
  const { holder, host, processStartedAt } = body
  if (host !== hostname() || typeof holder !== 'number' || !Number.isSafeInteger(holder) || holder < 1)
    return false
  // Our own PID with another start time: a restarted container, where every
  // process is PID 1.
  if (holder === process.pid)
    return typeof processStartedAt === 'number' && processStartedAt !== PROCESS_STARTED_AT

  try {
    process.kill(holder, 0)
    return false
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

const KEY_PREFIX = 'stacks_scheduler'

/**
 * Compute the lock age robustly against NTP clock shifts (Cr-2).
 * Uses the wall-clock delta as the primary source but clamps to 0
 * when it goes negative (NTP corrected the clock backward) — failing
 * safe in the direction of "the holder still owns the lock."
 */
function safeLockAgeMs(body: LockFileBody): number {
  const delta = Date.now() - body.acquiredAt
  if (delta < 0) return 0

  return delta
}

/**
 * The file a task's lock lives in.
 *
 * The task name went into the path as is, and a command task is named after
 * its command: `command-./backup.sh` pointed into a `command-.` directory that
 * did not exist, every write failed, the lock was never acquired, and the task
 * was skipped as "overlapping" on every tick - it never ran. Anything outside
 * a plain file-name alphabet is replaced, and a short hash of the full name
 * keeps two names that sanitize alike from sharing a lock.
 */
export function lockFileName(taskName: string): string {
  const readable = taskName.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '_').slice(0, 80)
  const digest = createHash('sha256').update(taskName).digest('hex').slice(0, 12)
  return `${readable}-${digest}.lock`
}

/**
 * Try to acquire a distributed scheduler lock for `taskName`. The
 * lock is two-layered:
 *   1. **DB advisory lock** (PG/MySQL) — serializes across the cluster.
 *   2. **File lock** — serializes within the local process and
 *      provides a fallback when the DB connection isn't available.
 *
 * Returns a handle whose `release()` MUST be called in a finally so
 * the lock doesn't leak. Returns `null` (not an error) when the lock
 * can't be acquired — scheduler tasks SKIP rather than throw on
 * lock contention.
 *
 * @param taskName - human-readable name (logged + used in lock key)
 * @param expiryMs - file-lock staleness threshold; matches the
 *                   pre-fix overlapExpiresAfterMinutes semantics
 * @param dialect - SQL dialect from `getDialect()`; when 'sqlite' or
 *                  `null` the function uses file-lock-only mode
 * @param adminDb - bun-query-builder connection for advisory SQL;
 *                  `null` falls back to file-lock-only
 * @param lockDir - file-lock directory; default is the project's `storage/framework/locks`
 */
export interface LockSession {
  unsafe: (sql: string) => Promise<unknown>
  release?: () => void | Promise<void>
}

export interface LockableDb extends LockSession {
  reserve?: () => LockSession | Promise<LockSession>
}

interface SharedPgLockHolder {
  session: LockSession | null
  heldTasks: Set<string>
  chain: Promise<void>
}

const sharedPgLockHolders = new WeakMap<LockableDb, SharedPgLockHolder>()

function getSharedPgLockHolder(adminDb: LockableDb): SharedPgLockHolder {
  let holder = sharedPgLockHolders.get(adminDb)
  if (!holder) {
    holder = { session: null, heldTasks: new Set(), chain: Promise.resolve() }
    sharedPgLockHolders.set(adminDb, holder)
  }
  return holder
}

function enqueuePgLockOp<T>(holder: SharedPgLockHolder, op: () => Promise<T>): Promise<T> {
  const next = holder.chain.then(op, op)
  holder.chain = next.then(() => {}, () => {})
  return next
}

export async function acquireSchedulerLock(
  taskName: string,
  expiryMs: number,
  dialect: Dialect | null,
  adminDb: LockableDb | null,
  lockDir?: string,
): Promise<SchedulerLockHandle | null> {
  const resolvedDir = lockDir ?? frameworkPath('locks')
  const lockFile = join(resolvedDir, lockFileName(taskName))

  if (!existsSync(resolvedDir)) {
    mkdirSync(resolvedDir, { recursive: true })
  }

  // Step 1: try the DB advisory lock if a SQL dialect + connection
  // are available. Note we skip the DB path for SQLite (single-writer
  // anyway) — multi-instance SQLite would have its own bigger
  // problems before we got here.
  let dbReleased = false
  let dbRelease: (() => Promise<void>) | null = null

  if (adminDb && dialect === 'postgres') {
    // Multiplex all PostgreSQL advisory locks for this process onto a single
    // shared reserved connection so concurrent `.onOneServer()` ticks never
    // exhaust a small application connection pool (e.g. `pool.max = 4`).
    const holder = getSharedPgLockHolder(adminDb)
    const acquired = await enqueuePgLockOp(holder, async () => {
      // PG advisory locks are re-entrant within the same session; guard
      // intra-process overlap explicitly before calling pg_try_advisory_lock.
      if (holder.heldTasks.has(taskName))
        return false

      if (!holder.session) {
        holder.session = typeof adminDb.reserve === 'function'
          ? await adminDb.reserve()
          : adminDb
      }

      try {
        const ok = await tryDbLock(taskName, 'postgres', holder.session)
        if (!ok) {
          if (holder.heldTasks.size === 0) {
            const stale = holder.session
            holder.session = null
            await stale.release?.()
          }
          return false
        }
        holder.heldTasks.add(taskName)
        return true
      }
      catch (err) {
        const broken = holder.session
        holder.session = null
        holder.heldTasks.clear()
        // A client's release may answer at once, or later.
        try { await broken?.release?.() }
        catch {}
        throw err
      }
    })

    if (!acquired)
      return null

    dbRelease = async () => {
      if (dbReleased) return
      dbReleased = true
      await enqueuePgLockOp(holder, async () => {
        const session = holder.session
        holder.heldTasks.delete(taskName)
        if (session) {
          try {
            await releaseDbLock(taskName, 'postgres', session).catch(() => {})
          }
          finally {
            if (holder.heldTasks.size === 0) {
              holder.session = null
              // A client's release may answer at once, or later.
              try { await session.release?.() }
              catch {}
            }
          }
        }
      })
    }
  }
  else if (adminDb && dialect === 'mysql') {
    const session: LockSession = typeof adminDb.reserve === 'function'
      ? await adminDb.reserve()
      : adminDb
    let acquired = false

    try {
      acquired = await tryDbLock(taskName, dialect, session)
    }
    catch (err) {
      await session.release?.()
      throw err
    }

    if (!acquired) {
      await session.release?.()
      return null
    }

    dbRelease = async () => {
      if (dbReleased) return

      dbReleased = true

      try {
        await releaseDbLock(taskName, dialect, session).catch(() => {
          // Advisory locks auto-release on disconnect; if release
          // fails we're either disconnected (lock already gone) or
          // the connection is sick. Either way, not actionable here.
        })
      }
      finally {
        await session.release?.()
      }
    }
  }

  // Step 2: file lock. Two-tier so intra-process overlap is also
  // caught cheaply. If we got the DB lock above but fail the file
  // lock here, we release the DB lock and return null.
  const fileBody: LockFileBody = {
    token: randomUUID(),
    acquiredAt: Date.now(),
    monotonicStart: Math.round(performance.now()),
    holder: process.pid,
    host: hostname(),
    processStartedAt: PROCESS_STARTED_AT,
  }

  try {
    writeFileSync(lockFile, JSON.stringify(fileBody), { flag: 'wx' })
  }
  catch {
    // File exists. Check whether it's stale and reclaim atomically if so.
    let stale = false
    let staleToken: string | undefined

    try {
      const raw = readFileSync(lockFile, 'utf8')
      const body = JSON.parse(raw) as Partial<LockFileBody> | null
      if (!body || typeof body !== 'object' || typeof body.acquiredAt !== 'number' || !Number.isFinite(body.acquiredAt)) {
        throw new Error('Malformed lock file body')
      }

      const ageMs = safeLockAgeMs(body as LockFileBody)

      if (ageMs >= expiryMs || lockHolderIsGone(body)) {
        stale = true
        staleToken = typeof body.token === 'string' ? body.token : undefined
      }
    }
    catch {
      // Lock file corrupt or unreadable — fall back to mtime check
      // for backwards-compat with files written by the pre-fix code.
      try {
        const stats = statSync(lockFile)
        const ageMs = Math.max(0, Date.now() - stats.mtimeMs)
        if (ageMs >= expiryMs) stale = true
      }
      catch {
        // File vanished between exists() and stat() — race against
        // another reclaimer.
        stale = true
      }
    }

    if (!stale) {
      if (dbRelease) await dbRelease()
      return null
    }

    // Reclaim atomically: claim the stale lock via `renameSync` to a unique
    // per-claimer path before unlinking so two racing reclaimers cannot both
    // unlink the live lock path and clobber a winner's newly created lock.
    const reclaimFile = `${lockFile}.reclaim.${randomUUID()}`
    let reclaimed = false

    try {
      if (staleToken !== undefined) {
        try {
          const current = JSON.parse(readFileSync(lockFile, 'utf8')) as LockFileBody

          if (current.token !== staleToken) {
            if (dbRelease) await dbRelease()
            return null
          }
        }
        catch {
          // Already removed or corrupt — let renameSync resolve the race.
        }
      }

      renameSync(lockFile, reclaimFile)
      reclaimed = true

      // Confirm the file we just moved out of the way is actually stale (and
      // not a fresh lock written in the narrow window before renameSync).
      let confirmedStale = true

      try {
        const moved = JSON.parse(readFileSync(reclaimFile, 'utf8')) as Partial<LockFileBody> | null

        if (moved && typeof moved === 'object' && typeof moved.acquiredAt === 'number' && Number.isFinite(moved.acquiredAt)) {
          if (staleToken !== undefined && moved.token !== staleToken && !lockHolderIsGone(moved) && safeLockAgeMs(moved as LockFileBody) < expiryMs) {
            confirmedStale = false
          }
          else if (staleToken === undefined && safeLockAgeMs(moved as LockFileBody) < expiryMs) {
            confirmedStale = false
          }
        }
      }
      catch {
        // Corrupt lock file — safe to discard.
      }

      if (!confirmedStale) {
        // Restore the fresh owner's lock without clobbering any newer lock.
        try { linkSync(reclaimFile, lockFile) } catch { /* another lock exists */ }
        try { unlinkSync(reclaimFile) } catch { /* ignore */ }
        reclaimed = false
        if (dbRelease) await dbRelease()
        return null
      }

      try { unlinkSync(reclaimFile) } catch { /* ignore */ }
      reclaimed = false

      writeFileSync(lockFile, JSON.stringify(fileBody), { flag: 'wx' })
    }
    catch {
      if (reclaimed) {
        try { unlinkSync(reclaimFile) } catch { /* ignore */ }
      }

      if (dbRelease) await dbRelease()
      return null
    }
  }

  let released = false
  return {
    release: async () => {
      if (released) return

      released = true

      try {
        const current = JSON.parse(readFileSync(lockFile, 'utf8')) as Partial<LockFileBody> | null

        if (current?.token === fileBody.token) {
          // Move to a unique release path first, then verify ownership before
          // unlinking so we can never delete a newer owner's lock file.
          const releaseFile = `${lockFile}.release.${randomUUID()}`

          try {
            renameSync(lockFile, releaseFile)
            let owned = false

            try {
              const moved = JSON.parse(readFileSync(releaseFile, 'utf8')) as Partial<LockFileBody> | null
              owned = moved?.token === fileBody.token
            }
            catch {
              owned = false
            }

            if (!owned) {
              try { linkSync(releaseFile, lockFile) } catch { /* another lock exists */ }
            }

            try { unlinkSync(releaseFile) } catch { /* ignore */ }
          }
          catch {
            // Already removed or moved by another contender — fine.
          }
        }
      }
      catch {
        // Already gone — fine.
      }

      if (dbRelease) await dbRelease()
    },
  }
}

/**
 * Hash a task name to a stable 64-bit-ish integer pair for PG's
 * `pg_try_advisory_lock(key1, key2)`. Same approach as
 * @stacksjs/database/migration-lock.
 */
function pgKeys(taskName: string): { key1: number, key2: number } {
  const hash = createHash('sha256').update(`${KEY_PREFIX}:${taskName}`).digest()
  return {
    key1: hash.readInt32BE(0),
    key2: hash.readInt32BE(4),
  }
}

async function tryDbLock(
  taskName: string,
  dialect: 'postgres' | 'mysql',
  adminDb: { unsafe: (sql: string) => Promise<unknown> },
): Promise<boolean> {
  if (dialect === 'postgres') {
    const { key1, key2 } = pgKeys(taskName)
    const result = await adminDb.unsafe(`SELECT pg_try_advisory_lock(${key1}, ${key2}) AS acquired`)
    return extractFirstBool(result, 'acquired')
  }
  // MySQL: GET_LOCK with timeout=0 returns immediately.
  // Lock name capped at 64 chars by MySQL — hash if longer.
  const lockName = lockNameForMysql(taskName)
  const result = await adminDb.unsafe(`SELECT GET_LOCK('${lockName}', 0) AS acquired`)
  return extractFirstInt(result, 'acquired') === 1
}

async function releaseDbLock(
  taskName: string,
  dialect: 'postgres' | 'mysql',
  adminDb: { unsafe: (sql: string) => Promise<unknown> },
): Promise<void> {
  if (dialect === 'postgres') {
    const { key1, key2 } = pgKeys(taskName)
    await adminDb.unsafe(`SELECT pg_advisory_unlock(${key1}, ${key2})`)
    return
  }

  const lockName = lockNameForMysql(taskName)
  await adminDb.unsafe(`SELECT RELEASE_LOCK('${lockName}')`)
}

function lockNameForMysql(taskName: string): string {
  // Hash every original name: sanitization aliases 'send-email' and 'send_email'.
  const hashed = createHash('sha256').update(taskName).digest('hex').slice(0, 32)
  return `${KEY_PREFIX}_${hashed}`
}

function extractFirstBool(result: unknown, column: string): boolean {
  const row = pluckFirstRow(result)
  if (!row) return false

  const value = (row as Record<string, unknown>)[column]
  return value === true || value === 1 || value === '1' || value === 't'
}

function extractFirstInt(result: unknown, column: string): number | null {
  const row = pluckFirstRow(result)
  if (!row) return null

  const value = (row as Record<string, unknown>)[column]
  if (typeof value === 'number') return value
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number.parseInt(value, 10)

  return null
}

export function pluckFirstRow(result: unknown): unknown {
  if (!result) return null
  if (Array.isArray(result)) return result[0]
  if (typeof result === 'object' && 'rows' in result && Array.isArray((result as { rows: unknown[] }).rows))
    return (result as { rows: unknown[] }).rows[0]

  return null
}
