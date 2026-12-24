import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import process from 'node:process'
import { acquireDbConfigLock } from '@stacksjs/database'
import { configureOrm, getDatabase, releaseOrm } from 'bun-query-builder'
import { decryptRow, defineModel, encryptRow, isEncrypted } from '../src'

// An `encrypted: true` attribute was encrypted by `create()` and the static
// `Model.update(id, data)` only. `row.update()`, `row.save()` and a query's
// `update()` stored it as plain text. Every test here reads the raw column, so
// a value that is only encrypted on the way back out cannot pass.

const TABLE = 'encrypted_write_probes'

let hookToken: string | undefined
const seenByHook: unknown[] = []

function define(name: string, extra: Record<string, unknown> = {}) {
  return defineModel({
    name,
    table: TABLE,
    attributes: {
      name: { type: 'string', fillable: true, unique: true },
      visits: { type: 'number', fillable: true },
      ownerId: { type: 'number', fillable: true },
      apiToken: { type: 'string', fillable: true, encrypted: true },
      guardedToken: { type: 'string', guarded: true, encrypted: true },
    },
    ...extra,
  } as never) as any
}

const Probe = define('EncryptedWriteProbe')
const Hooked = define('EncryptedWriteHookedProbe', {
  hooks: {
    beforeCreate: (data: Record<string, unknown>) => {
      seenByHook.push(data.api_token)
      if (hookToken) data.api_token = hookToken
    },
    beforeUpdate: (model: { set: (name: string, value: unknown) => unknown }, data: Record<string, unknown>) => {
      seenByHook.push(data.api_token)
      if (hookToken) {
        data.api_token = hookToken
        model.set('api_token', hookToken)
      }
    },
    afterUpdate: (model: { _attributes: Record<string, unknown> }) => {
      seenByHook.push(model._attributes.api_token)
    },
  },
})
const Upper = define('EncryptedWriteSetterProbe', {
  set: { api_token: (attributes: Record<string, unknown>) => String(attributes.api_token).toUpperCase() },
})
const Cast = define('EncryptedWriteCastProbe', { casts: { api_token: 'json' } })
const Owner = defineModel({
  name: 'EncryptedWriteOwnerProbe',
  table: 'encrypted_write_owners',
  hasMany: { probes: { model: 'EncryptedWriteProbe', foreignKey: 'owner_id' } },
  attributes: { name: { type: 'string', fillable: true } },
} as never) as any
const Locked = define('EncryptedWriteLockedProbe', { traits: { optimisticLocking: true } })

let unlock: () => void
beforeAll(async () => {
  process.env.APP_KEY ??= 'encrypted-attribute-writes-test-key'
  unlock = await acquireDbConfigLock()
  configureOrm({ database: ':memory:' })
  getDatabase().run(`CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, name TEXT UNIQUE, visits INTEGER DEFAULT 0, owner_id INTEGER, api_token TEXT, guarded_token TEXT, version INTEGER DEFAULT 1)`)
  getDatabase().run('CREATE TABLE encrypted_write_owners (id INTEGER PRIMARY KEY, name TEXT)')
})

afterAll(() => {
  releaseOrm()
  unlock?.()
})

let count = 0
const unique = (label: string) => `${label}-${++count}`
const raw = (id: unknown, column = 'api_token') =>
  (getDatabase().query(`SELECT ${column} AS value FROM ${TABLE} WHERE id = ?`).get(id as number) as { value: unknown }).value

/** The stored value is one envelope, and `plain` is what that one envelope holds. */
async function expectStored(id: unknown, plain: string, column = 'api_token') {
  const value = raw(id, column)
  expect(isEncrypted(value)).toBe(true)
  expect((await decryptRow(TABLE, { [column]: value }))[column]).toBe(plain)
}

describe('a write to an encrypted attribute stores ciphertext', () => {
  test('row.update()', async () => {
    const created = await Probe.create({ name: unique('update'), apiToken: 'first' })
    await expectStored(created.id, 'first')
    const row = await Probe.find(created.id)
    await row.update({ apiToken: 'second' })
    await expectStored(created.id, 'second')
    expect(row.apiToken).toBe('second')
    await row.update({ api_token: 'third' })
    await expectStored(created.id, 'third')
    expect(row.isDirty('api_token')).toBe(false)
  })

  for (const method of ['updateAsync', 'updateOrFail', 'updateQuietly', 'updateAsyncQuietly']) {
    test(`row.${method}()`, async () => {
      const created = await Probe.create({ name: unique(method), apiToken: 'first' })
      const row = await Probe.find(created.id)
      await row[method]({ apiToken: 'second' })
      await expectStored(created.id, 'second')
      expect(row.apiToken).toBe('second')
    })
  }

  for (const method of ['save', 'saveAsync', 'saveOrFail', 'saveQuietly', 'saveAsyncQuietly']) {
    test(`row.${method}(), on a stored row and on a new one`, async () => {
      const created = await Probe.create({ name: unique(method), apiToken: 'first' })
      const row = await Probe.find(created.id)
      row.fill({ apiToken: 'second' })
      await row[method]()
      await expectStored(created.id, 'second')
      expect(row.apiToken).toBe('second')

      const fresh = await Probe.make({ name: unique(method), apiToken: 'new row' })
      await fresh[method]()
      await expectStored(fresh.id, 'new row')
      expect(fresh.apiToken).toBe('new row')
    })
  }

  test('row.save() after assigning the property', async () => {
    const created = await Probe.create({ name: unique('assign'), apiToken: 'first' })
    const row = await Probe.find(created.id)
    row.api_token = 'assigned'
    await row.save()
    await expectStored(created.id, 'assigned')
  })

  test('a query\'s update(), by attribute and by column name', async () => {
    const { id } = await Probe.create({ name: unique('query'), apiToken: 'first' })
    await Probe.where('id', id).update({ api_token: 'by column' })
    await expectStored(id, 'by column')
    await Probe.query().where('id', '=', id).update({ apiToken: 'by attribute' })
    await expectStored(id, 'by attribute')
    await Probe.whereIn('id', [id]).whereNotNull('name').update({ api_token: 'chained' })
    await expectStored(id, 'chained')
    await Probe.with().where('id', id).update({ api_token: 'eager' })
    await expectStored(id, 'eager')
  })

  test('a row loaded through another model\'s relation', async () => {
    const owner = await Owner.create({ name: 'Owner' })
    const { id } = await Probe.create({ name: unique('related'), ownerId: owner.id, apiToken: 'first' })
    const [loaded] = await Owner.with('probes').where('id', owner.id).get()
    const [row] = loaded.probes
    expect(row.id).toBe(id)
    await row.update({ apiToken: 'second' })
    await expectStored(id, 'second')
    await row.update({ visits: 5 })
    await expectStored(id, 'second')
  })

  test('the static update and the force helpers, guarded columns included', async () => {
    const { id } = await Probe.create({ name: unique('static'), apiToken: 'first' })
    await Probe.update(id, { apiToken: 'static' })
    await expectStored(id, 'static')
    await Probe.forceUpdate(id, { guardedToken: 'forced' })
    await expectStored(id, 'forced', 'guarded_token')
    const forced = await Probe.forceCreate({ name: unique('force'), guardedToken: 'forced create' })
    await expectStored(forced.id, 'forced create', 'guarded_token')
    expect(forced.guardedToken).toBe('forced create')
  })

  test('createMany(), firstOrCreate(), updateOrCreate(), createOrFirst() and firstOrNew()', async () => {
    const many = await Probe.createMany([{ name: unique('many'), apiToken: 'one' }, { name: unique('many'), apiToken: 'two' }])
    await expectStored(many[0].id, 'one')
    await expectStored(many[1].id, 'two')
    const first = await Probe.firstOrCreate({ name: unique('first') }, { apiToken: 'first' })
    await expectStored(first.id, 'first')
    const name = unique('upsertish')
    const inserted = await Probe.updateOrCreate({ name }, { apiToken: 'inserted' })
    await expectStored(inserted.id, 'inserted')
    await Probe.updateOrCreate({ name }, { apiToken: 'updated' })
    await expectStored(inserted.id, 'updated')
    const raced = await Probe.createOrFirst({ name: unique('race') }, { apiToken: 'raced' })
    await expectStored(raced.id, 'raced')
    const pending = await Probe.firstOrNew({ name: unique('new') }, { apiToken: 'pending' })
    await pending.save()
    await expectStored(pending.id, 'pending')
  })

  test('upsert(), insertOrIgnore() and the extras of an increment', async () => {
    const idOf = (name: string) => (getDatabase().query(`SELECT id FROM ${TABLE} WHERE name = ?`).get(name) as { id: number }).id
    const upserted = unique('upsert')
    await Probe.upsert([{ name: upserted, apiToken: 'upserted' }], 'name')
    await expectStored(idOf(upserted), 'upserted')
    const ignored = unique('ignore')
    await Probe.insertOrIgnore([{ name: ignored, apiToken: 'ignored' }])
    await expectStored(idOf(ignored), 'ignored')
    const row = await Probe.find(idOf(ignored))
    await row.increment('visits', 1, { apiToken: 'counted' })
    await expectStored(row.id, 'counted')
  })

  test('a model with optimistic locking', async () => {
    const { id } = await Locked.create({ name: unique('locked'), apiToken: 'first' })
    const row = await Locked.find(id)
    await row.update({ apiToken: 'second' })
    await expectStored(id, 'second')
    expect(row.apiToken).toBe('second')
    await Locked.update(id, { apiToken: 'third' })
    await expectStored(id, 'third')
  })

  test('a value of a type a cast turns into text', async () => {
    const created = await Cast.create({ name: unique('cast'), api_token: { key: 'first' } })
    await expectStored(created.id, '{"key":"first"}')
    await Cast.update(created.id, { api_token: { key: 'second' } })
    await expectStored(created.id, '{"key":"second"}')
  })
})

describe('a value is encrypted once', () => {
  test('ciphertext handed to a write is stored as it is', async () => {
    const { id } = await Probe.create({ name: unique('once'), apiToken: 'first' })
    const { api_token } = await encryptRow(TABLE, { api_token: 'already' })
    const row = await Probe.find(id)
    await row.update({ api_token })
    expect(raw(id)).toBe(api_token)
    expect(row.apiToken).toBe('already')
    const again = (await encryptRow(TABLE, { api_token: 'again' })).api_token
    await Probe.where('id', id).update({ api_token: again })
    expect(raw(id)).toBe(again)
  })

  test('repeated writes hold one envelope, and null stays null', async () => {
    const { id } = await Probe.create({ name: unique('repeat'), apiToken: 'first' })
    const row = await Probe.find(id)
    for (const value of ['second', 'third', 'fourth']) {
      await row.update({ apiToken: value })
      await expectStored(id, value)
    }
    await row.update({ apiToken: null })
    expect(raw(id)).toBeNull()
  })

  test('changing another attribute leaves the stored value alone', async () => {
    const created = await Probe.create({ name: unique('other'), apiToken: 'kept' })
    const before = raw(created.id)
    expect(created.isDirty('api_token')).toBe(false)
    await created.update({ visits: 1 })
    expect(raw(created.id)).toBe(before)
    const found = await Probe.find(created.id)
    await found.update({ visits: 2 })
    await found.update({ visits: 3 })
    expect(raw(created.id)).toBe(before)
    expect(found.apiToken).toBe('kept')
    const forced = await Probe.forceCreate({ name: unique('other'), apiToken: 'kept' })
    const forcedBefore = raw(forced.id)
    await forced.update({ visits: 1 })
    expect(raw(forced.id)).toBe(forcedBefore)
  })
})

describe('hooks and setters around an encrypted attribute', () => {
  test('hooks see the text, before and after an instance update', async () => {
    hookToken = undefined
    const { id } = await Hooked.create({ name: unique('hook'), apiToken: 'first' })
    const row = await Hooked.find(id)
    seenByHook.length = 0
    await row.update({ apiToken: 'second' })
    expect(seenByHook).toEqual(['second', 'second'])
    await expectStored(id, 'second')
  })

  test('a value a hook sets is encrypted as well', async () => {
    hookToken = 'from the hook'
    try {
      const { id } = await Hooked.create({ name: unique('hook'), apiToken: 'first' })
      await expectStored(id, 'from the hook')
      hookToken = 'from the update hook'
      const row = await Hooked.find(id)
      await row.update({ visits: 1 })
      await expectStored(id, 'from the update hook')
      expect(row.apiToken).toBe('from the update hook')
    }
    finally { hookToken = undefined }
  })

  test('a setter is given the text on every write', async () => {
    const { id } = await Upper.create({ name: unique('setter'), api_token: 'first' })
    await expectStored(id, 'FIRST')
    await Upper.update(id, { api_token: 'second' })
    await expectStored(id, 'SECOND')
    const row = await Upper.find(id)
    await row.update({ api_token: 'third' })
    await expectStored(id, 'THIRD')
  })
})

test('a write that fails leaves the row readable and still changed', async () => {
  const taken = unique('taken')
  await Probe.create({ name: taken, apiToken: 'other' })
  const { id } = await Probe.create({ name: unique('failing'), apiToken: 'first' })
  const row = await Probe.find(id)
  const attempt = async () => await row.update({ name: taken, apiToken: 'second' })
  await expect(attempt()).rejects.toThrow()
  await expectStored(id, 'first')
  expect(row.apiToken).toBe('second')
  await row.update({ name: unique('retried') })
  await expectStored(id, 'second')
})
