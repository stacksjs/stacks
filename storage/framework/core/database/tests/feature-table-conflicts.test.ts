import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setConfig } from '@stacksjs/query-builder'
import { migrateFrameworkFeatureTables } from '../src/feature-tables'
import { db, resetDatabaseConnection } from '../src/utils'

/**
 * An application table that has a framework feature table's name.
 *
 * InfraHQ's own FeatureFlag model is a `feature_flags` table of per-project
 * rollout rules. `CREATE TABLE IF NOT EXISTS feature_flags` left it alone and
 * the framework's index on `feature_flags (scope)` then named a column it does
 * not have, so `buddy migrate` failed on a fresh database every time, after
 * the application's own migrations had all applied.
 */

const tempDirs: string[] = []

function useTempSqliteDb(): void {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-feature-conflicts-'))
  tempDirs.push(dir)
  const path = join(dir, 'test.sqlite')
  process.env.DB_CONNECTION = 'sqlite'
  process.env.DB_DATABASE = path
  process.env.DB_DATABASE_PATH = path
  setConfig({ dialect: 'sqlite', database: { database: path } })
  resetDatabaseConnection()
}

async function columnsOf(table: string): Promise<string[]> {
  const rows = await db.unsafe(`SELECT name FROM pragma_table_info('${table}')`).execute() as Array<{ name: string }>
  return rows.map(row => row.name)
}

async function indexesOf(table: string): Promise<string[]> {
  const rows = await db.unsafe(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '${table}' AND name NOT LIKE 'sqlite_%'`).execute() as Array<{ name: string }>
  return rows.map(row => row.name)
}

afterEach(() => {
  resetDatabaseConnection()
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('a framework feature table the application already has', () => {
  test('is left as it is, and the rest are still created', async () => {
    useTempSqliteDb()
    await db.unsafe(`CREATE TABLE feature_flags (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      key TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1
    )`).execute()

    const result = await migrateFrameworkFeatureTables({ tables: ['feature_flags', 'queue_workers'] })

    expect(result).toEqual({ success: true, tables: ['queue_workers'], conflicts: ['feature_flags'] })
    expect(await columnsOf('feature_flags')).toEqual(['id', 'team_id', 'project_id', 'key', 'enabled'])
    expect(await indexesOf('feature_flags')).toEqual([])
    expect(await indexesOf('queue_workers')).toEqual(['queue_workers_heartbeat_at_index'])
  })

  test('the framework\'s own copy is migrated again without a conflict', async () => {
    useTempSqliteDb()
    expect(await migrateFrameworkFeatureTables({ tables: ['feature_flags'] })).toEqual({ success: true, tables: ['feature_flags'] })
    expect(await migrateFrameworkFeatureTables({ tables: ['feature_flags'] })).toEqual({ success: true, tables: ['feature_flags'] })
    expect(await indexesOf('feature_flags')).toEqual(['feature_flags_scope_index'])
  })
})
