import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { configureOrm, getDatabase, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock, registerBeforeQueryHook } from '@stacksjs/database'
import { defineModel } from '../src/define-model'
import {
  buildRelationExistsClause,
  getDeclaredRelationNames,
  qualifySqlWhereColumns,
  quoteSqlIdent,
} from '../src/relations-runtime'

describe('ORM Proxy hot path, caching & SQL identifier quoting', () => {
  describe('quoteSqlIdent & qualifySqlWhereColumns', () => {
    it('quotes SQL identifiers per dialect', () => {
      expect(quoteSqlIdent('order', 'sqlite')).toBe('"order"')
      expect(quoteSqlIdent('group', 'postgres')).toBe('"group"')
      expect(quoteSqlIdent('order', 'mysql')).toBe('`order`')
      expect(quoteSqlIdent('key', 'singlestore')).toBe('`key`')
      expect(quoteSqlIdent('user', 'vitess')).toBe('`user`')
    })

    it('qualifies bare & quoted WHERE columns without corrupting string literals or qualified refs', () => {
      expect(qualifySqlWhereColumns(`status = 'active' AND deleted_at IS NULL`, 'r', 'sqlite'))
        .toBe(`"r"."status" = 'active' AND "r"."deleted_at" IS NULL`)

      // String literal containing operators must stay verbatim
      expect(qualifySqlWhereColumns(`status = 'a = 1' AND note = 'b IS NULL'`, 'r', 'sqlite'))
        .toBe(`"r"."status" = 'a = 1' AND "r"."note" = 'b IS NULL'`)

      // Already-qualified identifiers must not get double-qualified
      expect(qualifySqlWhereColumns(`t.col = ? AND "orders"."status" = 'paid'`, 'r', 'sqlite'))
        .toBe(`t.col = ? AND "orders"."status" = 'paid'`)

      // Quoted unqualified identifiers get qualified cleanly
      expect(qualifySqlWhereColumns(`"status" = ? AND "amount" >= ?`, 'r', 'sqlite'))
        .toBe(`"r"."status" = ? AND "r"."amount" >= ?`)

      // Function calls are left intact
      expect(qualifySqlWhereColumns(`LOWER(status) = 'active'`, 'r', 'sqlite'))
        .toBe(`LOWER(status) = 'active'`)

      // MySQL dialect uses backticks
      expect(qualifySqlWhereColumns(`order = ? AND status IN (?, ?)`, 'r', 'mysql'))
        .toBe('`r`.`order` = ? AND `r`.`status` IN (?, ?)')
    })

    it('caches getDeclaredRelationNames per model definition in a WeakMap', () => {
      const def = {
        name: 'Author',
        hasMany: ['Post', { model: 'Book', relationName: 'publishedBooks' }],
        belongsTo: ['Organization'],
      }
      const first = getDeclaredRelationNames(def)
      const second = getDeclaredRelationNames(def)
      expect(first).toBe(second)
      expect(first.has('posts')).toBe(true)
      expect(first.has('publishedBooks')).toBe(true)
      expect(first.has('organization')).toBe(true)
    })
  })

  describe('live SQLite Proxy hot path, relation caching, reserved-word SQL & pre-query hooks', () => {
    let releaseLock: () => void

    const Order = defineModel({
      name: 'HotPathOrder',
      table: 'order',
      primaryKey: 'id',
      attributes: {
        user_id: { validation: { rule: {} as any } },
        status: { validation: { rule: {} as any } },
        total: { validation: { rule: {} as any } },
      },
      belongsTo: [{ model: 'HotPathCustomer', foreignKey: 'user_id', relationName: 'customer' }],
    } as any)

    const Customer = defineModel({
      name: 'HotPathCustomer',
      table: 'hotpath_customers',
      primaryKey: 'id',
      attributes: {
        name: { validation: { rule: {} as any } },
        tier: { validation: { rule: {} as any } },
      },
      get: {
        displayName: (m: any) => `${String(m.name).toUpperCase()} (${m.tier})`,
      },
      hasMany: [{ model: 'HotPathOrder', foreignKey: 'user_id', relationName: 'orders' }],
      hasOneOfMany: {
        latestPaidOrder: {
          model: 'HotPathOrder',
          foreignKey: 'user_id',
          column: 'total',
          aggregate: 'max',
          where: (q: any) => q.where('status', '=', 'paid'),
        },
      },
    } as any)

    beforeAll(async () => {
      releaseLock = await acquireDbConfigLock()
      configureOrm({ database: ':memory:' })
      const sqlite = getDatabase()
      sqlite.run(`CREATE TABLE "hotpath_customers" (
        "id" INTEGER PRIMARY KEY AUTOINCREMENT,
        "name" TEXT NOT NULL,
        "tier" TEXT NOT NULL
      )`)
      sqlite.run(`CREATE TABLE "order" (
        "id" INTEGER PRIMARY KEY AUTOINCREMENT,
        "user_id" INTEGER NOT NULL,
        "status" TEXT NOT NULL,
        "total" INTEGER NOT NULL
      )`)
      sqlite.run(`INSERT INTO "hotpath_customers" ("name", "tier") VALUES ('Alice', 'pro'), ('Bob', 'free')`)
      sqlite.run(`INSERT INTO "order" ("user_id", "status", "total") VALUES
        (1, 'paid', 100),
        (1, 'paid', 250),
        (1, 'draft', 999),
        (2, 'draft', 50)
      `)
    })

    afterAll(() => {
      releaseOrm()
      releaseLock()
    })

    it('caches bound proxy methods and wrapped hasMany relation arrays across accesses', async () => {
      const customers = await (Customer as any).with('orders').where('id', '=', 1).get()
      expect(customers).toHaveLength(1)
      const alice = customers[0]

      // Fast path plain attributes + getter accessor
      expect(alice.name).toBe('Alice')
      expect(alice.tier).toBe('pro')
      expect(alice.displayName).toBe('ALICE (pro)')

      // Cached bound methods return identical function references per instance
      expect(alice.toJSON).toBe(alice.toJSON)
      expect(alice.save).toBe(alice.save)
      expect(alice.getDirty).toBe(alice.getDirty)
      expect(alice.isDirty).toBe(alice.isDirty)

      // Cached wrapped hasMany relation array returns identical array reference until replaced
      const orders1 = alice.orders
      const orders2 = alice.orders
      expect(Array.isArray(orders1)).toBe(true)
      expect(orders1).toHaveLength(3)
      expect(orders1).toBe(orders2)

      // Reloading relations replaces the underlying array and refreshes the cache
      await alice.load('orders')
      const orders3 = alice.orders
      expect(orders3).toHaveLength(3)
      expect(orders3).not.toBe(orders1)
      expect(alice.orders).toBe(orders3)
    })

    it('quotes reserved table names in hasOneOfMany, withCount, and buildRelationExistsClause', async () => {
      const customers = await (Customer as any)
        .with('latestPaidOrder')
        .withCount('orders')
        .where('id', '=', 1)
        .get()

      expect(customers).toHaveLength(1)
      expect(customers[0].orders_count).toBe(3)
      expect(customers[0].latestPaidOrder).toBeDefined()
      expect(customers[0].latestPaidOrder.total).toBe(250)
      expect(customers[0].latestPaidOrder.status).toBe('paid')

      const existsClause = buildRelationExistsClause(Customer.getDefinition(), 'orders')
      expect(existsClause.sql).toContain('"order"')
      expect(existsClause.sql).toContain('"hotpath_customers"')
      // Touching Order model reference keeps it used cleanly
      expect(Order.getDefinition().table).toBe('order')
    })

    it('invokes database pre-query hooks before direct ORM Model queries', async () => {
      let fired = 0
      const unsub = registerBeforeQueryHook(async () => {
        fired++
      })
      try {
        const rows = await (Customer as any).where('tier', '=', 'pro').get()
        expect(rows).toHaveLength(1)
        expect(fired).toBeGreaterThanOrEqual(1)
      }
      finally {
        unsub()
      }
    })
  })
})
