import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { Log } from '@stacksjs/orm'
import { response } from '@stacksjs/router'

const HOUR_MS = 60 * 60 * 1000
const MAX_FALLBACK_ROWS = 50_000

export default new Action({
  name: 'Log Stats',
  description: 'Log Stats ORM Action',
  method: 'GET',
  async handle() {
    // Get current timestamp and 24 hours ago timestamp
    const now = Date.now()
    const twentyFourHoursAgo = now - (24 * HOUR_MS)

    const hourlyStats: Record<string, number> = {}
    let aggregatedInSql = false

    // Prefer a SQL GROUP BY bucket aggregation so large 24h log volumes never
    // materialize full log rows into JS heap memory.
    try {
      const rawFn = (db as unknown as { raw: (sql: string) => unknown }).raw
      const rows = await (db
        .selectFrom('logs') as unknown as {
          select: (cols: unknown[]) => {
            where: (col: string, op: string, val: number) => {
              where: (col: string, op: string, val: number) => {
                groupBy: (col: string) => {
                  orderBy: (col: string, dir: 'asc' | 'desc') => {
                    execute: () => Promise<Array<{ hour_bucket?: number | string, count?: number | string }>>
                  }
                }
              }
            }
          }
        })
        .select([
          rawFn('CAST(timestamp / 3600000 AS INTEGER) AS hour_bucket'),
          rawFn('COUNT(*) AS count'),
        ])
        .where('timestamp', '>=', twentyFourHoursAgo)
        .where('timestamp', '<=', now)
        .groupBy('hour_bucket')
        .orderBy('hour_bucket', 'asc')
        .execute()

      if (Array.isArray(rows)) {
        for (const row of rows) {
          const bucketMs = Number(row.hour_bucket) * HOUR_MS
          if (!Number.isFinite(bucketMs))
            continue

          const date = new Date(bucketMs)
          const key = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()} ${date.getHours()}:00`
          hourlyStats[key] = (hourlyStats[key] ?? 0) + Number(row.count ?? 0)
        }

        aggregatedInSql = true
      }
    }
    catch {
      aggregatedInSql = false
    }

    if (!aggregatedInSql) {
      // Fallback: select only the timestamp column with a hard cap.
      const logs = await Log.select('timestamp')
        .where('timestamp', '>=', twentyFourHoursAgo)
        .where('timestamp', '<=', now)
        .orderBy('timestamp', 'asc')
        .limit(MAX_FALLBACK_ROWS)
        .get()

      for (const entry of logs) {
        const date = new Date(entry.timestamp)
        const key = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()} ${date.getHours()}:00`
        hourlyStats[key] = (hourlyStats[key] ?? 0) + 1
      }
    }

    // Format data for line graph
    const data = Object.entries(hourlyStats).map(([time, count]) => ({
      time,
      count,
    }))

    return response.json({
      data,
      timeRange: {
        start: twentyFourHoursAgo,
        end: now,
      },
    })
  },
})
