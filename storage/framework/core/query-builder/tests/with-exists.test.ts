import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { attachWithExistsToQueryBuilder, buildExistsSqlExpression, config, createQueryBuilder, defineModel, resetConnection, setConfig } from '../src'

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
      'EXISTS (SELECT 1 FROM `group_user` INNER JOIN `group` ON `group`.`id` = `group_user`.`group_id` WHERE `group_user`.`user_id` = `user`.`id`) AS `group_exists`',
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

test('a dangling pivot does not count as an existing related row', () => {
  using db = new Database(':memory:')
  db.run('CREATE TABLE users (id INTEGER PRIMARY KEY)')
  db.run('CREATE TABLE teams (id INTEGER PRIMARY KEY)')
  db.run('CREATE TABLE team_user (user_id INTEGER, team_id INTEGER)')
  db.run('INSERT INTO users VALUES (1), (2)')
  db.run('INSERT INTO teams VALUES (3)')
  db.run('INSERT INTO team_user VALUES (1, 3), (2, 4)')
  const expr = buildExistsSqlExpression('users', {
    type: 'belongsToMany',
    relatedTable: 'teams',
    foreignKey: 'user_id',
    localKey: 'id',
    pivotTable: 'team_user',
    pivotFkParent: 'user_id',
    pivotFkRelated: 'team_id',
  }, 'teams_exist', 'sqlite')
  expect(db.query(`SELECT ${expr} FROM users ORDER BY id`).values()).toEqual([[1], [0]])
})

test('constrained existence checks skip soft-deleted children', async () => {
  const previous = { dialect: config.dialect, database: { ...config.database } }
  setConfig({ dialect: 'sqlite', database: { database: ':memory:' } })
  try {
    defineModel({ name: 'FlagPost', table: 'flag_posts', traits: { useSoftDeletes: true } } as any)
    defineModel({ name: 'FlagUser', table: 'flag_users', hasMany: ['FlagPost'] } as any)
    const qb = createQueryBuilder()
    await qb.unsafe('CREATE TABLE flag_users (id INTEGER PRIMARY KEY)').execute()
    await qb.unsafe('CREATE TABLE flag_posts (flag_user_id INTEGER, deleted_at TEXT, published INTEGER)').execute()
    await qb.unsafe('INSERT INTO flag_users VALUES (1), (2)').execute()
    await qb.unsafe("INSERT INTO flag_posts VALUES (1, NULL, 1), (2, '2026-12-01', 1)").execute()
    const rows = await (qb.selectFrom('flag_users') as any)
      .withExists({ flag_posts: (q: any) => q.where('published', '=', 1) })
      .orderBy('id', 'asc').execute()
    expect(rows.map((row: any) => row.flag_posts_exists)).toEqual([true, false])
  }
  finally {
    resetConnection()
    setConfig(previous)
  }
})
