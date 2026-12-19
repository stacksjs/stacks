import { config } from '@stacksjs/config'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } from '@stacksjs/database'
import { withDisposableDatabase } from '@stacksjs/testing'
import { expect, spyOn, test } from 'bun:test'
import stats from '../../storage/framework/defaults/app/Actions/Logs/LogFetchStatsAction'

test('hourly log totals count only events inside the advertised time range', async () => {
  const end = Date.parse('2026-03-12T17:22:00.000Z')
  const start = end - 86400000
  await withDisposableDatabase('sqlite', async (database) => {
    const release = await acquireDbConfigLock()
    try {
      await ensureDatabaseConfigLoaded()
      initializeDbConfig({
        app: { env: 'testing' },
        database: {
          default: 'sqlite',
          connections: { sqlite: { database: database.path!, prefix: '' }, mysql: {}, postgres: {} },
        },
      })
      await db.unsafe('CREATE TABLE logs (id INTEGER PRIMARY KEY, timestamp INTEGER)').execute()
      for (const timestamp of [start - 1, start, end, end + 1])
        await db.unsafe('INSERT INTO logs (timestamp) VALUES (?)', [timestamp]).execute()

      const clock = spyOn(Date, 'now').mockReturnValue(end)
      try {
        const response = await stats.handle({} as never)
        const result = await response.json() as { data: { count: number }[], timeRange: object }
        expect(result.timeRange).toEqual({ start, end })
        expect(result.data.map(row => row.count)).toEqual([1, 1])
      }
      finally {
        clock.mockRestore()
      }
    }
    finally {
      initializeDbConfig(config)
      release()
    }
  })
})
