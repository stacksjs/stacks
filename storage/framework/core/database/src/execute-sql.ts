import type { QueryBuilderDialect } from './dialect'
import type { Sql } from './types'
import { loadQueryBuilder } from './query-builder-lazy'
import { isSqlFragment } from './types'
import { db, getDatabaseDialect } from './utils'

/** Render parameter markers only after all nested fragments have been composed. */
export function compileSql(fragment: Sql, dialect: QueryBuilderDialect = getDatabaseDialect()): { text: string, parameters: unknown[] } {
  if (!isSqlFragment(fragment))
    throw new TypeError('Expected a tagged SQL fragment')

  const text = dialect === 'postgres'
    ? loadQueryBuilder().toDialectPlaceholders(fragment.sql, dialect)
    : fragment.sql
  return { text, parameters: [...fragment.parameters] }
}

/** Run a bound statement through the same transaction and query hooks as the fluent builder. */
export async function executeSql<Row = Record<string, unknown>>(fragment: Sql): Promise<Row[]> {
  const { text, parameters } = compileSql(fragment)
  return db.unsafe<Row>(text, parameters).execute()
}
