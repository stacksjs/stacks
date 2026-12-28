import { Action } from '@stacksjs/actions/runtime'
import { log } from '@stacksjs/logging'

const MAX_SCHEDULE_ROWS = 500

/**
 * GET /api/buddy/schedule
 *
 * Bounded snapshot of registered scheduled tasks for the admin dashboard.
 */
export default new Action({
  name: 'Buddy Schedule List',
  description: 'List registered scheduled tasks with their next/last run times.',

  async handle(request) {
    const rawLimit = Number(request?.get?.('limit', 100) ?? 100)
    const rawOffset = Number(request?.get?.('offset', 0) ?? 0)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), MAX_SCHEDULE_ROWS) : 100
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0

    try {
      const { db } = await import('@stacksjs/database/runtime')
      const rows = await (db as unknown as {
        selectFrom: (table: string) => {
          selectAll: () => {
            orderBy: (col: string, dir: 'asc' | 'desc') => {
              limit: (n: number) => {
                offset: (n: number) => {
                  execute: () => Promise<Array<Record<string, unknown>>>
                }
              }
            }
          }
        }
      })
        .selectFrom('scheduled_jobs')
        .selectAll()
        .orderBy('next_run_at', 'asc')
        .limit(limit)
        .offset(offset)
        .execute()

      return {
        items: (rows as Array<Record<string, unknown>>).map(row => ({
          id: String(row.id ?? ''),
          name: String(row.name ?? row.action ?? 'unnamed'),
          pattern: String(row.cron_expression ?? row.pattern ?? '?'),
          timezone: row.timezone ? String(row.timezone) : null,
          lastRunAt: row.last_run_at ? String(row.last_run_at) : null,
          nextRunAt: row.next_run_at ? String(row.next_run_at) : null,
          enabled: row.enabled !== false,
          consecutiveFailures: Number(row.consecutive_failures ?? 0),
        })),
        limit,
        offset,
      }
    }
    catch (err) {
      log.warn('[Buddy] ScheduleListAction query failed:', err)
      return {
        items: [],
        hint: 'Ensure scheduler migrations have run (`buddy migrate`).',
      }
    }
  },
})
