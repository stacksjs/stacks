// MapsHQ #85: a team reads its own activity feed. Each row carries the team
// its subject belongs to, the request that wrote it and, on an update, what
// changed. `logActivity` files rows for things that are not model writes. An
// app whose `activities` table predates the columns keeps its feed.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureOrm, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock, migrateTraitTables } from '@stacksjs/database'
import { db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database/runtime'
import { defineModel } from '../src/define-model'
import { activityChanges, logActivity } from '../src/traits/activity-log'

const dir = mkdtempSync(join(tmpdir(), 'stacks-activity-feed-'))
const file = join(dir, 'app_test.sqlite')

let release: () => void
let previous: ReturnType<typeof resolvedDatabaseConfig>

const BASE_COLUMNS = 'id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, description TEXT, subject_type TEXT, subject_id INTEGER, properties TEXT, causer TEXT, user_id INTEGER, ip_address TEXT, created_at TEXT, updated_at TEXT'

async function rows(where = '1 = 1'): Promise<Array<Record<string, any>>> {
  return await db.unsafe(`SELECT * FROM activities WHERE ${where} ORDER BY id`).execute() as unknown as Array<Record<string, any>>
}

beforeAll(async () => {
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  previous = resolvedDatabaseConfig()
  initializeDbConfig({ database: { default: 'sqlite', connections: { ...previous.connections, sqlite: { database: file } }, queryLogging: { enabled: false } } })
  configureOrm({ database: file })
  await db.unsafe('CREATE TABLE af_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER, name TEXT, secret TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe(`CREATE TABLE activities (${BASE_COLUMNS}, team_id INTEGER, request_id TEXT, changes TEXT)`).execute()
})

afterAll(() => {
  releaseOrm()
  initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
  release()
  rmSync(dir, { recursive: true, force: true })
})

const Key: any = defineModel({
  name: 'AfKey',
  table: 'af_keys',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useActivityLog: true },
  attributes: { team_id: { fillable: true }, name: { fillable: true }, secret: { fillable: true } },
} as const)

describe('activityChanges', () => {
  test('lists each attribute that changed, as from and to', () => {
    expect(activityChanges({ name: 'a', role: 'viewer', n: 1 }, { name: 'b', role: 'viewer', n: '1' })).toEqual({ name: { from: 'a', to: 'b' } })
  })

  test('ignores updated_at and attributes it has no earlier value for', () => {
    expect(activityChanges({ updated_at: 'x' }, { updated_at: 'y', name: 'new' })).toEqual({})
  })

  test('is null without both sides', () => {
    expect(activityChanges(null, { a: 1 })).toBeNull()
    expect(activityChanges({ a: 1 }, undefined)).toBeNull()
  })
})

describe('model writes', () => {
  test('carry the subject\'s team and, on an update, what changed', async () => {
    const key = await Key.create({ team_id: 7, name: 'prod', secret: 'sk_live' })
    await Key.update(key.id, { name: 'production' })

    const [created, updated] = await rows(`subject_type = 'AfKey' AND subject_id = ${Number(key.id)}`)
    expect(created).toMatchObject({ type: 'afkey.created', team_id: 7, changes: null })
    expect(updated).toMatchObject({ type: 'afkey.updated', team_id: 7 })
    expect(JSON.parse(updated!.changes)).toEqual({ name: { from: 'prod', to: 'production' } })
  })

  test('never put a credential in what changed', async () => {
    const key = await Key.create({ team_id: 7, name: 'k', secret: 'one' })
    await Key.update(key.id, { secret: 'two' })
    const updated = (await rows(`subject_id = ${Number(key.id)} AND type = 'afkey.updated'`))[0]!
    expect(String(updated.changes ?? '')).not.toContain('two')
    expect(String(updated.properties ?? '')).not.toContain('two')
  })
})

describe('logActivity', () => {
  test('files an entry for the team, by the system when told so, without credentials', async () => {
    await logActivity({
      type: 'subscription.plan_changed',
      subject: { type: 'Subscription', id: 3 },
      teamId: 9,
      causer: 'system',
      properties: { from: 'pro', to: 'business', api_key: 'sk_live_x' },
    })
    const [row] = await rows('team_id = 9')
    expect(row).toMatchObject({ type: 'subscription.plan_changed', description: 'subscription.plan_changed', subject_type: 'Subscription', subject_id: 3, causer: 'system', user_id: null })
    expect(JSON.parse(row!.properties)).toEqual({ from: 'pro', to: 'business' })
  })

  test('has no causer outside a request when none is given', async () => {
    await logActivity({ type: 'team.pruned', teamId: 10 })
    const [row] = await rows('team_id = 10')
    expect(row).toMatchObject({ causer: null, user_id: null, request_id: null, subject_type: '' })
  })
})

describe('an activities table without the new columns', () => {
  test('still gets its row, without them', async () => {
    await db.unsafe('DROP TABLE activities').execute()
    await db.unsafe(`CREATE TABLE activities (${BASE_COLUMNS})`).execute()
    await logActivity({ type: 'api_key.rotated', teamId: 11, changes: { a: { from: 1, to: 2 } } })
    const [row] = await rows('type = \'api_key.rotated\'')
    expect(row).toMatchObject({ type: 'api_key.rotated' })
    expect(row).not.toHaveProperty('team_id')
  })

  test('gets them from `buddy migrate`', async () => {
    expect(await migrateTraitTables()).toEqual({ success: true })
    const columns = (await db.unsafe('PRAGMA table_info(activities)').execute() as unknown as Array<{ name: string }>).map(c => c.name)
    expect(columns).toEqual(expect.arrayContaining(['team_id', 'request_id', 'changes']))
    const indexes = (await db.unsafe('PRAGMA index_list(activities)').execute() as unknown as Array<{ name: string }>).map(i => i.name)
    expect(indexes).toContain('activities_team_feed_index')
    await logActivity({ type: 'api_key.revoked', teamId: 12 })
    expect(await rows('team_id = 12')).toHaveLength(1)
  })
})
