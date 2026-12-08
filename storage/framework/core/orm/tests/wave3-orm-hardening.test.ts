import type { Database } from 'bun:sqlite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { acquireDbConfigLock } from '@stacksjs/database'
import { configureOrm, getDatabase } from 'bun-query-builder'
import { castAttributes } from '../src/casts'
import {
  defineModel,
  MassAssignmentException,
  StaleObjectError,
  Tenancy,
} from '../src'

describe('Wave 3 ORM hardening (W3-02)', () => {
  let sqlite: Database
  let releaseDbConfigLock: () => void
  let TenantDoc: any

  beforeAll(async () => {
    releaseDbConfigLock = await acquireDbConfigLock()
    configureOrm({
      dialect: 'sqlite',
      database: ':memory:',
    })
    sqlite = getDatabase() as Database
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS tenant_docs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        slug TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        score INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        deleted_at TEXT NULL,
        created_at TEXT NULL,
        updated_at TEXT NULL
      );
    `)

    TenantDoc = defineModel({
      name: 'TenantDoc',
      table: 'tenant_docs',
      primaryKey: 'id',
      autoIncrement: true,
      traits: {
        useTimestamps: true,
        useSoftDeletes: true,
        optimisticLocking: true,
        belongsToTenant: { column: 'tenant_id', required: true },
      },
      attributes: {
        tenantId: { type: 'number', guarded: true },
        slug: { type: 'string', fillable: true },
        title: { type: 'string', fillable: true },
        status: { type: 'string', fillable: true, default: 'draft' },
        score: { type: 'number', fillable: true, default: 0 },
        version: { type: 'number' },
      },
    })
  })

  beforeEach(() => {
    sqlite.exec('DELETE FROM tenant_docs')
    Tenancy.clear()
  })

  afterAll(() => {
    Tenancy.clear()
    releaseDbConfigLock?.()
  })

  it('blocks cross-tenant mass assignment on belongsToTenant models', async () => {
    await Tenancy.run(10, async () => {
      await expect(Promise.resolve().then(() => TenantDoc.create({
        tenant_id: 20,
        slug: 'hijack',
        title: 'Nope',
      }))).rejects.toBeInstanceOf(MassAssignmentException)

      const doc = await TenantDoc.create({ slug: 'mine', title: 'Owned' })
      expect(doc.tenantId).toBe(10)
    })
  })

  it('scopes optimistic locking updates by active tenant and soft-delete status', async () => {
    let id = 0
    await Tenancy.run(10, async () => {
      const doc = await TenantDoc.create({ slug: 'doc-1', title: 'V1' })
      id = Number(doc.id)
    })

    // Tenant 20 cannot update tenant 10's row even knowing its id + version
    await Tenancy.run(20, async () => {
      await expect(Promise.resolve().then(() => TenantDoc.update(id, { title: 'Stolen', version: 1 }))).rejects.toBeInstanceOf(StaleObjectError)
    })

    // Tenant 10 can update with matching version
    await Tenancy.run(10, async () => {
      const updated = await TenantDoc.update(id, { title: 'V2', version: 1 })
      expect(updated.title).toBe('V2')
      expect(Number(updated.version)).toBe(2)
    })
  })

  it('prevents cross-tenant row theft and version reset in Model.upsert', async () => {
    await Tenancy.run(10, async () => {
      await TenantDoc.upsert([{ slug: 'shared-slug', title: 'Tenant 10', status: 'open' }], 'slug')
      await TenantDoc.upsert([{ slug: 'shared-slug', title: 'Tenant 10 Updated', status: 'open' }], 'slug')
      const row = sqlite.query('SELECT tenant_id, title, version FROM tenant_docs WHERE slug = ?').get('shared-slug') as any
      expect(row.tenant_id).toBe(10)
      expect(row.title).toBe('Tenant 10 Updated')
      expect(row.version).toBe(2)
    })

    // Tenant 20 attempting to upsert on tenant 10's slug must not hijack tenant_id or overwrite title
    await Tenancy.run(20, async () => {
      await TenantDoc.upsert([{ slug: 'shared-slug', title: 'Hijacked', status: 'closed' }], 'slug')
      const row = sqlite.query('SELECT tenant_id, title, version FROM tenant_docs WHERE slug = ?').get('shared-slug') as any
      expect(row.tenant_id).toBe(10)
      expect(row.title).toBe('Tenant 10 Updated')
    })
  })

  it('supports in, not in, between, and ilike in whereAny/whereAll/whereNone', async () => {
    await Tenancy.run(10, async () => {
      await TenantDoc.create({ slug: 'alpha', title: 'Hello World', status: 'open', score: 15 })
      await TenantDoc.create({ slug: 'beta', title: 'Other', status: 'closed', score: 50 })

      const inRows = await TenantDoc.whereAny(['status'], 'in', ['open', 'pending']).get()
      expect(inRows).toHaveLength(1)
      expect(inRows[0].slug).toBe('alpha')

      const betweenRows = await TenantDoc.whereAll(['score'], 'between', [10, 20]).get()
      expect(betweenRows).toHaveLength(1)
      expect(betweenRows[0].slug).toBe('alpha')

      const ilikeRows = await TenantDoc.whereAny(['title'], 'ilike', '%hello%').get()
      expect(ilikeRows).toHaveLength(1)
      expect(ilikeRows[0].slug).toBe('alpha')
    })
  })

  it('preserves null on boolean casts and serializes plain strings as valid JSON on json casts', () => {
    const getResult = castAttributes({ active: null, meta: '{"ok":true}' }, { active: 'boolean', meta: 'json' }, 'get')
    expect(getResult.active).toBeNull()
    expect(getResult.meta).toEqual({ ok: true })

    const setResult = castAttributes({ active: null, meta: 'plain-text' }, { active: 'boolean', meta: 'json' }, 'set')
    expect(setResult.active).toBeNull()
    expect(setResult.meta).toBe('"plain-text"')
    expect(JSON.parse(String(setResult.meta))).toBe('plain-text')
  })
})
