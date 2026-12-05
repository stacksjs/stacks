import { describe, expect, test } from 'bun:test'
import { attachWithExistsToQueryBuilder, buildExistsSqlExpression } from '../src'

describe('@stacksjs/query-builder withExists hardening', () => {
  test('buildExistsSqlExpression quotes reserved-word identifiers per dialect', () => {
    const sqliteExpr = buildExistsSqlExpression(
      'user',
      { type: 'hasMany', relatedTable: 'order', foreignKey: 'user_id', localKey: 'id' },
      'group',
      'sqlite',
    )
    expect(sqliteExpr).toBe(
      'EXISTS (SELECT 1 FROM "order" WHERE "order"."user_id" = "user"."id") AS "group"',
    )

    const pgExpr = buildExistsSqlExpression(
      'order',
      { type: 'belongsTo', relatedTable: 'user', foreignKey: 'user_id', localKey: 'id' },
      'user_exists',
      'postgres',
    )
    expect(pgExpr).toBe(
      'EXISTS (SELECT 1 FROM "user" WHERE "user"."id" = "order"."user_id") AS "user_exists"',
    )

    const mysqlExpr = buildExistsSqlExpression(
      'user',
      {
        type: 'belongsToMany',
        relatedTable: 'group',
        foreignKey: 'user_id',
        localKey: 'id',
        pivotTable: 'group_user',
        pivotFkParent: 'user_id',
        pivotFkRelated: 'group_id',
      },
      'group_exists',
      'mysql',
    )
    expect(mysqlExpr).toBe(
      'EXISTS (SELECT 1 FROM `group_user` WHERE `group_user`.`user_id` = `user`.`id`) AS `group_exists`',
    )
  })

  test('constrained withExists projects only matchCol with distinct() and normalizes number/string/bigint keys', async () => {
    const calls: { selected?: string[], distinctCalled: boolean, whereInArgs?: unknown[] } = {
      distinctCalled: false,
    }

    const makeSub = (rows: Record<string, unknown>[]) => {
      const sub: Record<string, any> = {
        whereIn(col: string, vals: unknown[]) {
          calls.whereInArgs = [col, vals]
          return sub
        },
        select(cols: string[]) {
          calls.selected = cols
          return sub
        },
        distinct() {
          calls.distinctCalled = true
          return sub
        },
        where() {
          return sub
        },
        async execute() {
          return rows
        },
      }
      return sub
    }

    const parentRows = [
      { id: 1, name: 'Numeric parent' },
      { id: '2', name: 'String parent' },
      { id: 3n, name: 'BigInt parent' },
      { id: 4, name: 'No match' },
      { id: null, name: 'Null key' },
    ]

    const fakeQb: Record<string, any> = {
      raw: (s: string) => s,
      selectFrom(table: string) {
        if (table === 'posts') {
          // Child rows have intentionally mismatched JS types (string vs number vs bigint)
          return makeSub([
            { user_id: '1' },
            { user_id: 2n },
            { user_id: '3' },
          ])
        }
        return {
          selectRaw() { return this },
          async execute() { return parentRows.map(r => ({ ...r })) },
        }
      },
    }

    attachWithExistsToQueryBuilder(fakeQb)

    const result = await fakeQb
      .selectFrom('users')
      .withExists({
        posts: (q: any) => q.where('published', '=', true),
      })
      .execute()

    expect(calls.selected).toEqual(['user_id'])
    expect(calls.distinctCalled).toBe(true)
    expect(result.map((r: any) => r.posts_exists)).toEqual([true, true, true, false, false])
  })

  test('unconstrained withExists passes qb dialect to buildExistsSqlExpression', () => {
    const capturedRaw: string[] = []
    const fakeQb: Record<string, any> = {
      dialect: 'mysql',
      raw: (s: string) => { capturedRaw.push(s); return s },
      selectFrom() {
        return {
          selectRaw() { return this },
          toSQL() { return 'SELECT *' },
        }
      },
    }

    attachWithExistsToQueryBuilder(fakeQb)
    fakeQb.selectFrom('order').withExists('group').toSQL()

    expect(capturedRaw).toEqual([
      'EXISTS (SELECT 1 FROM `group` WHERE `group`.`order_id` = `order`.`id`) AS `group_exists`',
    ])
  })
})
