/**
 * A create hands back the row it stored, declared defaults included
 * (stacksjs/stacks#3584).
 *
 * The migration writes each declared `default` as the column's `DEFAULT`, so a
 * create that left the attribute out stored it, but returned only what the
 * caller sent. The table here has no column defaults but one: a value that
 * reaches it was written by the ORM's own INSERT, which is the statement every
 * dialect is sent (Postgres and MySQL differ only in how the generated key is
 * read back), so the stored row shows what the INSERT carried everywhere.
 *
 * The one is `secret`, a guarded column. The query builder leaves a guarded
 * column out of a create's INSERT, so its stored value is the column's
 * `DEFAULT`, which the migration takes from the same declaration.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { configureOrm, getDatabase } from 'bun-query-builder'
import { acquireDbConfigLock } from '@stacksjs/database'
import { schema } from '@stacksjs/validation/runtime'
import { defineModel } from '../src/define-model'

describe('a create returns the declared defaults it stored', () => {
  let db: Database
  let releaseDbConfigLock: () => void
  const seen: Record<string, unknown>[] = []

  beforeAll(async () => {
    releaseDbConfigLock = await acquireDbConfigLock()
    configureOrm({ database: ':memory:' })
    db = getDatabase()
    db.run(`CREATE TABLE cdd_builds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      release TEXT NOT NULL,
      status TEXT NOT NULL,
      pinned INTEGER NOT NULL,
      attempts INTEGER NOT NULL,
      region_code TEXT NOT NULL,
      secret TEXT NOT NULL DEFAULT 'none',
      note TEXT,
      created_at TEXT,
      updated_at TEXT
    )`)
  })

  afterAll(() => {
    releaseDbConfigLock()
  })

  const Build = defineModel({
    name: 'CddBuild',
    table: 'cdd_builds',
    primaryKey: 'id',
    autoIncrement: true,
    traits: { useTimestamps: true },
    attributes: {
      release: { type: 'string', fillable: true, required: true },
      status: { fillable: true, required: true, default: 'queued', validation: { rule: schema.enum(['queued', 'running', 'done']) } },
      pinned: { type: 'boolean', fillable: true, required: true, default: false },
      attempts: { type: 'number', fillable: true, required: true, default: 0 },
      regionCode: { type: 'string', fillable: true, default: 'eu' },
      // Guarded: not the caller's to send, still the model's to default.
      secret: { type: 'string', guarded: true, default: 'none' },
      note: { type: 'string', fillable: true },
    },
    set: { release: (attrs: Record<string, unknown>) => String(attrs.release).toLowerCase() },
    casts: { pinned: 'boolean' },
    hooks: {
      beforeCreate: (data: Record<string, unknown>) => { seen.push({ ...data }) },
    },
  } as any) as any

  const stored = (id: unknown): any => db.query('SELECT * FROM cdd_builds WHERE id = ?').get(id as number)

  it('returns a defaulted enum, boolean and number, as stored', async () => {
    const build = await Build.create({ release: 'R1' })
    expect(build.status).toBe('queued')
    expect(build.pinned).toBe(false)
    expect(build.attempts).toBe(0)
    expect(build.regionCode).toBe('eu')
    expect(build.secret).toBe('none')
    expect(build.release).toBe('r1')

    const row = stored(build.id)
    expect(row.status).toBe('queued')
    expect(row.pinned).toBe(0)
    expect(row.attempts).toBe(0)
    expect(row.region_code).toBe('eu')
    expect(row.note).toBeNull()

    const read = await Build.find(build.id)
    expect(read.status).toBe(build.status)
    expect(read.pinned).toBe(build.pinned)
    expect(read.attempts).toBe(build.attempts)
  })

  it('shows the defaults to the creating hooks', async () => {
    seen.length = 0
    await Build.create({ release: 'r-hook' })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ status: 'queued', pinned: false, attempts: 0, region_code: 'eu' })
  })

  it('keeps a value the caller sent, under either name, and an explicit null', async () => {
    const build = await Build.create({ release: 'r2', status: 'running', pinned: true, attempts: 3, region_code: 'us', note: null })
    expect(build.status).toBe('running')
    expect(build.pinned).toBe(true)
    expect(build.attempts).toBe(3)
    expect(build.regionCode).toBe('us')
    const row = stored(build.id)
    expect(row).toMatchObject({ status: 'running', pinned: 1, attempts: 3, region_code: 'us' })

    const camel = await Build.create({ release: 'r3', regionCode: 'ap' })
    expect(camel.regionCode).toBe('ap')
    expect(stored(camel.id).region_code).toBe('ap')
  })

  it('takes an undefined value for a missing one', async () => {
    const build = await Build.create({ release: 'r4', status: undefined })
    expect(build.status).toBe('queued')
    expect(stored(build.id).status).toBe('queued')
  })

  it('does not hold a default to the mass-assignment rules', async () => {
    // `secret` is guarded: sending it is refused, defaulting it is not.
    await expect(Promise.resolve().then(() => Build.create({ release: 'r5', secret: 'x' }))).rejects.toThrow(/guarded/)
    const build = await Build.create({ release: 'r5' })
    expect(build.secret).toBe('none')
  })

  it('applies to every record of createMany', async () => {
    const made = await Build.createMany([{ release: 'm1' }, { release: 'm2', status: 'done', attempts: 2 }])
    expect(made.map((m: any) => [m.status, m.pinned, m.attempts])).toEqual([['queued', false, 0], ['done', false, 2]])
    expect(made.map((m: any) => stored(m.id).status)).toEqual(['queued', 'done'])
  })

  it('applies to firstOrCreate and updateOrCreate when they insert', async () => {
    const first = await Build.firstOrCreate({ release: 'f1' })
    expect(first.status).toBe('queued')
    expect(stored(first.id).attempts).toBe(0)

    const upserted = await Build.updateOrCreate({ release: 'u1' }, { attempts: 5 })
    expect(upserted.status).toBe('queued')
    expect(upserted.attempts).toBe(5)
    expect(stored(upserted.id)).toMatchObject({ status: 'queued', attempts: 5, pinned: 0 })
  })

  it('applies to forceCreate and to a made instance that is saved', async () => {
    const forced = await Build.forceCreate({ release: 'fc', secret: 'set' })
    expect(forced.status).toBe('queued')
    expect(forced.secret).toBe('set')
    expect(stored(forced.id)).toMatchObject({ status: 'queued', secret: 'set', attempts: 0 })

    const made = Build.make({ release: 'mk' })
    await made.save()
    expect(made.status).toBe('queued')
    expect(stored(made.id)).toMatchObject({ status: 'queued', pinned: 0, attempts: 0 })
  })

  it('validates a default like a sent value', async () => {
    const Broken = defineModel({
      name: 'CddBroken',
      table: 'cdd_builds',
      primaryKey: 'id',
      autoIncrement: true,
      attributes: {
        release: { type: 'string', fillable: true },
        status: { fillable: true, default: 'nope', validation: { rule: schema.enum(['queued']) } },
      },
    } as any) as any
    await expect(Promise.resolve().then(() => Broken.create({ release: 'b' }))).rejects.toThrow()
  })

  it('does not default an update', async () => {
    const build = await Build.create({ release: 'up', status: 'running', attempts: 4 })
    const updated = await Build.update(build.id, { note: 'n' })
    expect(updated.status).toBe('running')
    expect(updated.attempts).toBe(4)
  })
})
