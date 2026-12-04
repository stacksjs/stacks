// stacksjs/stacks#3591. `useAudit` wrote to `model_audits`, which nothing
// created, so no audit row was ever stored. And both trails recorded only the
// static `Model.update(id, data)` / `Model.delete(id)`: an instance write such
// as `(await Project.find(id)).update({ name })` left no audit row and no
// `activities` row.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureOrm, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock, migrateAuditChains, migrateTraitTables, verifyAuditChain } from '@stacksjs/database'
import { db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database/runtime'
import { defineModel } from '../src/define-model'

const dir = mkdtempSync(join(tmpdir(), 'stacks-audit-trail-'))
const file = join(dir, 'app_test.sqlite')

let release: () => void
let previous: ReturnType<typeof resolvedDatabaseConfig>

interface AuditRow { auditable_id: string, event: string, old_values: string | null, new_values: string | null }
interface ActivityRow { type: string, subject_id: number }

async function audits(): Promise<AuditRow[]> {
  return await db.unsafe('SELECT auditable_id, event, old_values, new_values FROM model_audits WHERE auditable_type = \'AtProject\' ORDER BY id').execute() as unknown as AuditRow[]
}

async function activities(): Promise<ActivityRow[]> {
  return await db.unsafe('SELECT type, subject_id FROM activities WHERE subject_type = \'AtProject\' ORDER BY rowid').execute() as unknown as ActivityRow[]
}

beforeAll(async () => {
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  previous = resolvedDatabaseConfig()
  initializeDbConfig({ database: { default: 'sqlite', connections: { ...previous.connections, sqlite: { database: file } }, queryLogging: { enabled: false } } })
  // The model executor and the `db` facade the trails write through share one file.
  configureOrm({ database: file })

  // What `buddy migrate` and refreshDatabase() both run.
  const migrated = await migrateTraitTables()
  expect(migrated).toEqual({ success: true })
  expect((await migrateAuditChains()).success).toBe(true)

  await db.unsafe('CREATE TABLE at_projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created_at TEXT, updated_at TEXT)').execute()
  // The Activity model's table, which the generated migrations create in an app.
  await db.unsafe('CREATE TABLE activities (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, description TEXT, subject_type TEXT, subject_id INTEGER, properties TEXT, causer TEXT, user_id INTEGER, ip_address TEXT, created_at TEXT, updated_at TEXT)').execute()
})

afterAll(() => {
  releaseOrm()
  initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
  release()
  rmSync(dir, { recursive: true, force: true })
})

const Project: any = defineModel({
  name: 'AtProject',
  table: 'at_projects',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useAudit: true, useActivityLog: true },
  attributes: { name: { fillable: true } },
} as const)

describe('model_audits', () => {
  test('is created by the trait-table guarantees', async () => {
    const tables = await db.unsafe('SELECT name FROM sqlite_master WHERE type = \'table\' AND name = \'model_audits\'').execute() as unknown as Array<{ name: string }>
    expect(tables).toEqual([{ name: 'model_audits' }])
  })
})

describe('static writes', () => {
  test('write one audit row and one activity per create, update and delete', async () => {
    const project = await Project.create({ name: 'static' })
    await Project.update(project.id, { name: 'static 2' })
    await Project.delete(project.id)

    const trail = (await audits()).filter(row => Number(row.auditable_id) === Number(project.id))
    expect(trail.map(row => row.event)).toEqual(['created', 'updated', 'deleted'])
    expect(JSON.parse(trail[1]!.old_values!)).toMatchObject({ name: 'static' })
    expect(JSON.parse(trail[1]!.new_values!)).toMatchObject({ name: 'static 2' })

    const feed = (await activities()).filter(row => row.subject_id === Number(project.id))
    expect(feed.map(row => row.type)).toEqual(['atproject.created', 'atproject.updated', 'atproject.deleted'])
  })
})

describe('instance writes', () => {
  test('row.update() and row.save() are audited with what changed, and logged', async () => {
    const project = await Project.create({ name: 'first' })
    const row = await Project.find(project.id)
    await row.update({ name: 'second' })
    const again = await Project.find(project.id)
    again.name = 'third'
    await again.save()

    const trail = (await audits()).filter(row => Number(row.auditable_id) === Number(project.id))
    expect(trail.map(entry => entry.event)).toEqual(['created', 'updated', 'updated'])
    expect(JSON.parse(trail[1]!.old_values!)).toMatchObject({ name: 'first' })
    expect(JSON.parse(trail[1]!.new_values!)).toMatchObject({ name: 'second' })
    expect(JSON.parse(trail[2]!.old_values!)).toMatchObject({ name: 'second' })
    expect(JSON.parse(trail[2]!.new_values!)).toMatchObject({ name: 'third' })

    const feed = (await activities()).filter(entry => entry.subject_id === Number(project.id))
    expect(feed.map(entry => entry.type)).toEqual(['atproject.created', 'atproject.updated', 'atproject.updated'])
  })

  test('row.delete() is audited and logged once', async () => {
    const project = await Project.create({ name: 'doomed' })
    const row = await Project.find(project.id)
    await row.delete()

    const trail = (await audits()).filter(entry => Number(entry.auditable_id) === Number(project.id))
    expect(trail.map(entry => entry.event)).toEqual(['created', 'deleted'])
    expect(JSON.parse(trail[1]!.old_values!)).toMatchObject({ name: 'doomed' })

    const feed = (await activities()).filter(entry => entry.subject_id === Number(project.id))
    expect(feed.map(entry => entry.type)).toEqual(['atproject.created', 'atproject.deleted'])
  })
})

describe('the model_audits hash chain (stacksjs/stacks#3611)', () => {
  test('every audit row above is a link, and the chain verifies', async () => {
    const written = (await db.unsafe('SELECT COUNT(*) AS n FROM model_audits').execute() as unknown as Array<{ n: number }>)[0]!.n
    expect(written).toBeGreaterThan(0)
    const report = await verifyAuditChain('model_audits')
    expect(report).toMatchObject({ status: 'ok', checked: written, outside: 0, break: null })
  })

  test('an edited audit row is reported where it is', async () => {
    const [row] = await db.unsafe('SELECT id, chain_seq FROM model_audits ORDER BY chain_seq LIMIT 1 OFFSET 1').execute() as unknown as Array<{ id: number, chain_seq: number }>
    await db.unsafe('UPDATE model_audits SET user_id = 999 WHERE id = ?', [row!.id]).execute()
    expect((await verifyAuditChain('model_audits')).break).toMatchObject({ seq: row!.chain_seq, id: String(row!.id), reason: 'edited' })
  })
})
