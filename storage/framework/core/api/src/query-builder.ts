import type { CursorPaginator, Paginator } from '@stacksjs/pagination'
import type { SchemaObject } from './generate-types'

export type InferQueryResult<TQuery> =
  TQuery extends { get: () => PromiseLike<readonly (infer R)[]> | readonly (infer R)[] } ? R
    : TQuery extends { query: () => { get: () => PromiseLike<readonly (infer R)[]> | readonly (infer R)[] } } ? R
      : TQuery extends { execute: () => PromiseLike<readonly (infer R)[]> | readonly (infer R)[] } ? R
        : Record<string, unknown>

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type FilterOperator = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'nin' | 'like'

const OPERATOR_TO_SQL: Readonly<Record<Exclude<FilterOperator, 'in' | 'nin'>, string>> = {
  eq: '=',
  ne: '!=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
  like: 'like',
}

const ALL_OPERATORS: readonly FilterOperator[] = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'nin', 'like']

export type InvalidQueryKind = 'filter' | 'operator' | 'sort' | 'include' | 'fields'

/**
 * Thrown with HTTP status `400` when `ApiQueryBuilder` is in strict mode and
 * encounters a disallowed filter, operator, sort, include, or field parameter.
 */
export class InvalidQueryError extends Error {
  public readonly status = 400
  public readonly statusCode = 400
  public readonly kind: InvalidQueryKind
  public readonly disallowed: string[]
  public readonly allowed: string[]

  constructor(kind: InvalidQueryKind, disallowed: string[], allowed: string[], message?: string) {
    const defaultMsg = `Requested ${kind}(s) [${disallowed.join(', ')}] are not allowed. Allowed ${kind}(s): [${allowed.join(', ')}].`
    super(message ?? defaultMsg)
    this.name = 'InvalidQueryError'
    this.kind = kind
    this.disallowed = disallowed
    this.allowed = allowed
  }
}

export type FilterCallback<TQuery = unknown> = (query: TQuery, value: unknown, name: string) => TQuery | void
export type SortCallback<TQuery = unknown> = (query: TQuery, descending: boolean, name: string) => TQuery | void
export type IncludeCallback<TQuery = unknown> = (query: TQuery, name: string) => TQuery | void

export interface AllowedFieldFilterDefinition {
  readonly kind: 'exact' | 'partial' | 'scope' | 'operator'
  readonly name: string
  readonly column: string
  readonly scopeName?: string
  readonly operators?: readonly FilterOperator[]
  readonly arrayValueDelimiter?: string
  readonly description?: string
}

export interface AllowedCallbackFilterDefinition<TQuery = unknown> {
  readonly kind: 'callback'
  readonly name: string
  readonly column: string
  readonly callback: FilterCallback<TQuery>
  readonly description?: string
}

export type AllowedFilterDefinition<TQuery = unknown> =
  | AllowedFieldFilterDefinition
  | AllowedCallbackFilterDefinition<TQuery>

export interface AllowedFieldSortDefinition {
  readonly kind: 'field'
  readonly name: string
  readonly column: string
}

export interface AllowedCallbackSortDefinition<TQuery = unknown> {
  readonly kind: 'callback'
  readonly name: string
  readonly column: string
  readonly callback: SortCallback<TQuery>
}

export type AllowedSortDefinition<TQuery = unknown> =
  | AllowedFieldSortDefinition
  | AllowedCallbackSortDefinition<TQuery>

export interface AllowedRelationshipIncludeDefinition {
  readonly kind: 'relationship'
  readonly name: string
  readonly relation: string
}

export interface AllowedCallbackIncludeDefinition<TQuery = unknown> {
  readonly kind: 'callback'
  readonly name: string
  readonly relation: string
  readonly callback: IncludeCallback<TQuery>
}

export type AllowedIncludeDefinition<TQuery = unknown> =
  | AllowedRelationshipIncludeDefinition
  | AllowedCallbackIncludeDefinition<TQuery>

/**
 * Factory helpers for declaring allowed filters on {@link ApiQueryBuilder}.
 */
export const AllowedFilter = {
  /** Match exact value (or `IN (...)` for comma-delimited multi-values like `?filter[status]=active,pending`). */
  exact(name: string, column?: string, options?: { arrayValueDelimiter?: string, description?: string }): AllowedFieldFilterDefinition {
    return {
      kind: 'exact',
      name,
      column: column ?? name,
      arrayValueDelimiter: options?.arrayValueDelimiter ?? ',',
      description: options?.description,
    }
  },

  /** Substring `LIKE %value%` match. */
  partial(name: string, column?: string, options?: { description?: string }): AllowedFieldFilterDefinition {
    return {
      kind: 'partial',
      name,
      column: column ?? name,
      description: options?.description,
    }
  },

  /** Delegate filtering to a named scope method on the query builder. */
  scope(name: string, scopeName?: string, options?: { description?: string }): AllowedFieldFilterDefinition {
    return {
      kind: 'scope',
      name,
      column: name,
      scopeName: scopeName ?? name,
      description: options?.description,
    }
  },

  /** Allow operator-based filters such as `?filter[price][gte]=100&filter[price][lte]=500`. */
  operator(
    name: string,
    operators: readonly FilterOperator[] | FilterOperator = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'nin'],
    column?: string,
    options?: { arrayValueDelimiter?: string, description?: string },
  ): AllowedFieldFilterDefinition {
    const ops = Array.isArray(operators) ? [...operators] : [operators]
    return {
      kind: 'operator',
      name,
      column: column ?? name,
      operators: ops,
      arrayValueDelimiter: options?.arrayValueDelimiter ?? ',',
      description: options?.description,
    }
  },

  /** Custom filter callback invoked with `(query, value, name)`. */
  callback<TQuery = unknown>(name: string, fn: FilterCallback<TQuery>, options?: { description?: string }): AllowedCallbackFilterDefinition<TQuery> {
    return {
      kind: 'callback',
      name,
      column: name,
      callback: fn,
      description: options?.description,
    }
  },
}

/** Factory helpers for declaring allowed sorts on {@link ApiQueryBuilder}. */
export const AllowedSort = {
  field(name: string, column?: string): AllowedFieldSortDefinition {
    return { kind: 'field', name, column: column ?? name }
  },
  callback<TQuery = unknown>(name: string, fn: SortCallback<TQuery>): AllowedCallbackSortDefinition<TQuery> {
    return { kind: 'callback', name, column: name, callback: fn }
  },
}

/** Factory helpers for declaring allowed eager-load includes on {@link ApiQueryBuilder}. */
export const AllowedInclude = {
  relationship(name: string, relation?: string): AllowedRelationshipIncludeDefinition {
    return { kind: 'relationship', name, relation: relation ?? name }
  },
  callback<TQuery = unknown>(name: string, fn: IncludeCallback<TQuery>): AllowedCallbackIncludeDefinition<TQuery> {
    return { kind: 'callback', name, relation: name, callback: fn }
  },
}

export type QueryInput =
  | Request
  | URL
  | URLSearchParams
  | string
  | Record<string, unknown>
  | { url?: string, query?: Record<string, unknown> }

export interface ParsedApiQuery {
  filters: Record<string, string | string[] | Record<string, string | string[]>>
  sorts: Array<{ field: string, direction: 'asc' | 'desc' }>
  includes: string[]
  fields: Record<string, string[]>
  page?: number
  perPage?: number
  cursor?: string
}

function splitDelimited(value: unknown, delimiter = ','): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(v => splitDelimited(v, delimiter))
  }

  if (typeof value !== 'string')
    return value === undefined || value === null ? [] : [String(value)]
  if (!delimiter)
    return value.length > 0 ? [value] : []

  return value.split(delimiter).map(s => s.trim()).filter(Boolean)
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0)
    return raw

  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim())
    if (Number.isSafeInteger(n) && n > 0)
      return n
  }

  return undefined
}

function assignFilterEntry(
  filters: ParsedApiQuery['filters'],
  field: string,
  op: string | undefined,
  value: unknown,
): void {
  if (!field || FORBIDDEN_KEYS.has(field))
    return

  if (op !== undefined) {
    if (!op || FORBIDDEN_KEYS.has(op))
      return

    const existing = filters[field]
    const opMap: Record<string, string | string[]> = existing && typeof existing === 'object' && !Array.isArray(existing)
      ? existing
      : Object.create(null)
    opMap[op] = Array.isArray(value) ? value.map(String) : String(value ?? '')
    filters[field] = opMap
  }
  else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const opMap: Record<string, string | string[]> = Object.create(null)

    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!FORBIDDEN_KEYS.has(k))
        opMap[k] = Array.isArray(v) ? v.map(String) : String(v ?? '')
    }

    filters[field] = opMap
  }
  else {
    filters[field] = Array.isArray(value) ? value.map(String) : String(value ?? '')
  }
}

function collectRawEntries(input: QueryInput): Array<[string, unknown]> {
  if (typeof input === 'string') {
    const qs = input.includes('?') ? input.slice(input.indexOf('?') + 1) : input
    const params = new URLSearchParams(qs)
    return [...params.entries()]
  }

  if (input instanceof URL) {
    return [...input.searchParams.entries()]
  }

  if (input instanceof URLSearchParams) {
    return [...input.entries()]
  }

  if (typeof Request !== 'undefined' && input instanceof Request) {
    try {
      return [...new URL(input.url).searchParams.entries()]
    }
    catch {
      return []
    }
  }

  if (input && typeof input === 'object') {
    const rec = input as { url?: unknown, query?: unknown }

    if (typeof rec.url === 'string' && rec.url.includes('?')) {
      try {
        return [...new URL(rec.url, 'http://stacks.local').searchParams.entries()]
      }
      catch {
        // Fall through to `.query` or object entries
      }
    }

    if (rec.query && typeof rec.query === 'object' && !Array.isArray(rec.query)) {
      return Object.entries(rec.query as Record<string, unknown>)
    }

    return Object.entries(input as Record<string, unknown>)
  }

  return []
}

/**
 * Parse Spatie-style query parameters (`filter[...]`, `sort`, `include`,
 * `fields[...]`, `page`, `per_page`, `cursor`) from a Request, URL,
 * URLSearchParams, query string, or parsed query object.
 */
export function parseApiQueryParams(input: QueryInput): ParsedApiQuery {
  const filters: ParsedApiQuery['filters'] = Object.create(null)
  const sorts: ParsedApiQuery['sorts'] = []
  const includes: string[] = []
  const fields: Record<string, string[]> = Object.create(null)
  let page: number | undefined
  let perPage: number | undefined
  let cursor: string | undefined

  const entries = collectRawEntries(input)

  for (const [rawKey, rawVal] of entries) {
    if (FORBIDDEN_KEYS.has(rawKey))
      continue

    // Bracket notation: `filter[price][gte]=100`
    const filterOpMatch = /^filter\[([^\]]+)\]\[([^\]]+)\]$/.exec(rawKey)

    if (filterOpMatch) {
      assignFilterEntry(filters, filterOpMatch[1]!, filterOpMatch[2]!, rawVal)
      continue
    }

    // Bracket notation: `filter[status]=active,pending`
    const filterMatch = /^filter\[([^\]]+)\]$/.exec(rawKey)

    if (filterMatch) {
      assignFilterEntry(filters, filterMatch[1]!, undefined, rawVal)
      continue
    }

    // Nested object form: `{ filter: { status: 'active', price: { gte: 100 } } }`
    if (rawKey === 'filter' && rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
      for (const [k, v] of Object.entries(rawVal as Record<string, unknown>))
        assignFilterEntry(filters, k, undefined, v)
      continue
    }

    // `sort=-created_at,name`
    if (rawKey === 'sort') {
      for (const token of splitDelimited(rawVal)) {
        const desc = token.startsWith('-')
        const field = (desc ? token.slice(1) : token).trim()
        if (field && !FORBIDDEN_KEYS.has(field))
          sorts.push({ field, direction: desc ? 'desc' : 'asc' })
      }
      continue
    }

    // `include=author,comments.user`
    if (rawKey === 'include') {
      for (const rel of splitDelimited(rawVal)) {
        if (!FORBIDDEN_KEYS.has(rel) && !includes.includes(rel))
          includes.push(rel)
      }
      continue
    }

    // `fields[users]=id,name`
    const fieldsMatch = /^fields\[([^\]]+)\]$/.exec(rawKey)

    if (fieldsMatch) {
      const resource = fieldsMatch[1]!

      if (!FORBIDDEN_KEYS.has(resource)) {
        const cols = splitDelimited(rawVal).filter(c => !FORBIDDEN_KEYS.has(c))
        if (cols.length > 0)
          fields[resource] = cols
      }
      continue
    }

    if (rawKey === 'fields') {
      if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
        for (const [res, colsVal] of Object.entries(rawVal as Record<string, unknown>)) {
          if (FORBIDDEN_KEYS.has(res))
            continue

          const cols = splitDelimited(colsVal).filter(c => !FORBIDDEN_KEYS.has(c))
          if (cols.length > 0)
            fields[res] = cols
        }
      }
      else {
        const cols = splitDelimited(rawVal).filter(c => !FORBIDDEN_KEYS.has(c))
        if (cols.length > 0)
          fields['*'] = cols
      }
      continue
    }

    // Pagination params
    if (rawKey === 'page' || rawKey === 'page[number]') {
      if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
        const pObj = rawVal as Record<string, unknown>
        page ??= parsePositiveInt(pObj.number)
        perPage ??= parsePositiveInt(pObj.size)
        if (typeof pObj.cursor === 'string' && pObj.cursor)
          cursor = pObj.cursor
      }
      else {
        page = parsePositiveInt(rawVal) ?? page
      }
      continue
    }

    if (rawKey === 'per_page' || rawKey === 'perPage' || rawKey === 'page[size]') {
      perPage = parsePositiveInt(rawVal) ?? perPage
      continue
    }

    if (rawKey === 'cursor' || rawKey === 'page[cursor]') {
      if (typeof rawVal === 'string' && rawVal.trim())
        cursor = rawVal.trim()
    }
  }

  return { filters, sorts, includes, fields, page, perPage, cursor }
}

function coerceScalarValue(raw: string): string | number | boolean {
  if (raw === 'true')
    return true
  if (raw === 'false')
    return false

  if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw)
    if (Number.isFinite(n))
      return n
  }

  return raw
}

interface ApiQuerySubjectLike {
  query?: () => unknown
  scope?: (name: string, ...args: unknown[]) => unknown
  where?: (column: string, operator: string, value: unknown) => unknown
  whereIn?: (column: string, values: unknown[]) => unknown
  whereNotIn?: (column: string, values: unknown[]) => unknown
  orderBy?: (column: string, direction: 'asc' | 'desc') => unknown
  with?: (relations: string[]) => unknown
  select?: (columns: string[]) => unknown
  get?: () => Promise<unknown[]>
  execute?: () => Promise<unknown[]>
  first?: () => Promise<unknown>
  paginate?: (options: { limit: number, page: number, perPage: number }) => Promise<unknown>
  cursorPaginate?: (options: Record<string, unknown>) => Promise<unknown>
  [key: string]: unknown
}

function resolveInitialQuery<TQuery>(subject: TQuery): TQuery {
  const candidate = subject as ApiQuerySubjectLike | null | undefined
  if ((subject && (typeof subject === 'object' || typeof subject === 'function')) && typeof candidate?.query === 'function')
    return candidate.query() as TQuery

  return subject
}

/**
 * Spatie-style fluent API Query Builder for filtering, sorting, eager-loading
 * includes, sparse fieldsets, and paginating ORM/query-builder subjects safely
 * from HTTP request query parameters.
 */
const DEFAULT_MAX_PER_PAGE = 100
const DEFAULT_MAX_IN_LIST = 500

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`)
}

export class ApiQueryBuilder<TQuery = unknown, TResult = InferQueryResult<TQuery>> {
  private readonly subject: TQuery
  private readonly parsed: ParsedApiQuery
  private readonly filtersMap = new Map<string, AllowedFilterDefinition<TQuery>>()
  private readonly sortsMap = new Map<string, AllowedSortDefinition<TQuery>>()
  private readonly includesMap = new Map<string, AllowedIncludeDefinition<TQuery>>()
  private allowedFieldsConfig: Set<string> | Map<string, Set<string>> | null = null
  private defaultSorts: Array<{ field: string, direction: 'asc' | 'desc' }> = []
  private _strict = true
  private _maxPerPage = DEFAULT_MAX_PER_PAGE
  private _maxInValues = DEFAULT_MAX_IN_LIST

  private constructor(subject: TQuery, input: QueryInput) {
    this.subject = resolveInitialQuery(subject)
    this.parsed = parseApiQueryParams(input)
  }

  /** Create an `ApiQueryBuilder` for an ORM model or query builder and incoming request/query. */
  static for<TQuery = unknown, TResult = InferQueryResult<TQuery>>(
    modelOrQuery: TQuery,
    requestOrQuery: QueryInput = '',
  ): ApiQueryBuilder<TQuery, TResult> {
    return new ApiQueryBuilder<TQuery, TResult>(modelOrQuery, requestOrQuery)
  }

  /** Configure maximum allowed `per_page` value (default: 100). */
  maxPerPage(limit: number): this {
    if (Number.isFinite(limit) && limit >= 1)
      this._maxPerPage = Math.floor(limit)
    return this
  }

  /** Declare allowed filter names or `AllowedFilter.*` definitions. */
  allowedFilters(filters: readonly (string | AllowedFilterDefinition<TQuery>)[]): this {
    for (const f of filters) {
      const def: AllowedFilterDefinition<TQuery> = typeof f === 'string' ? AllowedFilter.exact(f) : f
      this.filtersMap.set(def.name, def)
    }
    return this
  }

  /** Declare allowed sort field names or `AllowedSort.*` definitions. */
  allowedSorts(sorts: readonly (string | AllowedSortDefinition<TQuery>)[]): this {
    for (const s of sorts) {
      const def: AllowedSortDefinition<TQuery> = typeof s === 'string' ? AllowedSort.field(s) : s
      this.sortsMap.set(def.name, def)
    }
    return this
  }

  /** Default sort order applied when the request does not specify a `sort` parameter. */
  defaultSort(...sorts: string[]): this {
    this.defaultSorts = sorts
      .map(s => s.trim())
      .filter(Boolean)
      .map(s => (s.startsWith('-') ? { field: s.slice(1), direction: 'desc' as const } : { field: s, direction: 'asc' as const }))
    return this
  }

  /** Declare allowed eager-load relationships (`?include=author,comments.user`). */
  allowedIncludes(includes: readonly (string | AllowedIncludeDefinition<TQuery>)[]): this {
    for (const inc of includes) {
      const def: AllowedIncludeDefinition<TQuery> = typeof inc === 'string' ? AllowedInclude.relationship(inc) : inc
      this.includesMap.set(def.name, def)
    }
    return this
  }

  /**
   * Declare allowed sparse fieldset columns (`?fields[users]=id,name` or `?fields=id,name`).
   * Accepts a flat list of columns (e.g. `['id', 'name']` or `['users.id', 'users.name']`)
   * or a map keyed by resource name (`{ users: ['id', 'name'] }`).
   */
  allowedFields(fields: readonly string[] | Record<string, readonly string[]>): this {
    if (Array.isArray(fields)) {
      const flat = new Set<string>()
      const byResource = new Map<string, Set<string>>()

      for (const f of fields) {
        flat.add(f)
        const dot = f.indexOf('.')

        if (dot > 0) {
          const res = f.slice(0, dot)
          const col = f.slice(dot + 1)
          let set = byResource.get(res)

          if (!set) {
            set = new Set<string>()
            byResource.set(res, set)
          }

          set.add(col)
        }
      }

      this.allowedFieldsConfig = byResource.size > 0 && byResource.size === fields.filter(f => f.includes('.')).length && flat.size === fields.filter(f => f.includes('.')).length
        ? byResource
        : flat
    }
    else {
      const byResource = new Map<string, Set<string>>()
      for (const [res, cols] of Object.entries(fields))
        byResource.set(res, new Set(cols))
      this.allowedFieldsConfig = byResource
    }

    return this
  }

  /**
   * Toggle strict mode:
   * - `true` (default): throws `InvalidQueryError` (HTTP 400) on any disallowed filter/operator/sort/include/field.
   * - `false`: silently ignores disallowed query parameters.
   */
  strict(enabled = true): this {
    this._strict = enabled
    return this
  }

  /** Inspect the parsed query parameters. */
  getParsedQuery(): ParsedApiQuery {
    return this.parsed
  }

  /** Apply all validated filters, sorts, includes, and fields to the underlying query builder. */
  toQuery(): TQuery {
    let q = this.subject as unknown as ApiQuerySubjectLike

    q = this.applyFilters(q)
    q = this.applySorts(q)
    q = this.applyIncludes(q)
    q = this.applyFields(q)

    return q as unknown as TQuery
  }

  private applyFilters(q: ApiQuerySubjectLike): ApiQuerySubjectLike {
    const requested = Object.keys(this.parsed.filters)
    if (requested.length === 0)
      return q

    const disallowed = requested.filter(name => !this.filtersMap.has(name))
    if (disallowed.length > 0 && this._strict) {
      throw new InvalidQueryError('filter', disallowed, [...this.filtersMap.keys()])
    }

    for (const name of requested) {
      const def = this.filtersMap.get(name)
      if (!def)
        continue

      const rawVal = this.parsed.filters[name]
      q = this.applySingleFilter(q, def, rawVal)
    }

    return q
  }

  private applySingleFilter(q: ApiQuerySubjectLike, def: AllowedFilterDefinition<TQuery>, rawVal: unknown): ApiQuerySubjectLike {
    if (def.kind === 'callback') {
      const next = def.callback(q as unknown as TQuery, rawVal, def.name)
      return (next ?? q) as unknown as ApiQuerySubjectLike
    }

    if (def.kind === 'scope') {
      const scopeName = def.scopeName ?? def.name
      const args = Array.isArray(rawVal)
        ? rawVal.map(v => coerceScalarValue(String(v)))
        : typeof rawVal === 'string' && rawVal.includes(',')
          ? splitDelimited(rawVal).map(coerceScalarValue)
          : [typeof rawVal === 'string' ? coerceScalarValue(rawVal) : rawVal]

      const namedScope = q?.[scopeName]
      if (typeof namedScope === 'function')
        return ((namedScope as (...a: unknown[]) => unknown).call(q, ...args) ?? q) as ApiQuerySubjectLike
      if (typeof q?.scope === 'function')
        return (q.scope(scopeName, ...args) ?? q) as ApiQuerySubjectLike

      return q
    }

    if (def.kind === 'partial') {
      const strVal = Array.isArray(rawVal) ? String(rawVal[0] ?? '') : String(rawVal ?? '')
      const escaped = escapeSqlLikePattern(strVal)
      if (typeof q?.where === 'function')
        return (q.where(def.column, 'like', `%${escaped}%`) ?? q) as ApiQuerySubjectLike

      return q
    }

    if (def.kind === 'operator') {
      const allowedOps = new Set<FilterOperator>(def.operators ?? ALL_OPERATORS)
      const pairs: Array<[string, unknown]> = rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)
        ? Object.entries(rawVal as Record<string, unknown>)
        : [['eq', rawVal]]

      for (const [rawOp, opVal] of pairs) {
        const op = rawOp.toLowerCase() as FilterOperator

        if (!allowedOps.has(op)) {
          if (this._strict)
            throw new InvalidQueryError('operator', [`${def.name}.${rawOp}`], [...allowedOps])
          continue
        }

        q = this.applyOperatorCondition(q, def.column, op, opVal, def.arrayValueDelimiter ?? ',')
      }

      return q
    }

    // `exact` filter: single value -> `where(col, '=', val)`, multi-value -> `whereIn(col, values)`
    if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
      // Unexpected operator map on an exact filter
      if (this._strict)
        throw new InvalidQueryError('operator', Object.keys(rawVal as Record<string, unknown>).map(k => `${def.name}.${k}`), ['eq'])

      return q
    }

    const parts = splitDelimited(rawVal, def.arrayValueDelimiter ?? ',').slice(0, this._maxInValues)

    if (parts.length > 1) {
      const values = parts.map(coerceScalarValue)
      if (typeof q?.whereIn === 'function')
        return (q.whereIn(def.column, values) ?? q) as ApiQuerySubjectLike
      if (typeof q?.where === 'function')
        return (q.where(def.column, 'in', values) ?? q) as ApiQuerySubjectLike
    }
    else if (parts.length === 1) {
      const value = coerceScalarValue(parts[0]!)
      if (typeof q?.where === 'function')
        return (q.where(def.column, '=', value) ?? q) as ApiQuerySubjectLike
    }

    return q
  }

  private applyOperatorCondition(
    q: ApiQuerySubjectLike,
    column: string,
    op: FilterOperator,
    rawVal: unknown,
    delimiter: string,
  ): ApiQuerySubjectLike {
    if (op === 'in') {
      const values = splitDelimited(rawVal, delimiter).slice(0, this._maxInValues).map(coerceScalarValue)
      if (typeof q?.whereIn === 'function')
        return (q.whereIn(column, values) ?? q) as ApiQuerySubjectLike
      if (typeof q?.where === 'function')
        return (q.where(column, 'in', values) ?? q) as ApiQuerySubjectLike

      return q
    }

    if (op === 'nin') {
      const values = splitDelimited(rawVal, delimiter).slice(0, this._maxInValues).map(coerceScalarValue)
      if (typeof q?.whereNotIn === 'function')
        return (q.whereNotIn(column, values) ?? q) as ApiQuerySubjectLike
      if (typeof q?.where === 'function')
        return (q.where(column, 'not in', values) ?? q) as ApiQuerySubjectLike

      return q
    }

    if (op === 'like') {
      const pattern = String(Array.isArray(rawVal) ? rawVal[0] ?? '' : rawVal ?? '')
      const escaped = escapeSqlLikePattern(pattern)
      if (typeof q?.where === 'function')
        return (q.where(column, 'like', `%${escaped}%`) ?? q) as ApiQuerySubjectLike

      return q
    }

    const sqlOp = OPERATOR_TO_SQL[op]
    const scalar = coerceScalarValue(String(Array.isArray(rawVal) ? rawVal[0] ?? '' : rawVal ?? ''))
    if (typeof q?.where === 'function')
      return (q.where(column, sqlOp, scalar) ?? q) as ApiQuerySubjectLike

    return q
  }

  private applySorts(q: ApiQuerySubjectLike): ApiQuerySubjectLike {
    const requested = this.parsed.sorts

    if (requested.length === 0) {
      for (const s of this.defaultSorts) {
        const def = this.sortsMap.get(s.field)

        if (def?.kind === 'callback' && def.callback) {
          q = (def.callback(q as unknown as TQuery, s.direction === 'desc', def.name) ?? q) as unknown as ApiQuerySubjectLike
        }
        else if (typeof q?.orderBy === 'function') {
          q = (q.orderBy(def?.column ?? s.field, s.direction) ?? q) as ApiQuerySubjectLike
        }
      }

      return q
    }

    const disallowed = requested.map(s => s.field).filter(field => !this.sortsMap.has(field))
    if (disallowed.length > 0 && this._strict) {
      throw new InvalidQueryError('sort', disallowed, [...this.sortsMap.keys()])
    }

    for (const s of requested) {
      const def = this.sortsMap.get(s.field)
      if (!def)
        continue

      if (def.kind === 'callback' && def.callback) {
        q = (def.callback(q as unknown as TQuery, s.direction === 'desc', def.name) ?? q) as unknown as ApiQuerySubjectLike
      }
      else if (typeof q?.orderBy === 'function') {
        q = (q.orderBy(def.column, s.direction) ?? q) as ApiQuerySubjectLike
      }
    }

    return q
  }

  private applyIncludes(q: ApiQuerySubjectLike): ApiQuerySubjectLike {
    const requested = this.parsed.includes
    if (requested.length === 0)
      return q

    const disallowed = requested.filter(inc => !this.includesMap.has(inc))
    if (disallowed.length > 0 && this._strict) {
      throw new InvalidQueryError('include', disallowed, [...this.includesMap.keys()])
    }

    const relationsToLoad: string[] = []

    for (const name of requested) {
      const def = this.includesMap.get(name)
      if (!def)
        continue

      if (def.kind === 'callback' && def.callback) {
        q = (def.callback(q as unknown as TQuery, def.name) ?? q) as unknown as ApiQuerySubjectLike
      }
      else {
        relationsToLoad.push(def.relation)
      }
    }

    if (relationsToLoad.length > 0 && typeof q?.with === 'function') {
      q = (q.with(relationsToLoad) ?? q) as ApiQuerySubjectLike
    }

    return q
  }

  private applyFields(q: ApiQuerySubjectLike): ApiQuerySubjectLike {
    const requestedEntries = Object.entries(this.parsed.fields)
    if (requestedEntries.length === 0)
      return q

    const allowedCols: string[] = []
    const disallowedCols: string[] = []
    const allAllowedList: string[] = []

    if (this.allowedFieldsConfig instanceof Set) {
      allAllowedList.push(...this.allowedFieldsConfig)

      for (const [resource, cols] of requestedEntries) {
        for (const col of cols) {
          const qualified = resource !== '*' ? `${resource}.${col}` : col

          if (this.allowedFieldsConfig.has(col) || this.allowedFieldsConfig.has(qualified)) {
            allowedCols.push(col)
          }
          else {
            disallowedCols.push(qualified)
          }
        }
      }
    }
    else if (this.allowedFieldsConfig instanceof Map) {
      for (const [res, set] of this.allowedFieldsConfig) {
        for (const col of set)
          allAllowedList.push(`${res}.${col}`)
      }

      for (const [resource, cols] of requestedEntries) {
        const resSet = this.allowedFieldsConfig.get(resource)

        for (const col of cols) {
          if (resSet?.has(col)) {
            allowedCols.push(col)
          }
          else {
            disallowedCols.push(resource !== '*' ? `${resource}.${col}` : col)
          }
        }
      }
    }
    else {
      for (const [resource, cols] of requestedEntries) {
        for (const col of cols)
          disallowedCols.push(resource !== '*' ? `${resource}.${col}` : col)
      }
    }

    if (disallowedCols.length > 0 && this._strict) {
      throw new InvalidQueryError('fields', disallowedCols, allAllowedList)
    }

    if (allowedCols.length > 0 && typeof q?.select === 'function') {
      q = (q.select(allowedCols) ?? q) as ApiQuerySubjectLike
    }

    return q
  }

  /** Execute the built query and return all matching records. */
  async get(): Promise<TResult[]> {
    const q = this.toQuery() as unknown as ApiQuerySubjectLike
    if (typeof q?.get === 'function')
      return await q.get() as TResult[]
    if (typeof q?.execute === 'function')
      return await q.execute() as TResult[]

    throw new Error('[ApiQueryBuilder] Underlying query builder does not implement get() or execute().')
  }

  /** Execute the built query and return the first matching record (or `null`). */
  async first(): Promise<TResult | null> {
    const q = this.toQuery() as unknown as ApiQuerySubjectLike
    if (typeof q?.first === 'function')
      return await q.first() as TResult | null

    const rows = await this.get()
    return rows[0] ?? null
  }

  /** Execute the built query using offset pagination (`?page=1&per_page=15`). */
  async paginate(perPage?: number, page?: number): Promise<Paginator<TResult>> {
    const q = this.toQuery() as unknown as ApiQuerySubjectLike
    const rawPerPage = perPage ?? this.parsed.perPage ?? 15
    const resolvedPerPage = Math.max(1, Math.min(this._maxPerPage, Math.floor(rawPerPage)))
    const resolvedPage = Math.max(1, Math.floor(page ?? this.parsed.page ?? 1))
    if (typeof q?.paginate === 'function')
      return await q.paginate({ limit: resolvedPerPage, page: resolvedPage, perPage: resolvedPerPage }) as Paginator<TResult>

    throw new Error('[ApiQueryBuilder] Underlying query builder does not implement paginate().')
  }

  /** Execute the built query using cursor pagination (`?cursor=...&per_page=15`). */
  async cursorPaginate(perPage?: number, cursor?: string, options?: Record<string, unknown>): Promise<CursorPaginator<TResult>> {
    const q = this.toQuery() as unknown as ApiQuerySubjectLike
    const rawPerPage = perPage ?? this.parsed.perPage ?? 15
    const resolvedPerPage = Math.max(1, Math.min(this._maxPerPage, Math.floor(rawPerPage)))
    const resolvedCursor = cursor ?? this.parsed.cursor

    if (typeof q?.cursorPaginate === 'function') {
      return await q.cursorPaginate({
        ...options,
        limit: resolvedPerPage,
        perPage: resolvedPerPage,
        ...(resolvedCursor ? { cursor: resolvedCursor } : {}),
      }) as CursorPaginator<TResult>
    }

    throw new Error('[ApiQueryBuilder] Underlying query builder does not implement cursorPaginate().')
  }
}

export interface ApiQueryOpenApiParameter {
  name: string
  in: 'query'
  required: boolean
  description: string
  schema: SchemaObject
}

export interface ApiQueryOpenApiSpec {
  filters?: readonly (string | AllowedFilterDefinition)[]
  sorts?: readonly (string | AllowedSortDefinition)[]
  includes?: readonly (string | AllowedIncludeDefinition)[]
  fields?: readonly string[] | Record<string, readonly string[]>
  pagination?: 'offset' | 'cursor' | 'simple'
}

/**
 * Generate OpenAPI 3.1 query parameter definitions describing an endpoint's
 * allowed `ApiQueryBuilder` filters, sorts, includes, sparse fieldsets, and
 * pagination controls.
 */
export function apiQueryOpenApiParameters(spec: ApiQueryOpenApiSpec): ApiQueryOpenApiParameter[] {
  const params: ApiQueryOpenApiParameter[] = []

  if (spec.filters) {
    for (const raw of spec.filters) {
      const def = typeof raw === 'string' ? AllowedFilter.exact(raw) : raw

      if (def.kind === 'operator') {
        const ops = def.operators ?? ALL_OPERATORS

        for (const op of ops) {
          params.push({
            name: `filter[${def.name}][${op}]`,
            in: 'query',
            required: false,
            description: def.description ?? `Filter "${def.name}" using operator "${op}".`,
            schema: { type: 'string' },
          })
        }
      }
      else {
        params.push({
          name: `filter[${def.name}]`,
          in: 'query',
          required: false,
          description: def.description ?? (
            def.kind === 'partial'
              ? `Partial substring match on "${def.name}".`
              : def.kind === 'exact'
                ? `Exact match on "${def.name}" (comma-separated for multiple values).`
                : `Filter by "${def.name}".`
          ),
          schema: { type: 'string' },
        })
      }
    }
  }

  if (spec.sorts && spec.sorts.length > 0) {
    const sortNames = spec.sorts.map(s => (typeof s === 'string' ? s : s.name))
    params.push({
      name: 'sort',
      in: 'query',
      required: false,
      description: `Comma-separated sort fields (prefix with "-" for descending). Allowed: ${sortNames.join(', ')}.`,
      schema: { type: 'string' },
    })
  }

  if (spec.includes && spec.includes.length > 0) {
    const includeNames = spec.includes.map(i => (typeof i === 'string' ? i : i.name))
    params.push({
      name: 'include',
      in: 'query',
      required: false,
      description: `Comma-separated relationships to eager load. Allowed: ${includeNames.join(', ')}.`,
      schema: { type: 'string' },
    })
  }

  if (spec.fields) {
    if (Array.isArray(spec.fields)) {
      if (spec.fields.length > 0) {
        params.push({
          name: 'fields',
          in: 'query',
          required: false,
          description: `Comma-separated sparse fieldset columns. Allowed: ${spec.fields.join(', ')}.`,
          schema: { type: 'string' },
        })
      }
    }
    else {
      for (const [resource, cols] of Object.entries(spec.fields)) {
        if (cols.length > 0) {
          params.push({
            name: `fields[${resource}]`,
            in: 'query',
            required: false,
            description: `Comma-separated fields for "${resource}". Allowed: ${cols.join(', ')}.`,
            schema: { type: 'string' },
          })
        }
      }
    }
  }

  if (spec.pagination === 'offset' || spec.pagination === 'simple') {
    params.push(
      {
        name: 'page',
        in: 'query',
        required: false,
        description: 'Page number (1-indexed).',
        schema: { type: 'integer', minimum: 1 },
      },
      {
        name: 'per_page',
        in: 'query',
        required: false,
        description: 'Maximum number of items per page.',
        schema: { type: 'integer', minimum: 1 },
      },
    )
  }
  else if (spec.pagination === 'cursor') {
    params.push(
      {
        name: 'cursor',
        in: 'query',
        required: false,
        description: 'Opaque pagination cursor returned by the previous response.',
        schema: { type: 'string' },
      },
      {
        name: 'per_page',
        in: 'query',
        required: false,
        description: 'Maximum number of items per page.',
        schema: { type: 'integer', minimum: 1 },
      },
    )
  }

  return params
}
