// Compile-time checks for narrowed `db.selectFrom(...)` query predicates.

import type { DatabaseExecutor } from '@stacksjs/database'
import { db, sql } from '@stacksjs/database'

export function validPredicates(): void {
  db.selectFrom('pages')
    .where('status', '=', 'published')
    .where('id', '>=', 1)
    .where({ status: 'draft' })
    .whereIn('status', ['draft', 'published'])
    .whereNotIn('id', [1, 2, 3])
    .whereBetween('id', [1, 100])
    .orWhere('status', 'archived')
    .andWhere('meta_description', '!=', null)

  // Joins widen row shape and allow table-qualified column predicates.
  db.selectFrom('pages')
    .innerJoin('users', 'users.id', 'pages.id')
    .where('users.email', '=', 'test@example.com')

  // Single-column select and returning preserve narrow row types.
  const singleSelected = db.selectFrom('pages').select('id').executeTakeFirst()
  const _checkSelected: Promise<{ id: number } | undefined> = singleSelected
  void _checkSelected

  const singleReturned = db.updateTable('pages').set({ status: 'published' }).where('id', '=', 1).returning('id').executeTakeFirst()
  const _checkReturned: Promise<{ id: number } | undefined> = singleReturned
  void _checkReturned

  // orWhereBetween checks column names and value types.
  db.selectFrom('pages').orWhereBetween('id', [1, 50])

  // having checks column names and values, while still allowing SQL aggregate expressions.
  db.selectFrom('pages').groupBy('status').having('id', '>', 5).having('COUNT(*)', '>', 1)

  // addSelect merges newly picked columns onto the narrowed row type.
  const added = db.selectFrom('pages').select('id').addSelect('title').first()
  const _addedId: number | undefined = added?.id
  const _addedTitle: string | undefined = added?.title
  void [_addedId, _addedTitle]

  // when() narrows truthy condition values in its callback with zero annotations.
  const maybeStatus: 'draft' | 'published' | undefined = undefined
  db.selectFrom('pages').when(maybeStatus, (qb, status) => qb.where('status', '=', status))

  // Aliased aggregate expressions infer exact result keys and value types with zero casts.
  const countRow = db.selectFrom('pages').select(db.fn.count('id').as('total')).executeTakeFirst()
  const _checkCount: Promise<{ total: number | string } | undefined> = countRow
  void _checkCount

  // Mixed column + aliased aggregate arrays preserve column types alongside aggregate aliases.
  const grouped = db.selectFrom('pages').select(['status', db.fn.count('id').as('total'), db.fn.sum('views').as('totalViews')]).groupBy('status').execute()
  const _checkGrouped: Promise<Array<{ status: string | null, total: number | string, totalViews: number | string | null }>> = grouped
  void _checkGrouped

  // Aliased sql fragments infer their alias key.
  const sqlAliased = db.selectFrom('pages').select(sql`COUNT(*)`.as('n')).executeTakeFirst()
  const _checkSqlAlias: Promise<{ n: unknown } | undefined> = sqlAliased
  void _checkSqlAlias

  // Join column aliases infer alias property names on the resulting row.
  const joined = db.selectFrom('pages').innerJoin('users', 'users.id', 'pages.id').select(['pages.id as page_id', 'users.email as author_email']).execute()
  const _checkJoined: Promise<Array<{ page_id: unknown, author_email: unknown }>> = joined
  void _checkJoined

  // DatabaseExecutor accepts both top-level `db` and transaction handles from `db.transaction(...)`.
  const runOnExecutor = (exec: DatabaseExecutor) => exec.selectFrom('pages').select(['id']).executeTakeFirst()
  void runOnExecutor(db)
  void db.transaction(trx => runOnExecutor(trx))
}

export function invalidPredicates(): void {
  // @ts-expect-error unknown column name on `pages`
  db.selectFrom('pages').where('nonexistent_column', '=', 1)

  // @ts-expect-error invalid enum literal on `pages.status`
  db.selectFrom('pages').where('status', '=', 'not_a_real_status')

  // @ts-expect-error string value passed to numeric column `id`
  db.selectFrom('pages').where('id', '=', 'not-a-number')

  // @ts-expect-error invalid SQL operator
  db.selectFrom('pages').where('id', 'CONTAINS', 1)

  // @ts-expect-error unknown column on whereIn
  db.selectFrom('pages').whereIn('nonexistent_column', [1, 2])

  // @ts-expect-error invalid enum literal in whereIn
  db.selectFrom('pages').whereIn('status', ['draft', 'bogus'])

  // @ts-expect-error unknown column on whereBetween
  db.selectFrom('pages').whereBetween('nonexistent_column', [1, 10])

  // @ts-expect-error unknown column on orWhereBetween
  db.selectFrom('pages').orWhereBetween('nonexistent_column', [1, 10])

  // @ts-expect-error unknown column on orWhere
  db.selectFrom('pages').orWhere('nonexistent_column', '=', 1)

  // @ts-expect-error invalid value in object equality map
  db.selectFrom('pages').where({ status: 'bogus' })

  // @ts-expect-error unknown column on having
  db.selectFrom('pages').having('nonexistent_column', '>', 1)

  // @ts-expect-error invalid value type on having
  db.selectFrom('pages').having('id', '>', 'five')
}
