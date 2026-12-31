import type { db as runtimeDb } from '@stacksjs/database/runtime'
import { updatedRowCount } from './utils'

/** Most jobs read in one look for something to claim. */
const MAX_CANDIDATES = 100

export type QueueWriteRunner = Pick<typeof runtimeDb, 'selectFrom' | 'insertInto' | 'updateTable' | 'deleteFrom'>

export interface DatabaseJobRow {
  id: number
  queue: string
  payload: string
  attempts: number
  reserved_at: number | null
  available_at: number
  created_at?: string | null
  connection?: string
}

export interface ClaimOptions {
  queue: string
  limit: number
  /** The payload to store with the claim. */
  stampPayload: (payload: string) => Promise<string>
  /** Runs one write, in the order the connection needs. */
  write: <T>(fn: (runner: QueueWriteRunner) => Promise<T>) => Promise<T>
  /** False once the worker is stopping: nothing new is claimed after that. */
  isRunning: () => boolean
}

/**
 * Reserve up to `limit` due jobs, oldest first.
 *
 * Each job is taken with a compare-and-set, so no two workers get the same
 * one on any database. A worker that loses a job to another tries the next
 * rather than looking for the oldest again, where the same workers would meet
 * again: after a few lost rounds it used to give up and sit out a poll
 * interval with jobs still waiting. It comes back short only when no job it
 * could take is left.
 */
export async function claimPendingJobs(options: ClaimOptions): Promise<DatabaseJobRow[]> {
  const { db } = await import('@stacksjs/database/runtime')
  const now = Math.floor(Date.now() / 1000)
  const claimed: DatabaseJobRow[] = []
  const tried = new Set<unknown>()
  let candidates = Math.min(options.limit, MAX_CANDIDATES)

  while (claimed.length < options.limit && options.isRunning()) {
    const rows = await db
      .selectFrom('jobs')
      .where('queue', '=', options.queue)
      .whereNull('reserved_at')
      .where('available_at', '<=', now)
      .orderBy('id', 'asc')
      .limit(candidates)
      .selectAll()
      .execute() as unknown as DatabaseJobRow[]
    const fresh = rows.filter(row => !tried.has(row.id))

    for (const job of fresh) {
      if (claimed.length >= options.limit || !options.isRunning()) break

      tried.add(job.id)
      const payload = await options.stampPayload(String(job.payload))
      const updated = await options.write(async (runner) => {
        const result = await runner
          .updateTable('jobs')
          // `jobs` is typed from the migration corpus (stacksjs/stacks#2409), but
          // sqlite still hands `attempts` back as whatever it stored, so the
          // coercion stays.
          .set({ reserved_at: now, attempts: Number(job.attempts || 0) + 1, payload })
          .where('id', '=', job.id)
          .whereNull('reserved_at')
          .where('payload', '=', job.payload)
          .executeTakeFirst()
        return updatedRowCount(result)
      })
      if (updated > 0) claimed.push({ ...job, payload, reserved_at: now })
    }

    // Fewer rows than asked for were all of them.
    if (rows.length < candidates) break
    // Others are working on the same jobs: look past the ones they are taking.
    if (fresh.length === 0 && candidates === MAX_CANDIDATES) break

    candidates = Math.min(candidates * 2, MAX_CANDIDATES)
  }

  return claimed
}
