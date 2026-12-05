import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureOrm, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock, migrateAuditChains, migrateTraitTables, verifyAuditChain } from '@stacksjs/database'
import { db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database/runtime'
import { defineModel } from '../src/define-model'
import { auditAt, diffAudits, diffAuditSnapshots, restoreAuditTo, setAuditUser } from '../src/traits/audit'

const dir = mkdtempSync(join(tmpdir(), 'stacks-audit-tt-'))
const file = join(dir, 'audit_tt.sqlite')

let release: () => void
let previous: ReturnType<typeof resolvedDatabaseConfig>

const AuditedDoc: any = defineModel({
  name: 'AuditedDoc',
  table: 'audited_docs',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useAudit: true },
  attributes: {
    title: { fillable: true },
    body: { fillable: true },
    status: { fillable: true },
  },
} as const)

const StrictDoc: any = defineModel({
  name: 'StrictDoc',
  table: 'strict_docs',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useAudit: { transactional: true } },
  attributes: {
    title: { fillable: true },
  },
} as const)

beforeAll(async () => {
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  previous = resolvedDatabaseConfig()
  initializeDbConfig({
    database: {
      default: 'sqlite',
      connections: { ...previous.connections, sqlite: { database: file } },
      queryLogging: { enabled: false },
    },
  })
  configureOrm({ database: file })

  expect(await migrateTraitTables()).toEqual({ success: true })
  expect((await migrateAuditChains()).success).toBe(true)

  await db.unsafe(`
    CREATE TABLE audited_docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE strict_docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL
    )
  `).execute()
})

afterAll(() => {
  setAuditUser(null)
  releaseOrm()
  initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
  release()
  rmSync(dir, { recursive: true, force: true })
})

describe('audit trail time-travel, diff, and restore', () => {
  test('reconstructs historical state with Model.at() by audit id, chain_seq, and timestamp', async () => {
    const doc = await AuditedDoc.create({ title: 'v1', body: 'hello', status: 'draft' })
    await AuditedDoc.update(doc.id, { title: 'v2', status: 'review' })
    await AuditedDoc.update(doc.id, { body: 'hello world', status: 'published' })

    const trail = (await db.unsafe(
      'SELECT id, event, chain_seq, created_at FROM model_audits WHERE auditable_type = ? AND auditable_id = ? ORDER BY id ASC',
      ['AuditedDoc', doc.id],
    ).execute()) as unknown as Array<{ id: number, event: string, chain_seq: number, created_at: string }>

    expect(trail).toHaveLength(3)
    const [a1, a2, a3] = trail as [typeof trail[0], typeof trail[0], typeof trail[0]]

    // Lookup by audit id
    const snap1 = await AuditedDoc.at(doc.id, a1.id)
    expect(snap1).toMatchObject({ title: 'v1', body: 'hello', status: 'draft' })

    const snap2 = await AuditedDoc.at(doc.id, a2.id)
    expect(snap2).toMatchObject({ title: 'v2', body: 'hello', status: 'review' })

    const snap3 = await AuditedDoc.at(doc.id, a3.id)
    expect(snap3).toMatchObject({ title: 'v2', body: 'hello world', status: 'published' })

    // Standalone helper produces identical output
    expect(await auditAt('AuditedDoc', doc.id, a2.chain_seq)).toEqual(snap2)

    // Lookup by timestamp (future date yields latest state; epoch 0 yields null)
    const future = new Date(Date.now() + 60_000)
    expect(await AuditedDoc.at(doc.id, future)).toEqual(snap3)
    expect(await AuditedDoc.at(doc.id, new Date('2000-01-01T00:00:00.000Z'))).toBeNull()
  })

  test('computes structured { added, removed, changed } diffs with Model.diffAudits()', async () => {
    const doc = await AuditedDoc.create({ title: 'Alpha', body: 'One', status: 'draft' })
    await AuditedDoc.update(doc.id, { title: 'Beta', status: 'published' })
    await AuditedDoc.delete(doc.id)

    const trail = (await db.unsafe(
      'SELECT id, event FROM model_audits WHERE auditable_type = ? AND auditable_id = ? ORDER BY id ASC',
      ['AuditedDoc', doc.id],
    ).execute()) as unknown as Array<{ id: number, event: string }>

    const [createdRow, updatedRow, deletedRow] = trail as [typeof trail[0], typeof trail[0], typeof trail[0]]

    const diff12 = await AuditedDoc.diffAudits(doc.id, createdRow.id, updatedRow.id)
    expect(diff12.added).toEqual({})
    expect(diff12.removed).toEqual({})
    expect(diff12.changed).toEqual({
      title: { before: 'Alpha', after: 'Beta' },
      status: { before: 'draft', after: 'published' },
    })

    // Standalone diffAudits matches
    expect(await diffAudits('AuditedDoc', doc.id, createdRow.id, updatedRow.id)).toEqual(diff12)

    // Diff into deleted state shows all attributes removed
    const diff23 = await AuditedDoc.diffAudits(doc.id, updatedRow.id, deletedRow.id)
    expect(diff23.removed).toMatchObject({ title: 'Beta', body: 'One', status: 'published' })
    expect(diff23.added).toEqual({})

    // Pure snapshot helper handles added/removed/changed
    const pureDiff = diffAuditSnapshots({ a: 1, b: 2 }, { b: 3, c: 4 })
    expect(pureDiff).toEqual({
      added: { c: 4 },
      removed: { a: 1 },
      changed: { b: { before: 2, after: 3 } },
    })
  })

  test('Model.restoreTo() supports dryRun preview and transactional live restore with audited restored event', async () => {
    const doc = await AuditedDoc.create({ title: 'Original', body: 'Initial body', status: 'draft' })
    await AuditedDoc.update(doc.id, { title: 'Corrupted', body: 'Bad edit', status: 'archived' })

    const trailBefore = (await db.unsafe(
      'SELECT id, event FROM model_audits WHERE auditable_type = ? AND auditable_id = ? ORDER BY id ASC',
      ['AuditedDoc', doc.id],
    ).execute()) as unknown as Array<{ id: number, event: string }>
    const v1AuditId = trailBefore[0]!.id

    // Dry-run does not modify the live row or write an audit entry
    const preview = await AuditedDoc.restoreTo(doc.id, v1AuditId, {
      dryRun: true,
      actor: 77,
      reason: 'Accidental edit',
    })
    expect(preview.dryRun).toBe(true)
    expect(preview.restored).toBe(false)
    expect(preview.diff.changed).toMatchObject({
      title: { before: 'Corrupted', after: 'Original' },
      body: { before: 'Bad edit', after: 'Initial body' },
      status: { before: 'archived', after: 'draft' },
    })
    expect((await AuditedDoc.find(doc.id)).title).toBe('Corrupted')

    // Real restore updates DB row and appends a 'restored' audit entry inside the hash chain
    const result = await AuditedDoc.restoreTo(doc.id, v1AuditId, {
      actor: 77,
      reason: 'Accidental edit',
    })
    expect(result.restored).toBe(true)
    expect(result.dryRun).toBe(false)
    expect(result.actor).toBe(77)
    expect(result.reason).toBe('Accidental edit')

    const live = await AuditedDoc.find(doc.id)
    expect(live.title).toBe('Original')
    expect(live.body).toBe('Initial body')
    expect(live.status).toBe('draft')

    const trailAfter = await AuditedDoc.audits(doc.id)
    const restoredEntry = trailAfter.find((r: Record<string, unknown>) => r.event === 'restored')
    expect(restoredEntry).toBeDefined()
    expect(Number(restoredEntry.user_id)).toBe(77)
    expect(restoredEntry.new_values).toMatchObject({ title: 'Original', body: 'Initial body', status: 'draft' })

    // Re-inserting a hard-deleted row via standalone restoreAuditTo
    await AuditedDoc.delete(doc.id)
    expect(await AuditedDoc.find(doc.id)).toBeUndefined()
    const resurrected = await restoreAuditTo('AuditedDoc', 'audited_docs', doc.id, v1AuditId, { actor: 99 })
    expect(resurrected.restored).toBe(true)
    const back = await AuditedDoc.find(doc.id)
    expect(back).toBeDefined()
    expect(back.title).toBe('Original')

    // Hash chain remains completely intact across all created/updated/deleted/restored rows!
    const report = await verifyAuditChain('model_audits')
    expect(report).toMatchObject({ status: 'ok', break: null, outside: 0 })
  })
})

describe('transactional instance writes with useAudit: { transactional: true }', () => {
  test('rolls back instance save(), update(), and delete() when the audit insert fails', async () => {
    const doc = await StrictDoc.create({ title: 'Initial' })

    // Install a SQLite trigger that forces inserts into model_audits for StrictDoc to fail
    await db.unsafe(`
      CREATE TRIGGER fail_strict_doc_audit
      BEFORE INSERT ON model_audits
      WHEN NEW.auditable_type = 'StrictDoc'
      BEGIN
        SELECT RAISE(ABORT, 'simulated audit failure');
      END
    `).execute()

    try {
      // 1) instance.update() rolls back when audit fails
      const instForUpdate = await StrictDoc.find(doc.id)
      await expect(instForUpdate.update({ title: 'ShouldRollBackUpdate' })).rejects.toThrow(/simulated audit failure/)
      const afterFailedUpdate = await StrictDoc.find(doc.id)
      expect(afterFailedUpdate.title).toBe('Initial')

      // 2) instance.save() on dirty attribute rolls back when audit fails
      const instForSave = await StrictDoc.find(doc.id)
      instForSave.title = 'ShouldRollBackSave'
      await expect(instForSave.save()).rejects.toThrow(/simulated audit failure/)
      const afterFailedSave = await StrictDoc.find(doc.id)
      expect(afterFailedSave.title).toBe('Initial')

      // 3) instance.delete() rolls back when audit fails
      const instForDelete = await StrictDoc.find(doc.id)
      await expect(instForDelete.delete()).rejects.toThrow(/simulated audit failure/)
      const afterFailedDelete = await StrictDoc.find(doc.id)
      expect(afterFailedDelete).not.toBeNull()
      expect(afterFailedDelete.title).toBe('Initial')
    }
    finally {
      await db.unsafe('DROP TRIGGER IF EXISTS fail_strict_doc_audit').execute()
    }

    // Once trigger is removed, instance update & delete succeed and record audit rows cleanly
    const working = await StrictDoc.find(doc.id)
    await working.update({ title: 'Committed' })
    expect((await StrictDoc.find(doc.id)).title).toBe('Committed')

    const report = await verifyAuditChain('model_audits')
    expect(report).toMatchObject({ status: 'ok', break: null, outside: 0 })
  })
})
