/**
 * Dead-letter queue helpers (stacksjs/stacks#1885, Q-13 from #1872).
 *
 * Background: a job that fails its final retry lands in
 * `failed_jobs`. If an operator then runs `queue:retry <id>` and
 * the job fails AGAIN, the existing flow puts it back in
 * `failed_jobs` and the cycle can repeat indefinitely — wasting
 * worker capacity on a job that's permanently broken.
 *
 * Fix: a separate `dead_letter_jobs` table for jobs that have
 * already-failed-after-retry. Retries from the DLQ are explicit
 * (`queue:dlq:retry <id>`), not part of the default retry flow.
 *
 * Opt-in pattern matching the other dedup tables — warn-once-and-
 * degrade when the table isn't migrated yet.
 */

import { db, lockRow, sqliteWriteOptions, mutationCount } from '@stacksjs/database/runtime'
import { isMissingTableError } from './missing-table'

export type DeadLetterReason = 'repeat-failure' | 'poison-detected' | 'circuit-broken' | 'manual'

export interface DeadLetterRecord {
  id: number
  uuid: string
  connection: string
  queue: string
  payload: string
  exception: string
  reason: DeadLetterReason
  total_failures: number
  first_failed_at: string | null
  last_failed_at: string | null
  dead_lettered_at: string
}

let warnedAboutMissingTable = false

function warnOnceAboutMissingTable(): void {
  if (warnedAboutMissingTable) return
  warnedAboutMissingTable = true
  // eslint-disable-next-line no-console
  console.warn(
    '[queue/dlq] dead_letter_jobs table missing - DLQ disabled. '
    + 'Run migrations to enable poison-message isolation.',
  )
}


/**
 * Move a job from `failed_jobs` into `dead_letter_jobs`. Called
 * by the retry path when a job re-fails, and by the poison/
 * circuit-breaker paths when they intercept a job pre-dispatch.
 *
 * Returns `true` on success, `false` when the DLQ table is missing
 * (caller falls back to today's behavior — leave the row in
 * `failed_jobs`).
 */
export async function moveToDeadLetter(
  failedJob: {
    uuid?: string
    connection?: string
    queue?: string
    payload?: string
    exception?: string
    failed_at?: string | null
  },
  reason: DeadLetterReason,
  totalFailures: number = 1,
): Promise<boolean> {
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
  try {
    await db
      .insertInto('dead_letter_jobs')
      .values({
        uuid: failedJob.uuid ?? crypto.randomUUID(),
        connection: failedJob.connection ?? 'database',
        queue: failedJob.queue ?? 'default',
        payload: failedJob.payload ?? '{}',
        exception: failedJob.exception ?? 'unknown',
        reason,
        total_failures: totalFailures,
        first_failed_at: failedJob.failed_at ?? now,
        last_failed_at: now,
        dead_lettered_at: now,
      })
      .execute()
    return true
  }
  catch (err) {
    if (isMissingTableError(err)) {
      warnOnceAboutMissingTable()
      return false
    }
    throw err
  }
}

/**
 * List dead-letter rows. Filters compose: `queue` narrows by
 * queue name, `since` filters by `dead_lettered_at` cutoff. Limit
 * defaults to 100 to keep CLI output manageable.
 */
export interface ListDeadLetterFilter {
  queue?: string
  reason?: DeadLetterReason
  sinceCutoffMs?: number
  limit?: number
}

export async function listDeadLetterJobs(filter: ListDeadLetterFilter = {}): Promise<DeadLetterRecord[]> {
  const limit = filter.limit ?? 100
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError('Dead-letter limit must be a positive integer')
  try {
    let q = db.selectFrom('dead_letter_jobs').selectAll()
    if (filter.queue) q = q.where('queue', '=', filter.queue)
    if (filter.reason) q = q.where('reason', '=', filter.reason)
    if (filter.sinceCutoffMs) {
      const cutoff = new Date(filter.sinceCutoffMs).toISOString().slice(0, 19).replace('T', ' ')
      q = q.where('dead_lettered_at', '>=', cutoff)
    }
    q = q.limit(limit)
    const rows = await q.execute() as unknown as DeadLetterRecord[]
    return rows ?? []
  }
  catch (err) {
    if (isMissingTableError(err)) {
      warnOnceAboutMissingTable()
      return []
    }
    throw err
  }
}

/**
 * Pull a DLQ row back into the active `jobs` queue. Resets
 * `attempts` to 0 and `reserved_at` to null so the worker picks
 * it up on the next poll cycle. The original DLQ row is deleted
 * after the re-enqueue.
 *
 * Returns `true` when the job was found + re-enqueued, `false`
 * when the id didn't exist OR the DLQ table is missing.
 */
export async function retryDeadLetterJob(id: number): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      const row = await lockRow(tx, 'dead_letter_jobs', { id }) as unknown as DeadLetterRecord | undefined
      if (!row) return false
      const nowSec = Math.floor(Date.now() / 1000)
      await tx.insertInto('jobs').values({
        queue: row.queue,
        payload: row.payload,
        attempts: 0,
        reserved_at: null,
        available_at: nowSec,
        created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      }).execute()
      await tx.deleteFrom('dead_letter_jobs').where('id', '=', id).execute()
      return true
    }, sqliteWriteOptions())
  }
  catch (err) {
    if (isMissingTableError(err)) {
      warnOnceAboutMissingTable()
      return false
    }
    throw err
  }
}

/**
 * Delete DLQ rows older than `olderThanDays`. Useful for retention
 * cleanup — apps with high failure volume can prune rows after the
 * configured window. Default 30 days.
 *
 * Returns the number of rows deleted; 0 when the table is missing.
 */
export async function purgeDeadLetterJobs(olderThanDays: number = 30): Promise<number> {
  if (!Number.isFinite(olderThanDays) || olderThanDays < 0) {
    throw new RangeError('purgeDeadLetterJobs olderThanDays must be a finite number >= 0')
  }
  try {
    const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000)
      .toISOString().slice(0, 19).replace('T', ' ')
    const result = await db
      .deleteFrom('dead_letter_jobs')
      .where('dead_lettered_at', '<', cutoff)
      .execute()
    return mutationCount(result)
  }
  catch (err) {
    if (isMissingTableError(err)) {
      warnOnceAboutMissingTable()
      return 0
    }
    throw err
  }
}
