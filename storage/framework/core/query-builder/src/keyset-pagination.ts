import type { BoundSqlFragment } from 'bun-query-builder'
import * as bunQueryBuilder from 'bun-query-builder'
import { raw } from 'bun-query-builder'

export type KeysetValue = string | number | boolean | null
export interface KeysetOrder<TColumn extends string = string, TKey extends string = string> {
  /** Trusted column name, optionally qualified by its table. */
  column: TColumn
  /** Selected row property holding the column's exact value (an alias for joins). */
  key?: TKey
  direction?: 'asc' | 'desc'
  /**
   * Whether the column may contain NULL values (default: `true` for leading
   * sort columns, `false` for the final tie-breaker column). Setting `false`
   * omits `CASE WHEN ... IS NULL` and `OR col IS NULL` so B-tree index scans
   * are used natively.
   */
  nullable?: boolean
}
interface KeysetQuery<Row, TColumn extends string = string> {
  where(fragment: BoundSqlFragment): KeysetQuery<Row, TColumn>
  orderBy(column: TColumn, direction: 'asc' | 'desc'): KeysetQuery<Row, TColumn>
  orderByRaw(fragment: ReturnType<typeof raw>): KeysetQuery<Row, TColumn>
  limit(count: number): KeysetQuery<Row, TColumn>
  execute(): Row[] | Promise<Row[]>
}
export interface KeysetPage<Row> {
  data: Row[]
  has_more: boolean
  next_cursor: string | null
}

export class InvalidCursorError extends Error {
  readonly status = 422
  constructor() {
    super('Invalid pagination cursor')
    this.name = 'InvalidCursorError'
  }
}

function value(input: unknown): KeysetValue {
  if (input instanceof Date) {
    if (!Number.isFinite(input.getTime())) throw new InvalidCursorError()

    return input.toISOString()
  }

  if (input === null || typeof input === 'string' || typeof input === 'boolean' || typeof input === 'number' && Number.isFinite(input)) return input

  throw new InvalidCursorError()
}

const MAX_CURSOR_LENGTH = 8192
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function activeKeysetDialect(): string {
  return String((bunQueryBuilder as { config?: { dialect?: string } }).config?.dialect ?? 'sqlite').toLowerCase()
}

function quoteKeysetColumn(column: string, dialect: string): string {
  const quoteSeg = (seg: string) => (dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess')
    ? `\`${seg.replace(/`/g, '``')}\``
    : `"${seg.replace(/"/g, '""')}"`
  return column.split('.').map(quoteSeg).join('.')
}

function isOrderPartNullable(part: KeysetOrder, index: number, total: number): boolean {
  if (typeof part.nullable === 'boolean') return part.nullable
  // Final tie-breaker column (usually the primary key) defaults to non-nullable
  // so single-column PK pagination uses a clean B-tree index scan.
  return index < total - 1
}

/**
 * Forward keyset pagination over a unique ordered tuple. The final column must
 * break ties (usually the primary key); pass an unordered, unbounded query.
 * Nulls sort last on every dialect. Select exact timestamp text under an alias
 * when the database keeps more precision than JavaScript Dates.
 *
 * Cursors are untrusted positions, never authorization. Apply ownership and
 * filters to the query, and bind `scope` to those filters to reject reuse.
 */
export async function keysetPage<Row extends Record<string, unknown>, TColumn extends string = string>(query: KeysetQuery<Row, TColumn>, options: {
  order: readonly KeysetOrder<TColumn, keyof Row & string>[]
  perPage: number
  cursor?: unknown
  scope: string
}): Promise<KeysetPage<Row>> {

  const { order, perPage, scope } = options
  if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 500) throw new RangeError('perPage must be between 1 and 500')
  if (!order.length || order.length > 8 || typeof scope !== 'string' || !scope) throw new TypeError('A scope and unique ordered tuple are required')

  for (const part of order) {
    if (
      typeof part.column !== 'string'
      || !/^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/i.test(part.column)
      || part.column.split('.').some(seg => RESERVED_KEYS.has(seg))
      || (part.key !== undefined && (typeof part.key !== 'string' || !part.key || RESERVED_KEYS.has(part.key)))
      || (part.direction !== undefined && !['asc', 'desc'].includes(part.direction))
    ) throw new TypeError('Invalid keyset ordering')
  }

  const keys = order.map(part => part.key ?? part.column.split('.').at(-1)!)
  if (new Set(keys).size !== keys.length) throw new TypeError('Keyset columns need distinct selected keys')

  const contract = JSON.stringify([scope, order.map((part, index) => [part.column, keys[index], part.direction ?? 'desc'])])
  const cursorValue = (input: unknown, index: number): KeysetValue => {
    if (input === null && !isOrderPartNullable(order[index]!, index, order.length)) throw new InvalidCursorError()

    return value(input)
  }
  let position: KeysetValue[] | undefined

  if (options.cursor !== undefined && options.cursor !== null && options.cursor !== '') {
    try {
      if (typeof options.cursor !== 'string' || options.cursor.length > MAX_CURSOR_LENGTH || !/^[\w-]+$/.test(options.cursor)) throw new InvalidCursorError()

      const parsed = JSON.parse(Buffer.from(options.cursor, 'base64url').toString())
      if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== 1 || parsed[1] !== contract || !Array.isArray(parsed[2]) || parsed[2].length !== order.length) throw new InvalidCursorError()

      position = parsed[2].map(cursorValue)
    }
    catch { throw new InvalidCursorError() }
  }

  const dialect = activeKeysetDialect()

  if (position) {
    const parameters: KeysetValue[] = []
    const terms = order.map((part, index) => {
      const conditions = order.slice(0, index).map((previous, prefix) => {
        const qPrev = quoteKeysetColumn(previous.column, dialect)
        if (position![prefix] === null) return `${qPrev} IS NULL`

        parameters.push(position![prefix]!)
        return `${qPrev} = ?`
      })
      const current = position![index]!
      const qCol = quoteKeysetColumn(part.column, dialect)
      const partNullable = isOrderPartNullable(part, index, order.length)
      if (current === null) conditions.push('1 = 0')
      else {
        parameters.push(current)
        const op = (part.direction ?? 'desc') === 'desc' ? '<' : '>'
        conditions.push(partNullable ? `(${qCol} ${op} ? OR ${qCol} IS NULL)` : `${qCol} ${op} ?`)
      }

      return `(${conditions.join(' AND ')})`
    })
    query = query.where({ sql: `(${terms.join(' OR ')})`, parameters })
  }

  for (let i = 0; i < order.length; i++) {
    const part = order[i]!
    const qCol = quoteKeysetColumn(part.column, dialect)
    const dir = part.direction ?? 'desc'
    const partNullable = isOrderPartNullable(part, i, order.length)

    if (partNullable) {
      if (dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess') {
        query = query.orderByRaw(raw(`CASE WHEN ${qCol} IS NULL THEN 1 ELSE 0 END ASC`))
        query = query.orderBy(part.column, dir)
      }
      else {
        // SQLite >= 3.30 and PostgreSQL support native NULLS LAST with index scans
        query = query.orderByRaw(raw(`${qCol} ${dir.toUpperCase()} NULLS LAST`))
      }
    }
    else {
      query = query.orderBy(part.column, dir)
    }
  }

  const rows = await query.limit(perPage + 1).execute()
  const hasMore = rows.length > perPage
  const data = rows.slice(0, perPage)
  const last = data.at(-1)
  const next = hasMore && last ? keys.map((key, index) => cursorValue(last[key], index)) : null
  const cursor = next ? Buffer.from(JSON.stringify([1, contract, next])).toString('base64url') : null
  if (cursor && cursor.length > MAX_CURSOR_LENGTH) throw new RangeError('Pagination cursor exceeds the maximum length')

  return { data, has_more: hasMore, next_cursor: cursor }
}
