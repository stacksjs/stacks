/**
 * A `set:` hook declared under a camelCase attribute writes that attribute's
 * column.
 *
 * An instance keys its attributes by column (`nick_name`), and the instance
 * writes stored the hook's result under the declared name instead. The UPDATE
 * then named a column that does not exist: `no such column: nickName`.
 *
 * Every assertion reads the raw column, since the instance answers to both
 * spellings and would hide a value stored under the wrong one.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { configureOrm, getDatabase, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock } from '@stacksjs/database'
import { defineModel } from '../src/define-model'

type Attributes = Record<string, unknown>

let releaseDbConfigLock: () => void

beforeAll(async () => {
  // `configureOrm()` repoints a process-wide connection, so hold the lock for
  // as long as this file needs its own (stacksjs/stacks#1862).
  releaseDbConfigLock = await acquireDbConfigLock()
  configureOrm({ database: ':memory:' })
  getDatabase().run(`CREATE TABLE setter_people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nick_name TEXT,
    home_town TEXT,
    status TEXT,
    version INTEGER NOT NULL DEFAULT 1
  )`)
})

afterAll(() => {
  releaseOrm()
  releaseDbConfigLock()
})

for (const optimisticLocking of [false, true]) {
  describe(`camelCase set: hooks ${optimisticLocking ? 'with' : 'without'} optimisticLocking`, () => {
    const suffix = optimisticLocking ? 'Locked' : 'Plain'
    const base = {
      table: 'setter_people',
      primaryKey: 'id',
      autoIncrement: true,
      traits: { optimisticLocking },
      attributes: {
        nickName: { type: 'string', fillable: true },
        homeTown: { type: 'string', fillable: true },
        status: { type: 'string', fillable: true },
      },
    }

    let runs = 0
    const Person = defineModel({
      ...base,
      name: `Setter${suffix}Person`,
      set: {
        nickName: (attrs: Attributes) => {
          runs++
          return `<${String(attrs.nickName)}>`
        },
      },
    } as any) as any

    const AsyncPerson = defineModel({
      ...base,
      name: `Setter${suffix}AsyncPerson`,
      set: {
        nickName: async (attrs: Attributes) => {
          await Promise.resolve()
          return `<${String(attrs.nickName)}>`
        },
      },
    } as any) as any

    const ColumnPerson = defineModel({
      ...base,
      name: `Setter${suffix}ColumnPerson`,
      set: { nickName: (attrs: Attributes) => `<${String(attrs.nick_name)}>` },
    } as any) as any

    const SiblingPerson = defineModel({
      ...base,
      name: `Setter${suffix}SiblingPerson`,
      set: {
        nickName: (attrs: Attributes) => {
          attrs.homeTown = `home of ${String(attrs.nickName)}`
          return attrs.nickName
        },
      },
    } as any) as any

    const stored = (id: unknown): Attributes =>
      getDatabase().query('SELECT nick_name, home_town, status, version FROM setter_people WHERE id = ?').get(id as number) as Attributes

    async function seeded(model: any): Promise<any> {
      getDatabase().run(`INSERT INTO setter_people (nick_name, home_town, status) VALUES ('x', 'Rome', 'active')`)
      const { id } = getDatabase().query('SELECT max(id) AS id FROM setter_people').get() as { id: number }
      return await model.find(id)
    }

    it('row.update() stores the result in the column', async () => {
      const row = await seeded(Person)
      await row.update({ nickName: 'y' })

      expect(stored(row.id)).toMatchObject({ nick_name: '<y>', home_town: 'Rome', status: 'active' })
      expect(row.nickName).toBe('<y>')
    })

    it('row.save() stores the result in the column', async () => {
      const row = await seeded(Person)
      row.nickName = 'y'
      await row.save()

      expect(stored(row.id)).toMatchObject({ nick_name: '<y>', home_town: 'Rome', status: 'active' })
      expect(row.nickName).toBe('<y>')
    })

    it('stores it when the caller writes the column name', async () => {
      const row = await seeded(Person)
      row.nick_name = 'y'
      await row.save()

      expect(stored(row.id).nick_name).toBe('<y>')
    })

    it('waits for an async hook', async () => {
      const row = await seeded(AsyncPerson)
      await row.update({ nickName: 'y' })
      expect(stored(row.id).nick_name).toBe('<y>')

      await row.updateAsync({ nickName: 'z' })
      expect(stored(row.id).nick_name).toBe('<z>')
    })

    it('gives the hook the attribute under its column name too', async () => {
      const row = await seeded(ColumnPerson)
      await row.update({ nickName: 'y' })

      expect(stored(row.id).nick_name).toBe('<y>')
    })

    it('stores a sibling the hook assigns under its declared name', async () => {
      const row = await seeded(SiblingPerson)
      await row.update({ nickName: 'y' })

      expect(stored(row.id)).toMatchObject({ nick_name: 'y', home_town: 'home of y' })
    })

    it('runs the hook once per change, and not for another attribute', async () => {
      const row = await seeded(Person)
      runs = 0
      await row.update({ nickName: 'y' })
      expect(runs).toBe(1)

      await row.update({ status: 'away' })
      expect(runs).toBe(1)
      expect(stored(row.id)).toMatchObject({ nick_name: '<y>', status: 'away' })
    })

    it('leaves no attribute behind under the declared name', async () => {
      const row = await seeded(Person)
      await row.update({ nickName: 'y' })

      expect(Object.keys(row._attributes)).not.toContain('nickName')
      expect(row.isDirty()).toBe(false)
      if (optimisticLocking)
        expect(stored(row.id).version).toBe(2)
    })
  })
}
