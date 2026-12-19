import { Database as BunSqlite } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import {
  applySqlitePragmas,
  assertSafeIdentifier,
  assertSafeOperator,
  attachWithExistsToQueryBuilder,
  defineModel,
  InvalidCursorError,
  keysetPage,
  raw,
  registerModel,
  registerPersistentQueryHooks,
  validateIdentifier,
} from '../src'

function makeMockKeysetQuery<Row extends Record<string, unknown>>(rows: Row[]) {
  const wheres: Array<{ sql: string, parameters: unknown[] }> = []
  const orderBys: Array<[string, 'asc' | 'desc']> = []
  const q = {
    where(fragment: { sql: string, parameters: unknown[] }) {
      wheres.push(fragment)
      return q
    },
    orderBy(column: string, direction: 'asc' | 'desc') {
      orderBys.push([column, direction])
      return q
    },
    orderByRaw(_fragment: ReturnType<typeof raw>) {
      return q
    },
    limit(_count: number) {
      return q
    },
    execute: async () => rows,
  }
  return { q, wheres, orderBys }
}

describe('@stacksjs/query-builder round-2 hardening edge cases', () => {
  describe('keysetPage hardening: empty direction, prototype keys, ties & direction flipping', () => {
    test('rejects empty-string direction, non-string scope, and prototype-poisoning column/key names', async () => {
      const { q } = makeMockKeysetQuery([{ id: 1 }, { id: 2 }])

      // Empty string direction must throw TypeError (not slip past falsy guard into SQL)
      await expect(keysetPage(q, {
        order: [{ column: 'id', direction: '' as unknown as 'asc' }],
        perPage: 5,
        scope: 'items',
      })).rejects.toThrow(TypeError)

      // Prototype-poisoning keys in column or alias key must throw TypeError
      for (const badCol of ['__proto__', 'constructor', 'prototype', 'users.__proto__', '__proto__.id']) {
        await expect(keysetPage(q, {
          order: [{ column: badCol }],
          perPage: 5,
          scope: 'items',
        })).rejects.toThrow(TypeError)
      }

      for (const badKey of ['__proto__', 'constructor', 'prototype', '']) {
        await expect(keysetPage(q, {
          order: [{ column: 'users.id', key: badKey }],
          perPage: 5,
          scope: 'items',
        })).rejects.toThrow(TypeError)
      }

      // Non-string scope must throw TypeError
      await expect(keysetPage(q, {
        order: [{ column: 'id' }],
        perPage: 5,
        scope: 123 as unknown as string,
      })).rejects.toThrow(TypeError)
    })

    test('handles mixed asc/desc tie-breakers and all-NULL tail without infinite loops or duplicate rows', async () => {
      const sqlite = new BunSqlite(':memory:')
      try {
        sqlite.run('CREATE TABLE events (id INTEGER PRIMARY KEY, rank INTEGER, tag TEXT)')
        const rows = [
          [1, 10, 'alpha'],
          [2, 10, 'alpha'],
          [3, 10, 'beta'],
          [4, null, null],
          [5, null, null],
          [6, 20, null],
        ] as const
        for (const [id, rank, tag] of rows)
          sqlite.run('INSERT INTO events (id, rank, tag) VALUES (?, ?, ?)', [id, rank, tag])

        const runQuery = () => {
          const wheres: Array<{ sql: string, parameters: unknown[] }> = []
          const orders: string[] = []
          let lim = 50
          const qb = {
            where(f: { sql: string, parameters: unknown[] }) {
              wheres.push(f)
              return qb
            },
            orderBy(col: string, dir: 'asc' | 'desc') {
              orders.push(`${col} ${dir.toUpperCase()}`)
              return qb
            },
            orderByRaw(f: ReturnType<typeof raw>) {
              orders.push(String((f as unknown as { raw?: string, sql?: string }).raw ?? (f as unknown as { sql?: string }).sql ?? f))
              return qb
            },
            limit(n: number) {
              lim = n
              return qb
            },
            execute() {
              const w = wheres.length ? ` WHERE ${wheres.map(x => x.sql).join(' AND ')}` : ''
              const p = wheres.flatMap(x => x.parameters)
              return sqlite.query(`SELECT id, rank, tag FROM events${w} ORDER BY ${orders.join(', ')} LIMIT ${lim}`).all(...(p as any[])) as Array<Record<string, unknown>>
            },
          }
          return qb
        }

        const order = [
          { column: 'rank', direction: 'asc' as const },
          { column: 'tag', direction: 'desc' as const },
          { column: 'id', direction: 'asc' as const },
        ]
        const visited: number[] = []
        let cursor: string | null = null
        let guard = 0

        do {
          guard++
          expect(guard).toBeLessThan(20)
          const page = await keysetPage(runQuery(), { order, perPage: 1, scope: 'events:flip', cursor })
          for (const r of page.data) visited.push(Number(r.id))
          cursor = page.next_cursor
        } while (cursor !== null)

        // rank ASC NULLS LAST -> 10, 20, null
        // within rank 10, tag DESC NULLS LAST -> 'beta' (3), 'alpha' (1, 2 by id ASC)
        // within rank 20 -> (6)
        // within rank null, tag null -> id ASC (4, 5)
        expect(visited).toEqual([3, 1, 2, 6, 4, 5])
      }
      finally {
        sqlite.close()
      }
    })

    test('rejects cursor forged with mismatched version, scope, or tampered base64url characters', async () => {
      const contract = JSON.stringify(['scope-a', [['id', 'id', 'desc']]])
      const wrongVersion = Buffer.from(JSON.stringify([2, contract, [5]])).toString('base64url')
      const badJson = Buffer.from('{not json', 'utf8').toString('base64url')
      const badChars = 'abc+def/ghi=='

      for (const bad of [wrongVersion, badJson, badChars]) {
        const { q } = makeMockKeysetQuery([])
        await expect(keysetPage(q, {
          order: [{ column: 'id' }],
          perPage: 10,
          scope: 'scope-a',
          cursor: bad,
        })).rejects.toThrow(InvalidCursorError)
      }
    })
  })

  describe('withExists hardening: legacy belongsToMany, custom primary keys, and falsy SQL strings', () => {
    test('honors legacy pivotTable/firstForeignKey/secondForeignKey and custom related primaryKey in constrained joins', async () => {
      const joinCalls: Array<[string, string, string, string]> = []
      const rawCalls: string[] = []

      defineModel({
        name: 'HardeningTag',
        table: 'hardening_tags',
        primaryKey: 'tag_uuid',
        attributes: {
          tag_uuid: { validation: { rule: {} } },
          active: { validation: { rule: {} } },
        },
      } as any)

      defineModel({
        name: 'HardeningArticle',
        table: 'hardening_articles',
        primaryKey: 'article_uuid',
        belongsToMany: [
          {
            model: 'HardeningTag',
            pivotTable: 'article_tag_links',
            firstForeignKey: 'src_article_uuid',
            secondForeignKey: 'dst_tag_uuid',
          },
        ],
        attributes: {
          article_uuid: { validation: { rule: {} } },
        },
      } as any)

      const mockQb: Record<string, any> = {
        raw: (sql: string) => ({ __raw: sql }),
        selectFrom(table: string) {
          const sb: Record<string, any> = {
            selectRaw(expr: { __raw: string }) {
              rawCalls.push(expr.__raw)
              return sb
            },
            innerJoin(tbl: string, left: string, op: string, right: string) {
              joinCalls.push([tbl, left, op, right])
              return sb
            },
            whereIn() { return sb },
            select() { return sb },
            where() { return sb },
            toSQL() { return rawCalls.join(', ') },
            async execute() {
              if (table === 'hardening_articles') {
                return [
                  { article_uuid: 'a-1', hardening_tags_exists: '0' },
                  { article_uuid: 'a-2', hardening_tags_exists: 'false' },
                  { article_uuid: 'a-3', hardening_tags_exists: 'f' },
                  { article_uuid: 'a-4', hardening_tags_exists: '1' },
                  { article_uuid: 'a-5', hardening_tags_exists: 't' },
                  { article_uuid: 'a-6', hardening_tags_exists: 0n },
                  { article_uuid: 'a-7', hardening_tags_exists: 1n },
                ]
              }
              return [{ __exists_parent_key: 'a-1' }]
            },
          }
          return sb
        },
      }

      attachWithExistsToQueryBuilder(mockQb)

      // Unconstrained SQL uses legacy pivotTable and firstForeignKey + parent custom PK
      const sql = mockQb.selectFrom('hardening_articles').withExists('hardening_tags').toSQL()
      expect(sql).toBe(
        'EXISTS (SELECT 1 FROM "article_tag_links" INNER JOIN "hardening_tags" ON "hardening_tags"."tag_uuid" = "article_tag_links"."dst_tag_uuid" WHERE "article_tag_links"."src_article_uuid" = "hardening_articles"."article_uuid") AS "hardening_tags_exists"',
      )

      // String '0', 'false', 'f', and 0n must coerce to false (not JS Boolean('0') === true!)
      const rows = await mockQb
        .selectFrom('hardening_articles')
        .withExists('hardening_tags')
        .withExists({ 'hardening_tags as active_tags_exists': (q: any) => q.where('active', '=', 1) })
        .execute()

      expect(rows.map((r: any) => r.hardening_tags_exists)).toEqual([false, false, false, true, true, false, true])
      expect(rows.map((r: any) => r.active_tags_exists)).toEqual([true, false, false, false, false, false, false])

      // Constrained belongsToMany join must use related model's custom primaryKey (tag_uuid), not hardcoded .id
      expect(joinCalls).toEqual([
        ['article_tag_links', 'article_tag_links.dst_tag_uuid', '=', 'hardening_tags.tag_uuid'],
      ])
    })

    test('handles empty/null/non-string withExists inputs as safe no-ops without corrupting query', () => {
      const mockQb: Record<string, any> = {
        raw: (sql: string) => ({ __raw: sql }),
        selectFrom() {
          return {
            selectRaw() { return this },
            toSQL() { return 'SELECT * FROM users' },
          }
        },
      }
      attachWithExistsToQueryBuilder(mockQb)
      const q = mockQb.selectFrom('users').withExists([], {}, null as unknown as string, undefined as unknown as string)
      expect(q.toSQL()).toBe('SELECT * FROM users')
    })
  })

  describe('SQLite pragma bootstrap, hooks, and identifier defense-in-depth', () => {
    test('applySqlitePragmas fails open when individual pragmas throw or reject asynchronously', async () => {
      const seen: string[] = []
      let call = 0
      const fakeInstance = {
        unsafe(query: string) {
          seen.push(query)
          call++
          return {
            then: () => {},
            execute() {
              if (call === 1) throw new Error('sync pragma error')
              if (call === 2) return Promise.reject(new Error('async pragma error'))
              return []
            },
          } as any
        },
      }

      expect(() => applySqlitePragmas(fakeInstance)).not.toThrow()
      expect(seen.length).toBeGreaterThanOrEqual(7)
      // Give microtask queue a tick to confirm rejected promise does not trigger unhandled rejection
      await Promise.resolve()
    })

    test('registerPersistentQueryHooks unregister is idempotent and registerModel returns the passed model', () => {
      const unsub = registerPersistentQueryHooks({ onQueryStart: () => {} })
      expect(() => unsub()).not.toThrow()
      expect(() => unsub()).not.toThrow()

      const modelObj = { name: 'DummyHardeningModel' }
      expect(registerModel('DummyHardeningModel', modelObj)).toBe(modelObj)
    })

    test('validateIdentifier and assertSafeOperator resist SQLi payloads and non-ASCII lookalikes', () => {
      // Homoglyphs / Cyrillic 'а' (U+0430), zero-width space, SQL comment tricks
      const adversarial = [
        'id\u200B',
        '\u0430bc',
        'id/*comment*/',
        'id" OR "1"="1',
        'id` UNION SELECT 1',
        '1=1',
        '__proto__',
        'constructor',
        'prototype',
      ]
      for (const bad of adversarial) {
        expect(validateIdentifier(bad).valid).toBe(false)
        expect(() => assertSafeIdentifier(bad)).toThrow(/\[query-builder\] Refusing/)
      }

      for (const badOp of ['= 1 OR 1=1 --', 'REGEXP', 'MATCH', 'GLOB', 'SIMILAR TO', '!=; DROP TABLE x']) {
        expect(() => assertSafeOperator(badOp)).toThrow(/\[query-builder\] Refusing/)
      }
    })

    test('end-to-end SQLite CTE, window/aggregate/HAVING, JSON path, and UPSERT parameter binding', () => {
      const db = new BunSqlite(':memory:')
      try {
        db.run('CREATE TABLE metrics (id INTEGER PRIMARY KEY, group_name TEXT NOT NULL, meta TEXT NOT NULL, score INTEGER NOT NULL)')
        db.run('CREATE UNIQUE INDEX idx_metrics_group_id ON metrics(id)')

        // Upsert with ON CONFLICT DO UPDATE + special SQLi-looking payload bound safely as parameter
        const payload = '\'; DROP TABLE metrics; --'
        const upsert = db.query(`
          INSERT INTO metrics (id, group_name, meta, score)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET score = excluded.score, group_name = excluded.group_name
        `)
        upsert.run(1, payload, JSON.stringify({ tier: 'gold', nested: { weight: 10 } }), 40)
        upsert.run(1, payload, JSON.stringify({ tier: 'gold', nested: { weight: 10 } }), 95)
        upsert.run(2, payload, JSON.stringify({ tier: 'silver', nested: { weight: 5 } }), 30)
        upsert.run(3, 'other', JSON.stringify({ tier: 'gold', nested: { weight: 2 } }), 15)

        // CTE + JSON extract + GROUP BY + HAVING
        const rows = db.query(`
          WITH weighted AS (
            SELECT
              group_name,
              json_extract(meta, '$.tier') AS tier,
              score + CAST(json_extract(meta, '$.nested.weight') AS INTEGER) AS total_score
            FROM metrics
          )
          SELECT group_name, COUNT(*) AS cnt, SUM(total_score) AS sum_score
          FROM weighted
          WHERE tier IN (?, ?)
          GROUP BY group_name
          HAVING SUM(total_score) > ?
          ORDER BY sum_score DESC
        `).all('gold', 'silver', 50) as Array<{ group_name: string, cnt: number, sum_score: number }>

        expect(rows).toEqual([
          { group_name: payload, cnt: 2, sum_score: 140 },
        ])
      }
      finally {
        db.close()
      }
    })
  })
})
