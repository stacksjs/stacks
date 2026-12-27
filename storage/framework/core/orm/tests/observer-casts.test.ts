import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { configureOrm, getDatabase } from 'bun-query-builder'
import { acquireDbConfigLock } from '@stacksjs/database'
import { clearObservers, defineModel, observe } from '../src'

/**
 * A row holds its cast attributes as a read gives them. Saving one has to store
 * the column's form, whoever looks at the row on the way, and leave the row
 * readable again.
 */
const CASTS = {
  meta: 'json',
  flag: 'boolean',
  at: 'datetime',
  // Reading twice is not the same as reading once.
  code: { get: (v: any) => v == null ? v : `<${v}>`, set: (v: any) => v == null ? v : String(v).replace(/^<|>$/g, '') },
  // One value's stored form is another's read form: 100 is read as 1.
  price: { get: (v: any) => v == null ? v : v / 100, set: (v: any) => v == null ? v : Math.round(v * 100) },
}
const COLUMNS = ['label', ...Object.keys(CASTS)]

function model(name: string, extra: Record<string, unknown> = {}): any {
  return defineModel({
    name,
    table: name.toLowerCase(),
    primaryKey: 'id',
    autoIncrement: true,
    attributes: Object.fromEntries(COLUMNS.map(column => [column, { type: 'string', fillable: true }])),
    casts: CASTS,
    ...extra,
  } as any)
}

const hooked: unknown[] = []
const MODELS = {
  'a plain model': model('CastPlain'),
  'a model with hooks': model('CastHooked', { hooks: { beforeUpdate: (row: any) => { hooked.push(row._attributes.meta) } } }),
  'a versioned model': model('CastVersioned', { traits: { optimisticLocking: true } }),
}

describe('casts and class observers on instance writes', () => {
  let sqlite: Database
  let release: () => void

  beforeAll(async () => {
    release = await acquireDbConfigLock()
    configureOrm({ database: ':memory:' } as any)
    sqlite = getDatabase() as unknown as Database
    for (const Model of Object.values(MODELS))
      sqlite.run(`CREATE TABLE ${Model.getDefinition().table} (id INTEGER PRIMARY KEY, label TEXT, meta TEXT, flag INTEGER, at TEXT, code TEXT, price INTEGER, version INTEGER DEFAULT 1)`)
  })
  afterAll(() => release())
  beforeEach(() => clearObservers())
  afterEach(() => clearObservers())

  for (const [kind, Model] of Object.entries(MODELS)) {
    const stored = (id: number): any => {
      const { id: _id, version: _version, ...columns } = sqlite.query(`SELECT * FROM ${Model.getDefinition().table} WHERE id = ?`).get(id) as any
      return columns
    }
    const read = (row: any): any => ({ label: row.label, meta: row.meta, flag: row.flag, at: row.at, code: row.code, price: row.price })
    const START = { label: 'a', meta: { w: 1 }, flag: true, at: new Date('2026-01-02T03:04:05Z'), code: 'x', price: 1 }
    const START_READ = { ...START, code: '<x>' }
    const START_STORED = { label: 'a', meta: '{"w":1}', flag: 1, at: '2026-01-02T03:04:05.000', code: 'x', price: 100 }
    const fresh = (): any => Model.find(Model.create({ ...START }).id)

    for (const watched of [false, true]) {
      describe(`${kind}, ${watched ? 'observed' : 'not observed'}`, () => {
        const seen: Array<[string, any]> = []
        beforeEach(() => {
          seen.length = 0
          if (watched)
            observe(Model, Object.fromEntries(['updating', 'updated', 'created', 'deleting', 'deleted'].map(event => [event, (row: any) => { seen.push([event, read(row)]) }])) as any)
        })
        const saw = (...expected: Array<[string, any]>): void => expect(seen.filter(([event]) => event !== 'created')).toEqual(watched ? expected : [])

        it('casts a created row once', async () => {
          const row = Model.create({ ...START })
          expect(stored(row.id)).toEqual(START_STORED)
          expect(row.code).toBe('<x>')
          expect(seen).toEqual(watched ? [['created', START_READ]] : [])
        })

        it('stores one JSON attribute and leaves the others alone', async () => {
          const row = fresh()
          await row.update({ meta: { w: 2 } })
          expect(stored(row.id)).toEqual({ ...START_STORED, meta: '{"w":2}' })
          expect(read(row)).toEqual({ ...START_READ, meta: { w: 2 } })
          saw(['updating', { ...START_READ, meta: { w: 2 } }], ['updated', { ...START_READ, meta: { w: 2 } }])
          expect(row.isDirty()).toBe(false)
        })

        const change = { meta: [1, { b: 2 }], flag: false, at: new Date('2026-05-05T05:05:05Z'), code: 'y', price: 2.5 }
        const changedRead = { ...START_READ, ...change, code: '<y>' }
        const changedStored = { label: 'a', meta: '[1,{"b":2}]', flag: 0, at: '2026-05-05T05:05:05.000', code: 'y', price: 250 }
        for (const [how, write] of [
          ['update()', (row: any) => row.update({ ...change })],
          ['fill() and save()', (row: any) => { row.fill({ ...change }); return row.save() }],
          ['assignment and save()', (row: any) => { Object.assign(row, change, { code: '<y>' }); return row.save() }],
        ] as Array<[string, (row: any) => unknown]>) {
          it(`stores every cast through ${how}, twice in a row`, async () => {
            const row = fresh()
            await write(row)
            expect(stored(row.id)).toEqual(changedStored)
            expect(read(row)).toEqual(changedRead)
            await write(row)
            expect(stored(row.id)).toEqual(changedStored)
            expect(read(row)).toEqual(changedRead)
            expect(seen.filter(([event]) => event !== 'created').every(([, values]) => Bun.deepEquals(values, changedRead))).toBe(true)
          })
        }

        it('stores a value whose stored form is what the old one reads as', async () => {
          for (const write of [(row: any) => row.update({ price: 0.01 }), (row: any) => { row.price = 0.01; return row.save() }]) {
            const row = fresh()
            await write(row)
            expect(stored(row.id).price).toBe(1)
            expect(row.price).toBe(0.01)
          }
        })

        it('stores an object that was changed in place and handed back', async () => {
          const row = fresh()
          row.meta.more = true
          await row.update({ meta: row.meta })
          expect(stored(row.id).meta).toBe('{"w":1,"more":true}')
        })

        it('deletes a row its observers read once cast', async () => {
          const row = fresh()
          await row.delete()
          saw(['deleting', START_READ], ['deleted', START_READ])
        })
      })
    }

    it(`stores what an observer changes on ${kind}`, async () => {
      const row = fresh()
      const stop = observe(Model, {
        updating: (seen: any) => {
          seen.meta.by = 'observer'
          seen.flag = false
          seen.at = new Date('2026-06-06T06:06:06Z')
        },
      } as any)
      await row.update({ meta: { w: 2 } })
      stop()
      expect(stored(row.id)).toEqual({ ...START_STORED, meta: '{"w":2,"by":"observer"}', flag: 0, at: '2026-06-06T06:06:06.000' })
      expect(read(row)).toEqual({ ...START_READ, meta: { w: 2, by: 'observer' }, flag: false, at: new Date('2026-06-06T06:06:06Z') })
    })

    it(`keeps the change readable and unsaved when an observer refuses it on ${kind}`, async () => {
      const row = fresh()
      const stop = observe(Model, { updating: () => false } as any)
      expect(await row.update({ meta: { w: 2 }, price: 0.01 })).toBe(false)
      stop()
      expect(stored(row.id)).toEqual(START_STORED)
      expect(read(row)).toEqual({ ...START_READ, meta: { w: 2 }, price: 0.01 })
      await row.save()
      expect(stored(row.id)).toEqual({ ...START_STORED, meta: '{"w":2}', price: 1 })
    })
  }

  it('casts the row updateOrCreate() updates', async () => {
    const Model = MODELS['a plain model']
    const { id } = Model.create({ label: 'only', meta: { w: 1 }, code: 'x', price: 1 })
    observe(Model, { updating() {} } as any)
    const row = Model.updateOrCreate({ label: 'only' }, { meta: { w: 2 } })
    const { meta, code, price } = sqlite.query('SELECT * FROM castplain WHERE id = ?').get(id) as any
    expect({ meta, code, price }).toEqual({ meta: '{"w":2}', code: 'x', price: 100 })
    expect({ meta: row.meta, code: row.code, price: row.price }).toEqual({ meta: { w: 2 }, code: '<x>', price: 1 })
  })

  it('inserts a made row in its stored form', async () => {
    const Model = MODELS['a plain model']
    for (const watched of [false, true]) {
      if (watched) observe(Model, { created() {} } as any)
      const row = Model.make({ label: 'made', meta: { w: 1 }, flag: true, code: 'x' })
      await row.save()
      const { meta, flag, code } = sqlite.query('SELECT * FROM castplain WHERE id = ?').get(row.id) as any
      expect({ meta, flag, code }).toEqual({ meta: '{"w":1}', flag: 1, code: 'x' })
      expect({ meta: row.meta, flag: row.flag, code: row.code }).toEqual({ meta: { w: 1 }, flag: true, code: '<x>' })
    }
  })

  it('copies a row without casting it again', async () => {
    const Model = MODELS['a plain model']
    const copy = Model.create({ label: 'source', meta: { w: 1 }, code: 'x', price: 1 }).replicate()
    expect({ meta: copy.meta, code: copy.code, price: copy.price }).toEqual({ meta: { w: 1 }, code: '<x>', price: 1 })
    await copy.save()
    const { meta, code, price } = sqlite.query('SELECT * FROM castplain WHERE id = ?').get(copy.id) as any
    expect({ meta, code, price }).toEqual({ meta: '{"w":1}', code: 'x', price: 100 })
  })

  it('hands beforeUpdate hooks what they were given before', async () => {
    const Model = MODELS['a model with hooks']
    hooked.length = 0
    await Model.create({ label: 'h', meta: { w: 1 } }).update({ meta: { w: 2 } })
    expect(hooked).toEqual(['{"w":2}'])
  })
})
