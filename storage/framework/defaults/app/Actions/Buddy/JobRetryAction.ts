import { Action } from '@stacksjs/actions/runtime'
import { log } from '@stacksjs/logging'
import { response } from '@stacksjs/router'

/**
 * POST /api/buddy/jobs/:id/retry
 *
 * Move a failed job back into the active queue atomically inside a transaction.
 */
export default new Action({
  name: 'Buddy Job Retry',
  description: 'Re-queue a failed job for processing.',

  async handle(request) {
    const rawId = String(request.getParam?.('id') ?? request.get('id', '') ?? '').trim()
    if (!rawId || !/^[A-Za-z0-9_-]{1,128}$/.test(rawId))
      return response.json({ error: 'Invalid job id' }, 400)

    try {
      const { db } = await import('@stacksjs/database/runtime')
      const now = Math.floor(Date.now() / 1000)

      const retried = await db.transaction(async (rawTrx) => {
        const trx = rawTrx as unknown as typeof db
        const failed = await trx.selectFrom('failed_jobs').selectAll().where('id', '=', Number(rawId)).executeTakeFirst()
        if (!failed)
          return false

        // Delete first (or atomically inside the transaction) so concurrent
        // retry clicks cannot duplicate the failed job into `jobs`.
        const deleted = await trx.deleteFrom('failed_jobs').where('id', '=', Number(rawId)).executeTakeFirst() as { numDeletedRows?: number | bigint, changes?: number } | undefined
        const deletedCount = Number(deleted?.numDeletedRows ?? deleted?.changes ?? 1)
        if (deletedCount === 0)
          return false

        await trx.insertInto('jobs').values({
          queue: failed.queue,
          payload: failed.payload,
          attempts: 0,
          reserved_at: null,
          available_at: now,
          created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
        }).execute()
        return true
      })

      if (!retried)
        return response.json({ error: 'Failed job not found' }, 404)

      return response.json({ ok: true, retriedAt: now })
    }
    catch (err) {
      log.error('[Buddy] JobRetryAction failed:', err)
      return response.json({ error: 'Unable to retry failed job' }, 500)
    }
  },
})
