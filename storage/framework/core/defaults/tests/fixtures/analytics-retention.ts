import { expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const file = join(tmpdir(), `stacks-analytics-retention-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = file
process.env.APP_ENV = 'test'
process.on('exit', () => rmSync(file, { force: true }))

// Stand in for the config loader, so the test decides when the app's config is there.
const scope = globalThis as Record<symbol, unknown>
let finishLoading!: (config: unknown) => void
scope[Symbol.for('@stacksjs/config:overridesReady')] = new Promise((resolve) => { finishLoading = resolve })

const { config } = await import('@stacksjs/config')
const { initializeDbConfig } = await import('@stacksjs/database')
const { db } = await import('@stacksjs/database/runtime')
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: file, prefix: '' } } } })
const { default: prune } = await import('../../../../defaults/app/Jobs/Analytics/PruneAnalyticsEventsJob')
const settings = config as unknown as { analytics: unknown }

const now = new Date('2026-06-30T12:00:00.000Z')
await db.unsafe('CREATE TABLE analytics_events (id INTEGER PRIMARY KEY, name TEXT, created_at TEXT)').execute()
await db.unsafe('INSERT INTO analytics_events (id, name, created_at) VALUES (1, \'pageview\', \'2026-01-01 00:00:00\'), (2, \'pageview\', \'2026-05-20 00:00:00\'), (3, \'pageview\', \'2026-06-29 00:00:00\')').execute()
const left = async () => (await db.unsafe('SELECT id FROM analytics_events ORDER BY id').execute() as Array<{ id: number }>).map(row => row.id)

test('waits for the config of the app, which keeps every event', async () => {
  let finished = false
  const run = prune.handle!({ now }).finally(() => { finished = true })
  await Bun.sleep(100)
  expect(finished).toBe(false)
  settings.analytics = { retentionDays: false }
  finishLoading(config)
  expect(await run).toMatchObject({ deleted: 0, skipped: true })
  expect(await left()).toEqual([1, 2, 3])
})

test('refuses a retention it would have to guess at', async () => {
  for (const retentionDays of [0, -1, '30', Number.NaN]) {
    settings.analytics = { retentionDays }
    await expect(prune.handle!({ now })).rejects.toThrow('analytics.retentionDays must be false or a number of days from 1 up')
  }
  expect(await left()).toEqual([1, 2, 3])
})

test('deletes what is older than the days the app keeps', async () => {
  settings.analytics = { retentionDays: 30 }
  expect(await prune.handle!({ now })).toMatchObject({ deleted: 2 })
  expect(await left()).toEqual([3])
})

test('deletes nothing when config/analytics.ts failed to load', async () => {
  scope[Symbol.for('@stacksjs/config:source')] = { from: 'files', loaded: [], failed: [{ name: 'analytics', error: 'Unexpected end of file' }] }
  await expect(prune.handle!({ now: new Date('2027-06-30T12:00:00.000Z') })).rejects.toThrow('config/analytics.ts did not load, so how long to keep analytics events is unknown: Unexpected end of file')
  expect(await left()).toEqual([3])
})
