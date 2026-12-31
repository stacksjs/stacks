import { createHash, randomUUID } from 'node:crypto'
import { log } from '@stacksjs/logging'
import { createTableIfMissing } from './create-table'

/**
 * Unique jobs (stacksjs/stacks#3571): a lock taken at dispatch that keeps a
 * second copy of a job from being queued while the first is pending, or
 * running, or both.
 *
 * Three different guarantees, easily confused:
 *
 * - `withIdempotencyKey(key)` deduplicates the SAME dispatch (a retried
 *   webhook, a double click): the key is remembered after the job ran, so the
 *   same key never queues twice.
 * - `unique()` keeps two copies from OVERLAPPING: a second dispatch is skipped
 *   while the first holds the lock, and queues normally once it is released.
 * - The scheduler's `withoutOverlapping` does the same for scheduled runs only.
 *
 * The lock lives in the app's database (`queue_unique_locks`, created on first
 * use), so every driver and process shares it. It has a TTL (`for`, default an
 * hour) so a worker that dies holding it cannot hold it forever; a running job
 * renews it with every lease heartbeat. Time a job is told to wait - a delayed
 * dispatch, a release, the backoff before a retry - is added to the TTL, or the
 * lock would run out before the job it guards.
 */

export interface UniqueJobOptions {
  /** What makes two dispatches the same job. Defaults to the job name and its payload. */
  key?: string | ((payload: unknown) => string)
  /** Seconds the lock lives without a renewal, on top of any delay. @default 3600 */
  for?: number
  /**
   * Hold the lock until the job starts (`'processing'`: one pending copy at a
   * time) or until it finishes or fails for good (`'processed'`, the default:
   * one pending-or-running copy at a time).
   */
  until?: 'processing' | 'processed'
}

/** What travels in the job's envelope so the worker can release the lock. */
export interface UniqueLockClaim {
  key: string
  until: 'processing' | 'processed'
  ttl: number
  /** Fencing token identifying the specific lock acquisition that owns this claim. */
  owner?: string
}

const TABLE = 'queue_unique_locks'

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value) ?? 'null'
  if (value instanceof Date)
    return JSON.stringify(value)
  if (Array.isArray(value))
    return `[${value.map(stableJson).join(',')}]`

  return `{${Object.keys(value as object).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined).map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`
}

/** The lock a dispatch claims, from the job name, its payload and the options. */
export function uniqueLockClaim(jobName: string, payload: unknown, options: boolean | UniqueJobOptions): UniqueLockClaim {
  const settings = options === true || options === false ? {} : options
  const custom = typeof settings.key === 'function' ? settings.key(payload) : settings.key
  const identity = custom ?? createHash('sha256').update(stableJson(payload ?? null)).digest('hex').slice(0, 32)
  const ttl = settings.for ?? 3600
  if (!Number.isFinite(ttl) || ttl <= 0)
    throw new RangeError(`[queue] A unique job's lock lifetime must be a positive number of seconds, got ${String(ttl)}`)

  const rawKey = `${jobName}:${identity}`
  const key = rawKey.length <= 255
    ? rawKey
    : `${jobName.slice(0, 180)}:${createHash('sha256').update(rawKey).digest('hex')}`
  return { key, until: settings.until ?? 'processed', ttl: Math.ceil(ttl), owner: randomUUID() }
}

const lockTables = new WeakMap<object, Promise<void>>()

async function database(): Promise<typeof import('@stacksjs/database/runtime').db> {
  const runtime = await import('@stacksjs/database/runtime')
  const { db, databaseConnectionScope } = runtime
  const scope = databaseConnectionScope()
  let ready = lockTables.get(scope)

  if (!ready) {
    ready = prepareLockTable(runtime).catch((error) => {
      lockTables.delete(scope)
      throw error
    })
    lockTables.set(scope, ready)
  }

  await ready
  return db
}

async function prepareLockTable({ db, tableHasColumn }: typeof import('@stacksjs/database/runtime')): Promise<void> {
  // A duplicate-column error aborts a PostgreSQL transaction even when caught.
  if (await tableHasColumn(TABLE, 'owner'))
    return

  await createTableIfMissing(db, `CREATE TABLE IF NOT EXISTS ${TABLE} (lock_key VARCHAR(255) PRIMARY KEY, expires_at BIGINT NOT NULL, owner VARCHAR(64))`)
  if (await tableHasColumn(TABLE, 'owner'))
    return
  // Backfill tables created before owner fencing. Another worker may race us.
  try {
    await db.unsafe(`ALTER TABLE ${TABLE} ADD COLUMN owner VARCHAR(64)`).execute()
  }
  catch (error) {
    if (!await tableHasColumn(TABLE, 'owner'))
      throw error
  }
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

function expiryAfter(claim: UniqueLockClaim, delaySeconds: number): number {
  return nowSeconds() + claim.ttl + Math.max(0, Math.ceil(Number(delaySeconds) || 0))
}

/**
 * Take the lock, or answer false when a live holder has it. Atomic: the
 * primary key decides between two concurrent dispatches. An expired lock (its
 * holder died) is taken over. `delaySeconds` is how long the job waits before
 * it may run.
 */
export async function acquireUniqueLock(claim: UniqueLockClaim, delaySeconds = 0): Promise<boolean> {
  const db = await database()
  const { getDatabaseDialect, mutationCount, sqlHelpers } = await import('@stacksjs/database/runtime')
  const dialect = sqlHelpers(getDatabaseDialect())
  const owner = claim.owner ?? randomUUID()
  claim.owner = owner
  const boundedKey = claim.key.length <= 255
    ? claim.key
    : `sha256:${createHash('sha256').update(claim.key).digest('hex')}`
  claim.key = boundedKey
  await db.deleteFrom(TABLE).where('lock_key', '=', boundedKey).where('expires_at', '<=', nowSeconds()).execute()

  const expiresAt = expiryAfter(claim, delaySeconds)

  if (!dialect.isMysql) {
    // Conflict-free insert prevents aborting an enclosing PostgreSQL transaction (25P02).
    const claimed = await db.unsafe(
      `INSERT INTO ${TABLE} (lock_key, expires_at, owner) VALUES (${[1, 2, 3].map(i => dialect.param(i)).join(', ')}) ON CONFLICT (lock_key) DO NOTHING RETURNING lock_key`,
      [boundedKey, expiresAt, owner],
    ).execute()
    return Array.isArray(claimed) && claimed.length > 0
  }

  const inserted = await db.unsafe(
    `INSERT IGNORE INTO ${TABLE} (lock_key, expires_at, owner) VALUES (?, ?, ?)`,
    [boundedKey, expiresAt, owner],
  ).execute()
  return mutationCount(inserted) > 0
}

/** Release a lock (idempotent, fenced on owner token when supplied). */
export async function releaseUniqueLock(key: string, owner?: string): Promise<void> {
  const db = await database()
  let query = db.deleteFrom(TABLE).where('lock_key', '=', key)
  if (owner)
    query = query.where('owner', '=', owner)
  await query.execute()
}

/**
 * Push a held lock's expiry out by its TTL, plus the time the job waits before
 * it runs again; fenced on owner token when supplied. Never brings the expiry
 * forward, so a heartbeat that lands late cannot undo a longer hold.
 */
export async function renewUniqueLock(claim: UniqueLockClaim, delaySeconds = 0): Promise<void> {
  const db = await database()
  const expiresAt = expiryAfter(claim, delaySeconds)
  let query = db.updateTable(TABLE).set({ expires_at: expiresAt }).where('lock_key', '=', claim.key).where('expires_at', '<', expiresAt)
  if (claim.owner)
    query = query.where('owner', '=', claim.owner)
  await query.execute()
}

/**
 * Release a unique job's lock by job name and key, for an operator clearing a
 * lock by hand: `unlockUniqueJob('RebuildIndex', 'de')`. Without a key, every
 * lock the job holds.
 */
export async function unlockUniqueJob(jobName: string, key?: string): Promise<number> {
  const db = await database()
  // Range bounds (`>= "<name>:"` and `< "<name>;"`, since ASCII ';' is ':' + 1)
  // match every key for this job cleanly across SQLite/Postgres/MySQL without
  // relying on dialect-specific LIKE ESCAPE behavior for `_` or `%` in names.
  const query = key === undefined
    ? db.deleteFrom(TABLE).where('lock_key', '>=', `${jobName}:`).where('lock_key', '<', `${jobName};`)
    : db.deleteFrom(TABLE).where('lock_key', '=', `${jobName}:${key}`)
  const result = await query.executeTakeFirst()
  return Number((result as { numDeletedRows?: unknown, changes?: unknown } | undefined)?.numDeletedRows ?? (result as { changes?: unknown } | undefined)?.changes ?? 0)
}

/**
 * Keep the lock of a job that goes back on its queue to wait `delaySeconds`.
 * One held only until the job started is already gone.
 */
export async function holdUniqueLock(claim: UniqueLockClaim | undefined, delaySeconds: number): Promise<void> {
  if (claim?.until !== 'processed')
    return

  try {
    await renewUniqueLock(claim, delaySeconds)
  }
  catch (error) {
    log.warn(`[queue] Could not extend the unique lock ${claim.key} for a job that runs again in ${delaySeconds}s: ${String(error)}`)
  }
}

/** The claim a job envelope carries, if it was dispatched as unique. */
export function claimFromEnvelope(envelope: unknown): UniqueLockClaim | undefined {
  const claim = (envelope as { _uniqueLock?: UniqueLockClaim } | null)?._uniqueLock
  return claim && typeof claim.key === 'string' && (claim.until === 'processing' || claim.until === 'processed') ? claim : undefined
}
