import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setConfig } from '@stacksjs/query-builder'
import { persistWorkerSnapshot, readWorkerSnapshots } from '../../queue/src/worker-monitor'
import { migrateFrameworkFeatureTables, queueWorkersTableSql } from '../src/feature-tables'
import { sqlHelpers } from '../src/sql-helpers'
import { activitiesTableSql, migrateTraitTables } from '../src/trait-tables'
import { db, resetDatabaseConnection } from '../src/utils'

/**
 * Tables a framework feature writes whatever models the app's schema holds.
 *
 * `activities` and `queue_workers` belong to the default Activity and
 * QueueWorker models, and used to reach an app only as migrations copied when
 * it was created. An app that leaves the framework's models out of its schema
 * (`database.models.includeFrameworkDefaults: false`) and whose corpus was
 * generated later - MapsHQ's PostgreSQL corpus - never had them: every
 * `logActivity()` and `useActivityLog` write was dropped, every reader of the
 * feed failed, and each queue worker started with "Queue worker telemetry
 * unavailable". The migrators now guarantee both.
 */

const tempDirs: string[] = []

function setupTempSqliteDb(): void {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-db-model-tables-'))
  tempDirs.push(dir)
  const dbPath = join(dir, 'test.sqlite')
  process.env.DB_CONNECTION = 'sqlite'
  process.env.DB_DATABASE = dbPath
  process.env.DB_DATABASE_PATH = dbPath
  setConfig({ dialect: 'sqlite', database: { database: dbPath } })
  resetDatabaseConnection()
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('activities, the activity feed', () => {
  for (const driver of ['sqlite', 'mysql', 'postgres'] as const) {
    test(`${driver}: created IF NOT EXISTS with every column the trait and logActivity() write`, () => {
      const sql = sqlHelpers(driver)
      const ddl = activitiesTableSql(sql)
      expect(ddl).toContain('CREATE TABLE IF NOT EXISTS activities')
      expect(ddl).toContain(sql.pkColumn)
      for (const column of ['uuid', 'type', 'description', 'subject_type', 'subject_id', 'causer', 'properties', 'ip_address', 'user_id', 'team_id', 'request_id', 'changes', 'created_at', 'updated_at'])
        expect(ddl).toMatch(new RegExp(`\\b${column}\\b`))
      expect(ddl).toContain(`DEFAULT ${sql.utcNow}`)
    })
  }

  test('migrateTraitTables creates it, the feed row round-trips, and a second run changes nothing', async () => {
    setupTempSqliteDb()
    const first = await migrateTraitTables()
    expect(first.success).toBe(true)

    // The row orm/src/traits/activity-log.ts writeActivityRow() inserts.
    await db.insertInto('activities').values({
      type: 'project.created',
      description: 'Project created',
      subject_type: 'Project',
      subject_id: 1,
      causer: 'User:1',
      properties: '{"name":"Atlas"}',
      ip_address: '203.0.113.9',
      user_id: 1,
      team_id: 7,
      request_id: 'abc-1',
      changes: '{"name":[null,"Atlas"]}',
      created_at: '2026-12-10T00:00:00.000Z',
    } as never).executeTakeFirst()

    const second = await migrateTraitTables()
    expect(second.success).toBe(true)

    const rows = await db.unsafe('SELECT type, team_id, request_id FROM activities WHERE team_id = 7 ORDER BY id DESC').execute() as Array<{ type: string, team_id: number, request_id: string }>
    expect(rows).toEqual([{ type: 'project.created', team_id: 7, request_id: 'abc-1' }])

    const indexes = await db.unsafe(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'activities'`).execute() as Array<{ name: string }>
    expect(indexes.map(i => i.name)).toEqual(['activities_team_feed_index'])
  })

  test('an app that owns the Activity model keeps its own table', async () => {
    setupTempSqliteDb()
    // The shape the model's generated SQLite migration has: no team_id, request_id or changes yet.
    await db.unsafe(`CREATE TABLE activities (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, description TEXT NOT NULL, subject_type TEXT, subject_id INTEGER, causer TEXT, properties TEXT, ip_address TEXT, user_id INTEGER, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT, uuid TEXT, owned_marker TEXT)`).execute()
    expect((await migrateTraitTables()).success).toBe(true)
    const columns = await db.unsafe('PRAGMA table_info(activities)').execute() as Array<{ name: string }>
    const names = columns.map(c => c.name)
    expect(names).toContain('owned_marker')
    for (const added of ['team_id', 'request_id', 'changes'])
      expect(names).toContain(added)
  })
})

describe('queue_workers, the queue worker heartbeat', () => {
  test('the model\'s columns, created IF NOT EXISTS on every dialect', () => {
    for (const driver of ['sqlite', 'mysql', 'postgres'] as const) {
      const ddl = queueWorkersTableSql(sqlHelpers(driver))
      expect(ddl).toContain('CREATE TABLE IF NOT EXISTS queue_workers')
      expect(ddl).toContain('worker_id VARCHAR(255) PRIMARY KEY')
      expect(ddl).toContain('heartbeat_at BIGINT NOT NULL')
    }
  })

  test('migrateFrameworkFeatureTables creates it, and the worker monitor writes and reads it', async () => {
    setupTempSqliteDb()
    const result = await migrateFrameworkFeatureTables({ tables: ['queue_workers'] })
    expect(result).toEqual({ success: true, tables: ['queue_workers'] })

    const now = Date.now()
    const snapshot = {
      worker: { id: 'worker-1', status: 'running' },
      heartbeatAt: now,
      activeJobs: 1,
      metrics: { completed: 3, failed: 0, throughputPerMinute: 2, averageDuration: 40 },
    }
    await persistWorkerSnapshot(snapshot as never)
    await persistWorkerSnapshot({ ...snapshot, activeJobs: 0 } as never)

    const read = await readWorkerSnapshots(now)
    expect(read).toHaveLength(1)
    expect(read[0]?.activeJobs).toBe(0)

    const indexes = await db.unsafe(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'queue_workers' AND name NOT LIKE 'sqlite_%'`).execute() as Array<{ name: string }>
    expect(indexes.map(i => i.name)).toEqual(['queue_workers_heartbeat_at_index'])
  })
})
