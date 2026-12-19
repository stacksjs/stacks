import { Database as BunSqlite } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import {
  assertSafeIdentifier,
  assertSafeOperator,
  attachWithExistsToQueryBuilder,
  InvalidCursorError,
  isSafeOperator,
  keysetPage,
  observeModelQueries,
  raw,
  validateIdentifier,
} from '../src'
import { instrumentSqliteDatabase } from '../src/model-queries'

interface MockKeysetCapture {
  whereFragments: Array<{ sql: string, parameters: unknown[] }>
  orderBys: Array<[string, 'asc' | 'desc']>
  orderByRaws: string[]
  limit?: number
}

function makeMockKeysetQuery<Row extends Record<string, unknown>>(rows: Row[]) {
  const captured: MockKeysetCapture = {
    whereFragments: [],
    orderBys: [],
    orderByRaws: [],
  }
  const q = {
    where(fragment: { sql: string, parameters: unknown[] }) {
      captured.whereFragments.push(fragment)
      return q
    },
    orderBy(column: string, direction: 'asc' | 'desc') {
      captured.orderBys.push([column, direction])
      return q
    },
    orderByRaw(fragment: ReturnType<typeof raw>) {
      captured.orderByRaws.push(String((fragment as unknown as { raw?: string, sql?: string }).raw ?? (fragment as unknown as { sql?: string }).sql ?? fragment))
      return q
    },
    limit(count: number) {
      captured.limit = count
      return q
    },
    execute: async () => rows,
  }
  return { q, captured }
}

describe('@stacksjs/query-builder deep edge cases', () => {
  describe('validateIdentifier & assertSafeOperator boundaries', () => {
    test('enforces exact 64-char limit, underscore starts, unicode/control rejection, and empty allowlist', () => {
      const len64 = 'a'.repeat(64)
      const len65 = 'a'.repeat(65)
      expect(validateIdentifier(len64)).toEqual({ valid: true })
      expect(validateIdentifier(len65)).toEqual({ valid: false, reason: 'too-long' })
      expect(validateIdentifier('_')).toEqual({ valid: true })
      expect(validateIdentifier('_col_123')).toEqual({ valid: true })
      expect(validateIdentifier('A0_z9')).toEqual({ valid: true })

      for (const bad of ['col\0name', 'col\nname', 'col\tname', 'col name', 'café', '日本語', '🚀', 'col-name', 'table.col']) {
        expect(validateIdentifier(bad)).toEqual({ valid: false, reason: 'invalid-shape' })
      }

      for (const empty of ['', null, undefined, 0, false, {}, []]) {
        expect(validateIdentifier(empty)).toEqual({ valid: false, reason: 'empty' })
      }

      // Empty allowlist rejects even valid identifiers
      expect(validateIdentifier('id', { allowlist: [] })).toEqual({ valid: false, reason: 'not-in-allowlist' })
      expect(() => assertSafeIdentifier('id', { allowlist: [], context: 'ORDER BY' })).toThrow(/in ORDER BY - not-in-allowlist/)
    })

    test('accepts case-insensitive allowlisted operators and rejects padded/commented/injected ones', () => {
      for (const op of ['=', '!=', '<>', '<', '<=', '>', '>=', 'LIKE', 'Not Like', 'ILIKE', 'NOT ILIKE', 'IN', 'NOT IN', 'IS', 'IS NOT', 'BETWEEN', 'NOT BETWEEN']) {
        expect(isSafeOperator(op)).toBe(true)
        expect(() => assertSafeOperator(op)).not.toThrow()
      }

      for (const bad of [' =', '= ', '/**/', '=/**/', 'is  not', 'not\tlike', 'or', 'and', 'union', 'like;', undefined, null, 42]) {
        expect(isSafeOperator(bad)).toBe(false)
        expect(() => assertSafeOperator(bad, 'filter')).toThrow(/in filter/)
      }
    })
  })

  describe('keysetPage boundary math, SQL generation & adversarial cursors', () => {
    test('enforces perPage [1..500], order length [1..8], non-empty scope, and column/direction validation', async () => {
      const { q } = makeMockKeysetQuery([])

      for (const badPerPage of [0, -1, 1.5, 501, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        await expect(keysetPage(q, { order: [{ column: 'id' }], perPage: badPerPage, scope: 's' })).rejects.toThrow(RangeError)
      }

      // Exact min (1) and max (500) perPage succeed
      const minPage = await keysetPage(makeMockKeysetQuery([{ id: 1 }]).q, { order: [{ column: 'id' }], perPage: 1, scope: 's' })
      expect(minPage).toEqual({ data: [{ id: 1 }], has_more: false, next_cursor: null })

      const maxCapture = makeMockKeysetQuery([])
      await keysetPage(maxCapture.q, { order: [{ column: 'id' }], perPage: 500, scope: 's' })
      expect(maxCapture.captured.limit).toBe(501)

      // Order length boundaries: 0 and 9 throw TypeError, 8 succeeds
      await expect(keysetPage(q, { order: [], perPage: 10, scope: 's' })).rejects.toThrow(TypeError)
      const nineCols = Array.from({ length: 9 }, (_, i) => ({ column: `c${i}` }))
      await expect(keysetPage(q, { order: nineCols, perPage: 10, scope: 's' })).rejects.toThrow(TypeError)
      const eightCols = Array.from({ length: 8 }, (_, i) => ({ column: `c${i}` }))
      await expect(keysetPage(makeMockKeysetQuery([]).q, { order: eightCols, perPage: 10, scope: 's' })).resolves.toEqual({
        data: [],
        has_more: false,
        next_cursor: null,
      })

      // Empty scope rejected
      await expect(keysetPage(q, { order: [{ column: 'id' }], perPage: 10, scope: '' })).rejects.toThrow(TypeError)

      // Invalid qualified columns and directions rejected
      for (const badCol of ['', '1col', 'a.b.c', 'users.', '.id', 'users.1id', 'id; DROP', 'id--']) {
        await expect(keysetPage(q, { order: [{ column: badCol }], perPage: 10, scope: 's' })).rejects.toThrow(TypeError)
      }
      await expect(keysetPage(q, { order: [{ column: 'id', direction: 'sideways' as 'asc' }], perPage: 10, scope: 's' })).rejects.toThrow(TypeError)
    })

    test('treats undefined, null, and empty-string cursors as first page, and rejects non-string/tampered cursors with 422 InvalidCursorError', async () => {
      for (const emptyCursor of [undefined, null, '']) {
        const { q, captured } = makeMockKeysetQuery([{ id: 10 }])
        const page = await keysetPage(q, { order: [{ column: 'id' }], perPage: 5, scope: 'items', cursor: emptyCursor })
        expect(captured.whereFragments).toHaveLength(0)
        expect(page.data).toEqual([{ id: 10 }])
      }

      // Non-string cursors rejected
      for (const nonString of [0, 123, false, true, {}, []]) {
        const { q } = makeMockKeysetQuery([])
        try {
          await keysetPage(q, { order: [{ column: 'id' }], perPage: 5, scope: 'items', cursor: nonString })
          throw new Error('Expected InvalidCursorError')
        }
        catch (err) {
          expect(err).toBeInstanceOf(InvalidCursorError)
          expect((err as InvalidCursorError).status).toBe(422)
          expect((err as InvalidCursorError).name).toBe('InvalidCursorError')
        }
      }

      // Generate a valid cursor, then tamper contract dimensions: direction, column, alias key, tuple length, value types
      const page1 = await keysetPage(
        makeMockKeysetQuery([{ item_id: 2, score: 50 }, { item_id: 1, score: 40 }]).q,
        {
          order: [{ column: 'items.score', direction: 'desc' }, { column: 'items.id', key: 'item_id', direction: 'asc' }],
          perPage: 1,
          scope: 'board:1',
        },
      )
      expect(page1.next_cursor).toBeString()

      // Direction mismatch
      await expect(keysetPage(makeMockKeysetQuery([]).q, {
        order: [{ column: 'items.score', direction: 'asc' }, { column: 'items.id', key: 'item_id', direction: 'asc' }],
        perPage: 1,
        scope: 'board:1',
        cursor: page1.next_cursor,
      })).rejects.toThrow(InvalidCursorError)

      // Alias key mismatch
      await expect(keysetPage(makeMockKeysetQuery([]).q, {
        order: [{ column: 'items.score', direction: 'desc' }, { column: 'items.id', key: 'other_id', direction: 'asc' }],
        perPage: 1,
        scope: 'board:1',
        cursor: page1.next_cursor,
      })).rejects.toThrow(InvalidCursorError)

      // Exact 8192 limit vs 8193 rejection
      const oversized = 'a'.repeat(8193)
      await expect(keysetPage(makeMockKeysetQuery([]).q, {
        order: [{ column: 'id' }],
        perPage: 10,
        scope: 's',
        cursor: oversized,
      })).rejects.toThrow(InvalidCursorError)

      // Valid contract but invalid value types inside tuple (nested object, array)
      const contract = JSON.stringify(['s', [['id', 'id', 'desc']]])
      const badTupleObject = Buffer.from(JSON.stringify([1, contract, [{ evil: true }]])).toString('base64url')
      const badTupleLen = Buffer.from(JSON.stringify([1, contract, [1, 2]])).toString('base64url')
      const badExtraElem = Buffer.from(JSON.stringify([1, contract, [1], 'extra'])).toString('base64url')
      for (const bad of [badTupleObject, badTupleLen, badExtraElem]) {
        await expect(keysetPage(makeMockKeysetQuery([]).q, {
          order: [{ column: 'id' }],
          perPage: 10,
          scope: 's',
          cursor: bad,
        })).rejects.toThrow(InvalidCursorError)
      }
    })

    test('serializes Date, boolean, null, unicode strings in cursors and rejects Invalid Date or non-finite row values', async () => {
      const dt = new Date('2026-05-01T10:20:30.456Z')
      const page = await keysetPage(
        makeMockKeysetQuery([
          { created_at: dt, active: true, note: 'héllo 🚀', id: 2 },
          { created_at: dt, active: false, note: null, id: 1 },
        ]).q,
        {
          order: [
            { column: 'created_at', direction: 'desc' },
            { column: 'active', direction: 'asc' },
            { column: 'note', direction: 'asc' },
            { column: 'id', direction: 'desc' },
          ],
          perPage: 1,
          scope: 'mixed',
        },
      )
      expect(page.has_more).toBe(true)
      const decoded = JSON.parse(Buffer.from(page.next_cursor!, 'base64url').toString())
      expect(decoded[2]).toEqual(['2026-05-01T10:20:30.456Z', true, 'héllo 🚀', 2])

      // Invalid Date in row throws InvalidCursorError (not uncaught RangeError)
      await expect(keysetPage(
        makeMockKeysetQuery([{ created_at: new Date('invalid'), id: 2 }, { created_at: dt, id: 1 }]).q,
        { order: [{ column: 'created_at' }, { column: 'id' }], perPage: 1, scope: 'invalid-date' },
      )).rejects.toThrow(InvalidCursorError)

      // NaN / undefined in row keyset column throws InvalidCursorError
      await expect(keysetPage(
        makeMockKeysetQuery([{ score: Number.NaN, id: 2 }, { score: 1, id: 1 }]).q,
        { order: [{ column: 'score' }, { column: 'id' }], perPage: 1, scope: 'nan-row' },
      )).rejects.toThrow(InvalidCursorError)
    })

    test('generates NULLS-LAST composite WHERE clauses correctly and traverses SQLite end-to-end with ties and NULLs', async () => {
      const sqlite = new BunSqlite(':memory:')
      try {
        sqlite.run('CREATE TABLE scores (id INTEGER PRIMARY KEY, score INTEGER, label TEXT)')
        const seedRows = [
          [1, 100, 'a'],
          [2, 100, 'b'],
          [3, 50, null],
          [4, 50, 'z'],
          [5, null, 'c'],
          [6, null, null],
          [7, null, 'a'],
        ] as const
        for (const [id, score, label] of seedRows) {
          sqlite.run('INSERT INTO scores (id, score, label) VALUES (?, ?, ?)', [id, score, label])
        }

        const makeSqliteQuery = () => {
          const wheres: Array<{ sql: string, parameters: unknown[] }> = []
          const orderClauses: string[] = []
          let limitVal = 100
          const q = {
            where(fragment: { sql: string, parameters: unknown[] }) {
              wheres.push(fragment)
              return q
            },
            orderBy(column: string, direction: 'asc' | 'desc') {
              orderClauses.push(`${column} ${direction.toUpperCase()}`)
              return q
            },
            orderByRaw(fragment: ReturnType<typeof raw>) {
              orderClauses.push(String((fragment as unknown as { raw?: string, sql?: string }).raw ?? (fragment as unknown as { sql?: string }).sql ?? fragment))
              return q
            },
            limit(count: number) {
              limitVal = count
              return q
            },
            execute() {
              const whereSql = wheres.length > 0 ? ` WHERE ${wheres.map(w => w.sql).join(' AND ')}` : ''
              const params = wheres.flatMap(w => w.parameters)
              const sql = `SELECT id, score, label FROM scores${whereSql} ORDER BY ${orderClauses.join(', ')} LIMIT ${limitVal}`
              return sqlite.query(sql).all(...(params as any[])) as Array<Record<string, unknown>>
            },
          }
          return q
        }

        const order = [
          { column: 'score', direction: 'desc' as const },
          { column: 'label', direction: 'asc' as const },
          { column: 'id', direction: 'desc' as const },
        ]
        const visitedIds: number[] = []
        let cursor: string | null = null
        let pages = 0

        do {
          const page = await keysetPage(makeSqliteQuery(), {
            order,
            perPage: 2,
            scope: 'scores:all',
            cursor,
          })
          pages++
          for (const row of page.data) visitedIds.push(Number(row.id))
          cursor = page.next_cursor
          expect(page.has_more).toBe(cursor !== null)
        } while (cursor !== null)

        // Expected order:
        // score DESC NULLS LAST, label ASC NULLS LAST, id DESC
        // (100,'a',1), (100,'b',2), (50,'z',4), (50,null,3), (null,'a',7), (null,'c',5), (null,null,6)
        expect(visitedIds).toEqual([1, 2, 4, 3, 7, 5, 6])
        expect(pages).toBe(4)
      }
      finally {
        sqlite.close()
      }
    })
  })

  describe('attachWithExistsToQueryBuilder edge cases', () => {
    function makeMockQb(opts: {
      relTypes?: Record<string, { type: string, target: string }>
      rowsByTable?: Record<string, Record<string, unknown>[]>
    } = {}) {
      const selectRawCalls: string[] = []
      const subqueryTables: string[] = []

      const qb: Record<string, any> = {
        raw: (sql: string) => ({ __raw: sql }),
        getRelationshipType: (table: string, rel: string) => opts.relTypes?.[`${table}.${rel}`]?.type,
        getRelationshipTarget: (table: string, rel: string) => opts.relTypes?.[`${table}.${rel}`]?.target,
        selectFrom(table: string) {
          const rawExprs: string[] = []
          let whereInCol: string | null = null
          let whereInVals: unknown[] = []
          let filterFn: ((row: Record<string, unknown>) => boolean) | null = null

          const sb: Record<string, any> = {
            selectRaw(expr: { __raw: string }) {
              rawExprs.push(expr.__raw)
              selectRawCalls.push(expr.__raw)
              return sb
            },
            select() { return sb },
            innerJoin() { return sb },
            whereIn(col: string, vals: unknown[]) {
              whereInCol = col
              whereInVals = vals
              return sb
            },
            where(col: string, _op: string, val: unknown) {
              filterFn = row => row[col] === val
              return sb
            },
            toSQL() {
              return `SELECT *${rawExprs.length ? `, ${rawExprs.join(', ')}` : ''} FROM ${table}`
            },
            async execute() {
              if (whereInCol !== null) {
                subqueryTables.push(table)
                const colKey = whereInCol.includes('.') ? whereInCol.split('.').pop()! : whereInCol
                let rows = (opts.rowsByTable?.[table] ?? []).map(r => ({ ...r }))
                rows = rows.filter(r => whereInVals.includes(r[colKey]))
                if (filterFn) rows = rows.filter(filterFn)
                return rows
              }
              return (opts.rowsByTable?.[table] ?? []).map(r => ({ ...r }))
            },
            async executeTakeFirst() {
              const rows = await sb.execute()
              return rows[0]
            },
          }
          return sb
        },
      }
      return { qb, selectRawCalls, subqueryTables }
    }

    test('is idempotent and handles non-objects or builders without selectFrom safely', () => {
      expect(attachWithExistsToQueryBuilder(null as any)).toBeNull()
      const plain = { foo: 1 }
      expect(attachWithExistsToQueryBuilder(plain)).toBe(plain)

      const { qb } = makeMockQb()
      const once = attachWithExistsToQueryBuilder(qb)
      const fnAfterOnce = once.selectFrom
      const twice = attachWithExistsToQueryBuilder(once)
      expect(twice).toBe(once)
      expect(twice.selectFrom).toBe(fnAfterOnce)
    })

    test('flushes additional chained withExists calls even after an earlier toSQL() inspection', () => {
      const { qb, selectRawCalls } = makeMockQb()
      attachWithExistsToQueryBuilder(qb)

      const query = qb.selectFrom('users').withExists('posts')
      const sql1 = query.toSQL()
      expect(sql1).toContain('EXISTS (SELECT 1 FROM "posts" WHERE "posts"."user_id" = "users"."id") AS "posts_exists"')

      // Adding another withExists after toSQL() must still flush cleanly
      query.withExists('comments AS has_comments')
      const sql2 = query.toSQL()
      expect(sql2).toContain('AS "posts_exists"')
      expect(sql2).toContain('EXISTS (SELECT 1 FROM "comments" WHERE "comments"."user_id" = "users"."id") AS "has_comments"')
      expect(selectRawCalls).toHaveLength(2)
    })

    test('generates SQL for belongsTo, belongsToMany, and conventional hasMany and rejects SQL injection in table/relation/alias', () => {
      const { qb } = makeMockQb({
        relTypes: {
          'articles.writer': { type: 'belongsTo', target: 'writers' },
          'articles.labels': { type: 'belongsToMany', target: 'labels' },
        },
      })
      attachWithExistsToQueryBuilder(qb)

      const sql = qb.selectFrom('articles').withExists(['writer', 'labels', 'notes as has_notes']).toSQL()
      expect(sql).toContain('EXISTS (SELECT 1 FROM "writers" WHERE "writers"."id" = "articles"."writer_id") AS "writer_exists"')
      expect(sql).toContain('EXISTS (SELECT 1 FROM "article_label" INNER JOIN "labels" ON "labels"."id" = "article_label"."label_id" WHERE "article_label"."article_id" = "articles"."id") AS "labels_exists"')
      expect(sql).toContain('EXISTS (SELECT 1 FROM "notes" WHERE "notes"."article_id" = "articles"."id") AS "has_notes"')

      // Adversarial alias / relation / table names must throw
      expect(() => qb.selectFrom('users').withExists('posts as __proto__')).toThrow()
      expect(() => qb.selectFrom('users').withExists('posts as constructor')).toThrow()
      expect(() => qb.selectFrom('users').withExists('posts as 1invalid')).toThrow()
      expect(() => qb.selectFrom('users').withExists('posts; DROP TABLE users--')).toThrow()
      expect(() => qb.selectFrom('users; DROP TABLE x').withExists('posts')).toThrow()
      expect(() => qb.selectFrom('users').withExists('   ')).toThrow()
    })

    test('constrained withExists short-circuits on empty rows or all-null parent keys, and normalizes boolean flags on executeTakeFirst', async () => {
      const { qb, subqueryTables } = makeMockQb({
        rowsByTable: {
          empty_users: [],
          null_key_users: [{ id: null, name: 'Ghost' }],
          users: [{ id: 1, name: 'Ada', posts_exists: 1 }, { id: 2, name: 'Bob', posts_exists: 0 }],
          posts: [{ id: 10, user_id: 1, published: 1 }, { id: 11, user_id: 2, published: 0 }],
        },
      })
      attachWithExistsToQueryBuilder(qb)

      // Empty parent rows: subquery should NOT run
      const emptyRes = await qb.selectFrom('empty_users').withExists({
        'posts as has_pub': (q: any) => q.where('published', '=', 1),
      }).execute()
      expect(emptyRes).toEqual([])
      expect(subqueryTables).toHaveLength(0)

      // All-null parent keys: sets false without running subquery
      const nullRes = await qb.selectFrom('null_key_users').withExists({
        'posts as has_pub': (q: any) => q.where('published', '=', 1),
      }).execute()
      expect(nullRes).toEqual([{ id: null, name: 'Ghost', has_pub: false }])
      expect(subqueryTables).toHaveLength(0)

      // Combined unconstrained + constrained on single-row executeTakeFirst
      const firstRow = await qb
        .selectFrom('users')
        .withExists('posts')
        .withExists({ 'posts as has_pub': (q: any) => q.where('published', '=', 1) })
        .executeTakeFirst()
      expect(firstRow).toEqual({ id: 1, name: 'Ada', posts_exists: true, has_pub: true })
      expect(subqueryTables).toEqual(['posts'])
    })
  })

  describe('observeModelQueries & instrumentSqliteDatabase isolation', () => {
    test('captures query/run events, computes rowCount, rethrows SQL errors untouched, and isolates throwing observers', () => {
      const sqlite = new BunSqlite(':memory:')
      instrumentSqliteDatabase(sqlite)
      // Idempotent second call must not double-publish
      instrumentSqliteDatabase(sqlite)

      const seen: Array<{ sql: string, params: unknown[], rowCount?: number, error?: unknown }> = []
      const stopGood = observeModelQueries((event) => {
        seen.push({ sql: event.sql, params: event.params, rowCount: event.rowCount, error: event.error })
      })
      const stopThrowing = observeModelQueries(() => {
        throw new Error('observer crash must be swallowed')
      })

      try {
        sqlite.run('CREATE TABLE obs_items (id INTEGER PRIMARY KEY, name TEXT)')
        sqlite.run('INSERT INTO obs_items (name) VALUES (?)', ['alpha'])
        sqlite.run('INSERT INTO obs_items (name) VALUES (?)', 'beta')

        const all = sqlite.query('SELECT * FROM obs_items ORDER BY id ASC').all()
        expect(all).toHaveLength(2)

        const one = sqlite.query('SELECT * FROM obs_items WHERE name = ?').get('alpha')
        expect(one).toEqual({ id: 1, name: 'alpha' })

        const missing = sqlite.query('SELECT * FROM obs_items WHERE name = ?').get('missing')
        expect(missing).toBeNull()

        expect(() => sqlite.run('SELECT * FROM nonexistent_table_xyz')).toThrow()

        // Verify each statement was published exactly once (idempotency + throwing observer isolated)
        expect(seen).toHaveLength(7)
        expect(seen[1]!.params).toEqual(['alpha'])
        expect(seen[1]!.rowCount).toBe(1)
        expect(seen[2]!.params).toEqual(['beta'])
        expect(seen[3]!.rowCount).toBe(2)
        expect(seen[4]!.rowCount).toBe(1)
        expect(seen[5]!.rowCount).toBe(0)
        expect(seen[6]!.error).toBeDefined()

        // Stop observing (and verify double-unsubscribe is idempotent)
        stopGood()
        stopGood()
        stopThrowing()
        const countAfterStop = seen.length
        sqlite.query('SELECT 1').get()
        expect(seen.length).toBe(countAfterStop)
      }
      finally {
        stopGood()
        stopThrowing()
        sqlite.close()
      }
    })
  })
})
