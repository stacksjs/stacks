/**
 * Database Search Engine Driver
 *
 * Zero-dependency SQL-backed search driver (Scout's `database` engine).
 * Runs tokenized case-insensitive `LIKE` matching, parameterized filters,
 * sorting, and pagination directly against the application's SQL database
 * without requiring Meilisearch, Typesense, Algolia, or OpenSearch.
 */

import type {
  CreateIndexOptions,
  SearchAlias,
  SearchCuration,
  SearchEngineDriver,
  SearchEngineHealth,
  SearchEngineMetrics,
  SearchEngineMultiSearchOptions,
  SearchEngineMultiSearchQuery,
  SearchEngineMultiSearchResponse,
  SearchEngineSearchParams,
  SearchEngineSearchResponse,
  SearchFilter,
  SearchHit,
  SearchImportOptions,
  SearchImportResult,
  SearchImportSource,
  SearchKey,
  SearchKeyInfo,
  SearchKeyOptions,
  SearchPreset,
} from '@stacksjs/types'
import type {
  Dictionary,
  EnqueuedTask,
  Faceting,
  Index,
  IndexesResults,
  IndexOptions,
  PaginationSettings,
  Settings,
  Synonyms,
  TypoTolerance,
} from 'meilisearch'
import { db, getDatabaseDialect } from '@stacksjs/database/runtime'
import { getDatabase, toDialectPlaceholders } from '@stacksjs/query-builder'
import { assertSafeField, isObjectFilter, resolveSearchParams, sortToList } from '../params'
import { unsupportedFeature } from '../errors'

const SAFE_SQL_IDENT = /^[a-z_][a-z0-9_]*$/i
const SENSITIVE_COLUMN_RE = /(?:^|_)(?:password|passwd|secret|token|private_key|api_key|two_factor_recovery_codes|salt)(?:$|_)/i
const MAX_SEARCH_TOKENS = 16
const MAX_SEARCH_COLUMNS = 32
const indexSettings = new Map<string, Settings>()

function isSensitiveColumn(name: string): boolean {
  return SENSITIVE_COLUMN_RE.test(name)
}

function stripSensitiveRowColumns(row: Record<string, unknown>, explicitDisplayed?: Set<string>): Record<string, unknown> {
  let hasSensitive = false

  for (const key of Object.keys(row)) {
    if (isSensitiveColumn(key) && !explicitDisplayed?.has(key)) {
      hasSensitive = true
      break
    }
  }

  if (!hasSensitive) return row

  const cleaned: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(row)) {
    if (isSensitiveColumn(key) && !explicitDisplayed?.has(key))
      continue

    cleaned[key] = value
  }

  return cleaned
}

const tableAliases = new Map<string, string>()
const presets = new Map<string, SearchPreset>()
let taskCounter = 0

function assertSafeIdent(name: string, context: string): void {
  if (!SAFE_SQL_IDENT.test(name))
    throw new Error(`[search/database] Refusing unsafe SQL identifier ${JSON.stringify(name)} (${context})`)
}

/**
 * Quote a validated SQL identifier according to the active SQL dialect so
 * reserved words like `order`, `group`, `user`, or `key` never cause syntax errors.
 */
export function quoteDatabaseSearchIdent(ident: string, dialect: string = getDatabaseDialect()): string {
  assertSafeIdent(ident, 'identifier')
  if (dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess')
    return `\`${ident.replace(/`/g, '``')}\``

  return `"${ident.replace(/"/g, '""')}"`
}

/**
 * Render a dialect-safe text cast expression (`CAST(\`col\` AS CHAR)` on MySQL-family
 * dialects vs `CAST("col" AS TEXT)` on SQLite/PostgreSQL).
 */
export function castAsTextExpr(column: string, dialect: string = getDatabaseDialect()): string {
  const quoted = quoteDatabaseSearchIdent(column, dialect)
  const targetType = dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess' ? 'CHAR' : 'TEXT'
  return `CAST(${quoted} AS ${targetType})`
}

function nextTask(indexUid: string, type = 'documentAdditionOrUpdate'): EnqueuedTask {
  return {
    taskUid: ++taskCounter,
    indexUid,
    status: 'succeeded',
    type: type as EnqueuedTask['type'],
    enqueuedAt: new Date().toISOString(),
  }
}

/** What a model with `useSearch` says about its index (`@stacksjs/orm` records it). */
interface SearchSource {
  table: string
  /** Columns the model's search document may carry; empty for all but `hidden`. */
  fields: string[]
  hidden: string[]
  /** Soft-deleted rows are not part of the index. */
  excludesTrashed: boolean
}

function searchSource(index: string): SearchSource | undefined {
  const sources = (globalThis as unknown as Record<symbol, Map<string, SearchSource> | undefined>)[Symbol.for('stacks.search.sources')]
  // An alias points at a table; that table's own model says what may be shown.
  return sources?.get(index) ?? sources?.get(tableAliases.get(index) ?? index)
}

/** The spelling the table uses: models declare `createdAt`, tables have `created_at`. */
function toColumn(field: string): string {
  return field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

/** The columns a result may show, or `null` when no model describes the index. */
async function visibleColumns(source: SearchSource | undefined, table: string): Promise<string[] | null> {
  if (!source)
    return null

  const hidden = new Set(source.hidden)
  const declared = new Set(['id', ...source.fields])
  const columns = await introspectNonSensitiveColumns(table)
  return columns.filter(column => !hidden.has(column) && (source.fields.length === 0 || declared.has(column)))
}

function resolveTable(index: string): string {
  const name = tableAliases.get(index) ?? searchSource(index)?.table ?? index
  assertSafeIdent(name, 'table')
  return name
}

function getSettingsState(index: string): Settings {
  let state = indexSettings.get(index)

  if (!state) {
    state = {}
    indexSettings.set(index, state)
  }

  return state
}

async function runSql(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const dialect = getDatabaseDialect()

  if (dialect === 'sqlite') {
    let sqliteDb: ReturnType<typeof getDatabase> | undefined

    try {
      sqliteDb = getDatabase()
    }
    catch {
      // Direct ORM sqlite handle unavailable — fall through to db.unsafe
    }

    if (sqliteDb && typeof sqliteDb.query === 'function')
      return sqliteDb.query(sql).all(...(params as Parameters<ReturnType<typeof sqliteDb.query>['all']>)) as Record<string, unknown>[]
  }

  const adapted = toDialectPlaceholders(sql, dialect as 'sqlite' | 'postgres' | 'mysql')
  const raw = await db.unsafe(adapted, params).execute()
  if (Array.isArray(raw)) return raw as Record<string, unknown>[]
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rows?: unknown[] }).rows))
    return (raw as { rows: Record<string, unknown>[] }).rows

  return []
}

const COLUMN_CACHE_TTL_MS = 60_000
const introspectedColumnsCache = new Map<string, { columns: string[], fetchedAt: number }>()
const introspectedAllColumnsCache = new Map<string, { columns: string[], fetchedAt: number }>()

/** Clear cached schema-introspected text columns (useful in tests or after migrations). */
export function clearDatabaseSearchColumnCache(): void {
  introspectedColumnsCache.clear()
  introspectedAllColumnsCache.clear()
}

// The information_schema queries name their column: MySQL 8 labels an unaliased
// one in upper case, whatever case it was asked for in.
async function introspectNonSensitiveColumns(table: string): Promise<string[]> {
  const dialect = getDatabaseDialect()
  const cacheKey = `${dialect}:${table}`
  const now = Date.now()
  const cached = introspectedAllColumnsCache.get(cacheKey)
  if (cached && (now - cached.fetchedAt) < COLUMN_CACHE_TTL_MS)
    return cached.columns

  try {
    let cols: string[]

    if (dialect === 'sqlite') {
      const rows = await runSql(`PRAGMA table_info(${quoteDatabaseSearchIdent(table, 'sqlite')})`)
      cols = [...new Set(rows.map(r => String(r.name)).filter(name => !isSensitiveColumn(name) && SAFE_SQL_IDENT.test(name)))]
    }
    else if (dialect === 'postgres') {
      const rows = await runSql(
        `SELECT DISTINCT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?`,
        [table],
      )
      cols = [...new Set(rows.map(r => String(r.name)).filter(name => !isSensitiveColumn(name) && SAFE_SQL_IDENT.test(name)))]
    }
    else {
      const rows = await runSql(
        `SELECT DISTINCT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?`,
        [table],
      )
      cols = [...new Set(rows.map(r => String(r.name)).filter(name => !isSensitiveColumn(name) && SAFE_SQL_IDENT.test(name)))]
    }

    if (cols.length > 0)
      introspectedAllColumnsCache.set(cacheKey, { columns: cols, fetchedAt: now })
    return cols
  }
  catch {
    return []
  }
}

async function introspectTextColumns(table: string): Promise<string[]> {
  const dialect = getDatabaseDialect()
  const cacheKey = `${dialect}:${table}`
  const now = Date.now()
  const cached = introspectedColumnsCache.get(cacheKey)
  if (cached && (now - cached.fetchedAt) < COLUMN_CACHE_TTL_MS)
    return cached.columns

  try {
    let cols: string[]

    if (dialect === 'sqlite') {
      const rows = await runSql(`PRAGMA table_info(${quoteDatabaseSearchIdent(table, 'sqlite')})`)
      const textCols = rows
        .filter((r) => {
          const type = String(r.type ?? '').toUpperCase()
          return type === '' || type.includes('TEXT') || type.includes('CHAR') || type.includes('CLOB')
        })
        .map(r => String(r.name))
        .filter(name => !isSensitiveColumn(name) && SAFE_SQL_IDENT.test(name))
      cols = textCols.length > 0
        ? [...new Set(textCols)]
        : [...new Set(rows.map(r => String(r.name)).filter(name => !isSensitiveColumn(name) && SAFE_SQL_IDENT.test(name)))]
    }
    else if (dialect === 'postgres') {
      const rows = await runSql(
        `SELECT DISTINCT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND data_type IN ('text', 'character varying', 'character')`,
        [table],
      )
      cols = [...new Set(rows.map(r => String(r.name)).filter(name => !isSensitiveColumn(name) && SAFE_SQL_IDENT.test(name)))]
    }
    else {
      const rows = await runSql(
        `SELECT DISTINCT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND data_type IN ('varchar', 'text', 'char', 'mediumtext', 'longtext')`,
        [table],
      )
      cols = [...new Set(rows.map(r => String(r.name)).filter(name => !isSensitiveColumn(name) && SAFE_SQL_IDENT.test(name)))]
    }

    if (cols.length > 0)
      introspectedColumnsCache.set(cacheKey, { columns: cols, fetchedAt: now })
    return cols
  }
  catch {
    return []
  }
}

type FilterToken =
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'lbracket' }
  | { type: 'rbracket' }
  | { type: 'comma' }
  | { type: 'op', value: string }
  | { type: 'string', value: string }
  | { type: 'word', value: string }

function tokenizeFilter(input: string): FilterToken[] {
  const tokens: FilterToken[] = []
  let i = 0
  const len = input.length

  while (i < len) {
    const ch = input[i]!

    if (/\s/.test(ch)) {
      i++
      continue
    }

    if (ch === '(') { tokens.push({ type: 'lparen' }); i++; continue }
    if (ch === ')') { tokens.push({ type: 'rparen' }); i++; continue }
    if (ch === '[') { tokens.push({ type: 'lbracket' }); i++; continue }
    if (ch === ']') { tokens.push({ type: 'rbracket' }); i++; continue }
    if (ch === ',') { tokens.push({ type: 'comma' }); i++; continue }

    // Quoted string literals ('...' or "...")
    if (ch === '\'' || ch === '"') {
      const quote = ch
      i++
      let val = ''
      let closed = false

      while (i < len) {
        const c = input[i]!

        if (c === '\\' && i + 1 < len) {
          val += input[i + 1]!
          i += 2
          continue
        }

        if (c === quote) {
          if (i + 1 < len && input[i + 1] === quote) {
            val += quote
            i += 2
            continue
          }

          i++
          closed = true
          break
        }

        val += c
        i++
      }

      if (!closed)
        throw new Error(`[search-engine/database] Unterminated quoted string in filter expression: ${input}`)

      tokens.push({ type: 'string', value: val })
      continue
    }

    // Two-character operators
    const two = input.slice(i, i + 2)

    if (two === ':=' || two === '!=' || two === '<>' || two === '>=' || two === '<=' || two === '&&') {
      tokens.push({ type: 'op', value: two })
      i += 2
      continue
    }

    // Single-character operators
    if (ch === '=' || ch === '>' || ch === '<' || ch === ':') {
      tokens.push({ type: 'op', value: ch })
      i++
      continue
    }

    // Bare word / identifier / number
    let word = ''

    while (i < len && !/[\s()[\],=<>!:'"&]/.test(input[i]!)) {
      word += input[i]!
      i++
    }

    if (!word)
      throw new Error(`[search-engine/database] Unexpected character '${ch}' in filter expression: ${input}`)

    tokens.push({ type: 'word', value: word })
  }

  return tokens
}

function bindBoolean(value: boolean, dialect: string): boolean | number {
  return dialect === 'postgres' ? value : (value ? 1 : 0)
}

function convertBareWordLiteral(word: string): unknown {
  const lower = word.toLowerCase()
  if (lower === 'true') return true
  if (lower === 'false') return false
  if (lower === 'null') return null

  const num = Number(word)
  if (word !== '' && Number.isFinite(num)) return num

  return word
}

function buildFilterSql(
  filter: SearchFilter | undefined,
  params: unknown[],
  dialect: string = getDatabaseDialect(),
  allowedFields?: Set<string>,
  source?: SearchSource,
): string | null {
  if (filter == null) return null

  const pushClause = (declared: string, op: string, value: unknown): string => {
    const field = source ? toColumn(declared) : declared

    if (field === '__soft_deleted') {
      const isDeleted = value === true || value === 1 || value === 'true' || value === '1'
      const deletedAtCol = quoteDatabaseSearchIdent('deleted_at', dialect)
      return isDeleted ? `${deletedAtCol} IS NOT NULL` : `${deletedAtCol} IS NULL`
    }

    assertSafeField('database', field)
    assertSafeIdent(field, 'filter column')
    if (source?.hidden.includes(field))
      throw new Error(`[search/database] Refusing filter on hidden column "${field}"`)
    if (allowedFields && !allowedFields.has(field) && !allowedFields.has(declared))
      throw new Error(`[search/database] Field "${field}" is not filterable`)
    if (!allowedFields && isSensitiveColumn(field))
      throw new Error(`[search/database] Refusing filter on sensitive column "${field}"`)

    const col = quoteDatabaseSearchIdent(field, dialect)

    if (value === null) {
      return op === '=' ? `${col} IS NULL` : `${col} IS NOT NULL`
    }

    if (Array.isArray(value)) {
      if (value.length === 0) return op === 'NOT IN' ? '1 = 1' : '1 = 0'

      const placeholders = value.map(() => '?').join(', ')
      for (const v of value)
        params.push(typeof v === 'boolean' ? bindBoolean(v, dialect) : v)
      return `${col} ${op === 'NOT IN' ? 'NOT IN' : 'IN'} (${placeholders})`
    }

    params.push(typeof value === 'boolean' ? bindBoolean(value, dialect) : value)
    return `${col} ${op} ?`
  }

  const parseStringExpr = (expr: string): string | null => {
    const trimmed = expr.trim()
    if (!trimmed) return null

    const tokens = tokenizeFilter(trimmed)
    if (tokens.length === 0) return null

    let pos = 0
    const peek = (): FilterToken | undefined => tokens[pos]
    const consume = (): FilterToken => {
      const tok = tokens[pos]
      if (!tok)
        throw new Error(`[search-engine/database] Unexpected end of filter expression: ${expr}`)

      pos++
      return tok
    }
    const isKeyword = (tok: FilterToken | undefined, kw: string): boolean =>
      tok?.type === 'word' && tok.value.toUpperCase() === kw

    const parseLiteral = (): unknown => {
      const tok = consume()
      if (tok.type === 'string') return tok.value
      if (tok.type === 'word') return convertBareWordLiteral(tok.value)

      throw new Error(`[search-engine/database] Expected literal value in filter expression: ${expr}`)
    }

    const parseOr = (): string => {
      let left = parseAnd()

      while (isKeyword(peek(), 'OR')) {
        consume()
        const right = parseAnd()
        left = `(${left} OR ${right})`
      }

      return left
    }

    const parseAnd = (): string => {
      let left = parseNot()

      while (isKeyword(peek(), 'AND') || (peek()?.type === 'op' && (peek() as { value: string }).value === '&&')) {
        consume()
        const right = parseNot()
        left = `(${left} AND ${right})`
      }

      return left
    }

    const parseNot = (): string => {
      if (isKeyword(peek(), 'NOT')) {
        consume()
        const inner = parseNot()
        return `(NOT (${inner}))`
      }

      return parsePrimary()
    }

    const parsePrimary = (): string => {
      const tok = peek()
      if (!tok)
        throw new Error(`[search-engine/database] Unexpected end of filter expression: ${expr}`)

      if (tok.type === 'lparen') {
        consume()
        const inner = parseOr()
        const closing = peek()
        if (!closing || closing.type !== 'rparen')
          throw new Error(`[search-engine/database] Unbalanced parentheses in filter expression: ${expr}`)

        consume()
        return `(${inner})`
      }

      if (tok.type !== 'word')
        throw new Error(`[search-engine/database] Expected field name in filter expression: ${expr}`)

      const field = consume() as { type: 'word', value: string }

      // `field IS [NOT] NULL`
      if (isKeyword(peek(), 'IS')) {
        consume()
        let negated = false

        if (isKeyword(peek(), 'NOT')) {
          consume()
          negated = true
        }

        if (!isKeyword(peek(), 'NULL'))
          throw new Error(`[search-engine/database] Expected NULL after IS in filter expression: ${expr}`)

        consume()
        return pushClause(field.value, negated ? '!=' : '=', null)
      }

      // `field [NOT] IN [a, b, c]`
      let negatedIn = false

      if (isKeyword(peek(), 'NOT')) {
        consume()
        negatedIn = true
        if (!isKeyword(peek(), 'IN'))
          throw new Error(`[search-engine/database] Expected IN after NOT in filter expression: ${expr}`)
      }

      if (isKeyword(peek(), 'IN')) {
        consume()
        const openBracket = peek()
        if (!openBracket || (openBracket.type !== 'lbracket' && openBracket.type !== 'lparen'))
          throw new Error(`[search-engine/database] Expected '[' or '(' after IN in filter expression: ${expr}`)

        const closeType = openBracket.type === 'lbracket' ? 'rbracket' : 'rparen'
        consume()
        const items: unknown[] = []

        if (peek()?.type !== closeType) {
          items.push(parseLiteral())

          while (peek()?.type === 'comma') {
            consume()
            items.push(parseLiteral())
          }
        }

        if (peek()?.type !== closeType)
          throw new Error(`[search-engine/database] Unterminated IN list in filter expression: ${expr}`)

        consume()
        return pushClause(field.value, negatedIn ? 'NOT IN' : 'IN', items)
      }

      const opTok = peek()
      if (!opTok || opTok.type !== 'op' || opTok.value === '&&')
        throw new Error(`[search-engine/database] Expected comparison operator after '${field.value}' in filter expression: ${expr}`)

      consume()
      const sqlOp = opTok.value === ':=' || opTok.value === ':' ? '=' : opTok.value
      const value = parseLiteral()
      return pushClause(field.value, sqlOp, value)
    }

    const sql = parseOr()
    if (pos < tokens.length)
      throw new Error(`[search-engine/database] Unexpected trailing token in filter expression: ${expr}`)

    return sql
  }

  if (typeof filter === 'string')
    return parseStringExpr(filter)

  if (Array.isArray(filter)) {
    const clauses: string[] = []

    for (const entry of filter) {
      if (Array.isArray(entry)) {
        const sub = entry.map(parseStringExpr).filter((x): x is string => Boolean(x))
        if (sub.length > 0) clauses.push(`(${sub.join(' OR ')})`)
      }
      else {
        const parsed = parseStringExpr(entry)
        if (parsed) clauses.push(parsed)
      }
    }

    return clauses.length > 0 ? clauses.join(' AND ') : null
  }

  if (isObjectFilter(filter)) {
    const clauses: string[] = []

    for (const [field, value] of Object.entries(filter)) {
      clauses.push(pushClause(field, '=', value))
    }

    return clauses.length > 0 ? clauses.join(' AND ') : null
  }

  return null
}

/** Exported for unit testing and SQL filter generation diagnostics. */
export function buildDatabaseFilterSql(
  filter: SearchFilter | undefined,
  dialect: string = getDatabaseDialect(),
): { sql: string | null, params: unknown[] } {
  const params: unknown[] = []
  const sql = buildFilterSql(filter, params, dialect)
  return { sql, params }
}

function escapeLike(token: string): string {
  // Use '!' as the LIKE ESCAPE character so SQLite, PostgreSQL, and MySQL all
  // interpret ESCAPE '!' identically without MySQL backslash-literal syntax errors.
  return token.replace(/[!%_]/g, ch => `!${ch}`)
}

export function configureDatabaseSearch(options: { tableAliases?: Record<string, string> }): void {
  if (options.tableAliases) {
    for (const [index, table] of Object.entries(options.tableAliases)) {
      assertSafeIdent(table, 'table alias')
      tableAliases.set(index, table)
    }
  }
}

const databaseDriver: SearchEngineDriver = {
  capabilities: {
    aliases: true,
    curation: false,
    presets: true,
    streamingImport: false,
    keys: { manage: false, scoped: false },
    multiSearch: { union: false, isolatedErrors: true },
    geo: { radius: false, box: false, sort: false, precision: false },
  },

  client: () => ({ db, indexSettings, tableAliases }) as unknown as ReturnType<SearchEngineDriver['client']>,
  resetClient: () => {
    indexSettings.clear()
    tableAliases.clear()
    presets.clear()
    taskCounter = 0
  },

  async search<T extends object = Record<string, unknown>>(index: string, rawParams?: SearchEngineSearchParams): Promise<SearchEngineSearchResponse<T>> {
    const started = performance.now()
    const presetName = typeof rawParams?.preset === 'string' ? rawParams.preset : undefined
    const presetParams = presetName ? presets.get(presetName)?.params : undefined
    const params: SearchEngineSearchParams = { ...(presetParams ?? {}), ...(rawParams ?? {}) }
    const resolved = resolveSearchParams(params)
    if (resolved.geo)
      unsupportedFeature('database', 'Geo search')

    const dialect = getDatabaseDialect()
    const table = resolveTable(index)
    const quotedTable = quoteDatabaseSearchIdent(table, dialect)
    const settings = indexSettings.get(index)
    const source = searchSource(index)
    const visible = await visibleColumns(source, table)
    const whereClauses: string[] = []
    if (source?.excludesTrashed)
      whereClauses.push(`${quoteDatabaseSearchIdent('deleted_at', dialect)} IS NULL`)
    const sqlParams: unknown[] = []

    const configuredSearchable = Array.isArray(settings?.searchableAttributes) && settings.searchableAttributes.length > 0 && !settings.searchableAttributes.includes('*')
      ? new Set(settings.searchableAttributes.filter(c => SAFE_SQL_IDENT.test(c)))
      : undefined
    const configuredFilterable = Array.isArray(settings?.filterableAttributes) && settings.filterableAttributes.length > 0
      ? new Set(settings.filterableAttributes.filter((c): c is string => typeof c === 'string' && SAFE_SQL_IDENT.test(c)))
      : undefined
    const configuredSortable = Array.isArray(settings?.sortableAttributes) && settings.sortableAttributes.length > 0
      ? new Set(settings.sortableAttributes.filter(c => SAFE_SQL_IDENT.test(c)))
      : undefined

    // Not lowercased here: the database folds both sides below. JS folds
    // non-ASCII ('É' to 'é') where SQLite's LOWER() does not, so a search for
    // 'Émile' used to miss a row holding exactly 'Émile'.
    const tokens = resolved.query.trim().split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_TOKENS)
    if (tokens.length > 0) {
      let columns: string[] = []
      const rawQueryBy = params.query_by ?? params.queryBy

      if (typeof rawQueryBy === 'string' && rawQueryBy.trim()) {
        columns = rawQueryBy.split(',').map(s => s.trim()).filter(Boolean)
      }
      else if (Array.isArray(rawQueryBy) && rawQueryBy.length > 0) {
        columns = rawQueryBy.map(String).filter(Boolean)
      }
      else if (configuredSearchable) {
        columns = [...configuredSearchable]
      }
      else {
        columns = await introspectTextColumns(table)
      }

      if (visible) {
        // The names a model declares, as columns. One with no column of its own
        // (a denormalized relation path) cannot be matched in this table.
        const searchable = new Set([...visible, ...(source?.fields ?? [])])
        const existing = new Set(await introspectNonSensitiveColumns(table))
        columns = columns.map(toColumn).filter(col => searchable.has(col) && existing.has(col) && !source!.hidden.includes(col))
      }

      const validColumns = columns
        .filter((col) => {
          if (!SAFE_SQL_IDENT.test(col)) return false
          if (configuredSearchable) return visible ? [...configuredSearchable].some(name => toColumn(name) === col) : configuredSearchable.has(col)

          return !isSensitiveColumn(col)
        })
        .slice(0, MAX_SEARCH_COLUMNS)

      if (validColumns.length === 0 && visible) {
        // Nothing to look in is no match, not every row.
        whereClauses.push('1 = 0')
      }

      if (validColumns.length > 0) {
        const textType = dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess' ? 'CHAR' : 'TEXT'

        for (const token of tokens) {
          const pattern = `%${escapeLike(token)}%`
          const orParts = validColumns.map((col) => {
            sqlParams.push(pattern)
            return `LOWER(${castAsTextExpr(col, dialect)}) LIKE LOWER(CAST(? AS ${textType})) ESCAPE '!'`
          })
          whereClauses.push(`(${orParts.join(' OR ')})`)
        }
      }
    }

    const filterSql = buildFilterSql(resolved.filter, sqlParams, dialect, configuredFilterable, source)
    if (filterSql) whereClauses.push(`(${filterSql})`)

    const whereSql = whereClauses.length > 0 ? ` WHERE ${whereClauses.join(' AND ')}` : ''

    const sortList = sortToList('database', resolved.sort)
      .flatMap(rule => rule.split(',').map(s => s.trim()).filter(Boolean))
    const orderParts: string[] = []
    for (const rule of sortList) {
      const [declared, dir] = rule.split(':').map(s => s.trim())
      if (!declared) continue

      const col = source ? toColumn(declared) : declared
      assertSafeIdent(col, 'sort column')
      if (source?.hidden.includes(col))
        throw new Error(`[search/database] Refusing sort on hidden column "${col}"`)
      if (configuredSortable && !configuredSortable.has(col) && !configuredSortable.has(declared))
        throw new Error(`[search/database] Field "${col}" is not sortable`)
      if (!configuredSortable && isSensitiveColumn(col))
        throw new Error(`[search/database] Refusing sort on sensitive column "${col}"`)

      orderParts.push(`${quoteDatabaseSearchIdent(col, dialect)} ${dir?.toLowerCase() === 'desc' ? 'DESC' : 'ASC'}`)
    }
    const orderSql = orderParts.length > 0 ? ` ORDER BY ${orderParts.join(', ')}` : ''

    const displayed = settings?.displayedAttributes
    let explicitDisplayed: Set<string> | undefined
    let selectSql = '*'
    if (Array.isArray(displayed) && displayed.length > 0 && !displayed.includes('*')) {
      const safeCols = displayed
        .map(c => visible ? toColumn(c) : c)
        .filter(c => SAFE_SQL_IDENT.test(c) && (!visible || visible.includes(c)))

      if (safeCols.length > 0) {
        if (!safeCols.includes('id')) safeCols.unshift('id')
        explicitDisplayed = new Set(safeCols)
        selectSql = safeCols.map(c => quoteDatabaseSearchIdent(c, dialect)).join(', ')
      }
    }
    if (selectSql === '*') {
      const safeTableCols = visible ?? await introspectNonSensitiveColumns(table)
      if (safeTableCols.length > 0)
        selectSql = safeTableCols.map(c => quoteDatabaseSearchIdent(c, dialect)).join(', ')
    }

    const countRows = await runSql(`SELECT COUNT(*) AS __total FROM ${quotedTable}${whereSql}`, [...sqlParams])
    const total = Number(countRows[0]?.__total ?? 0)

    const limitSql = ` LIMIT ${resolved.limit} OFFSET ${resolved.offset}`
    const rows = (await runSql(`SELECT ${selectSql} FROM ${quotedTable}${whereSql}${orderSql}${limitSql}`, [...sqlParams]))
      .map(row => stripSensitiveRowColumns(row, explicitDisplayed))

    return {
      hits: rows as Array<SearchHit<T>>,
      query: resolved.query,
      processingTimeMs: Math.round(performance.now() - started),
      limit: resolved.limit,
      offset: resolved.offset,
      estimatedTotalHits: total,
    }
  },

  async multiSearch(
    searches: SearchEngineMultiSearchQuery[],
    common?: SearchEngineSearchParams,
    _options?: SearchEngineMultiSearchOptions,
  ): Promise<SearchEngineMultiSearchResponse> {
    const results = await Promise.all(
      searches.map(async (entry) => {
        const { index, ...own } = entry

        try {
          const res = await databaseDriver.search(index, { ...(common ?? {}), ...own })
          return { ...res, index }
        }
        catch (err) {
          return { index, error: { message: err instanceof Error ? err.message : String(err) } }
        }
      }),
    )
    return { results }
  },

  async health(): Promise<SearchEngineHealth> {
    try {
      await runSql('SELECT 1 AS ok')
      return { ok: true, detail: 'database' }
    }
    catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) }
    }
  },

  async metrics(): Promise<SearchEngineMetrics> {
    return { indexes: [...indexSettings.keys()].map(name => ({ name, documents: 0 })), raw: { driver: 'database' } }
  },

  async upsertAlias(alias: string, index: string): Promise<SearchAlias> {
    assertSafeIdent(index, 'alias target table')
    tableAliases.set(alias, index)
    return { alias, index }
  },
  async getAlias(alias: string): Promise<SearchAlias | null> {
    const target = tableAliases.get(alias)
    return target ? { alias, index: target } : null
  },
  async listAliases(): Promise<SearchAlias[]> {
    return [...tableAliases.entries()].map(([alias, index]) => ({ alias, index }))
  },
  async deleteAlias(alias: string): Promise<void> {
    tableAliases.delete(alias)
  },

  createSearchKey: async (_options: SearchKeyOptions): Promise<SearchKey> => unsupportedFeature('database', 'Search keys'),
  createScopedSearchKey: async () => unsupportedFeature('database', 'Scoped search keys'),
  listSearchKeys: async (): Promise<SearchKeyInfo[]> => unsupportedFeature('database', 'Search keys'),
  revokeSearchKey: async () => unsupportedFeature('database', 'Search keys'),

  createIndex(name: string, options?: CreateIndexOptions): EnqueuedTask {
    const state = getSettingsState(name)
    if (options?.settings) Object.assign(state, options.settings)
    return nextTask(name, 'indexCreation')
  },
  async getIndex(name: string): Promise<Index<Record<string, unknown>>> {
    return { uid: name, primaryKey: 'id' } as unknown as Index<Record<string, unknown>>
  },
  updateIndex(name: string, _options: IndexOptions): EnqueuedTask {
    return nextTask(name, 'indexUpdate')
  },
  deleteIndex(name: string): EnqueuedTask {
    indexSettings.delete(name)
    return nextTask(name, 'indexDeletion')
  },
  listAllIndexes(): IndexesResults<Index[]> {
    const results = [...indexSettings.keys()].map(uid => ({ uid, primaryKey: 'id' })) as unknown as Index[]
    return { results, offset: 0, limit: results.length || 20, total: results.length } as IndexesResults<Index[]>
  },
  listAllIndices(): IndexesResults<Index[]> {
    return databaseDriver.listAllIndexes() as IndexesResults<Index[]>
  },

  // In the database search driver, the SQL table IS the index — document mutations
  // are already persisted by the ORM/DB, so index sync hooks are clean no-ops.
  addDocument: async (indexName: string) => nextTask(indexName),
  addDocuments: async (indexName: string) => nextTask(indexName),
  updateDocument: async (indexName: string) => nextTask(indexName),
  updateDocuments: async (indexName: string) => nextTask(indexName),
  importDocuments: async (_indexName: string, _source: SearchImportSource, _options?: SearchImportOptions): Promise<SearchImportResult> =>
    unsupportedFeature('database', 'Streaming import'),

  async getDocument<T extends object = Record<string, unknown>>(indexName: string, id: number | string): Promise<T> {
    const dialect = getDatabaseDialect()
    const table = resolveTable(indexName)
    const source = searchSource(indexName)
    const columns = await visibleColumns(source, table) ?? await introspectNonSensitiveColumns(table)
    const selectSql = columns.length > 0 ? columns.map(c => quoteDatabaseSearchIdent(c, dialect)).join(', ') : '*'
    const liveSql = source?.excludesTrashed ? ` AND ${quoteDatabaseSearchIdent('deleted_at', dialect)} IS NULL` : ''
    const rows = await runSql(
      `SELECT ${selectSql} FROM ${quoteDatabaseSearchIdent(table, dialect)} WHERE ${quoteDatabaseSearchIdent('id', dialect)} = ?${liveSql} LIMIT 1`,
      [id],
    )
    if (!rows[0])
      throw new Error(`[search/database] Document "${String(id)}" not found in "${table}"`)
    return stripSensitiveRowColumns(rows[0]) as T
  },

  deleteDocument: async (indexName: string) => nextTask(indexName, 'documentDeletion'),
  deleteDocuments: async (indexName: string) => nextTask(indexName, 'documentDeletion'),
  deleteAllDocuments: async (indexName: string) => nextTask(indexName, 'documentDeletion'),

  async getFilterableAttributes(index: string): Promise<string[]> {
    const list = getSettingsState(index).filterableAttributes ?? []
    return list.filter((x): x is string => typeof x === 'string')
  },
  async updateFilterableAttributes(index: string, attrs: string[] | null): Promise<EnqueuedTask> {
    getSettingsState(index).filterableAttributes = attrs ?? []
    return nextTask(index, 'settingsUpdate')
  },
  async resetFilterableAttributes(index: string): Promise<EnqueuedTask> {
    getSettingsState(index).filterableAttributes = []
    return nextTask(index, 'settingsUpdate')
  },

  async getSearchableAttributes(index: string): Promise<string[]> {
    return getSettingsState(index).searchableAttributes ?? ['*']
  },
  async updateSearchableAttributes(index: string, attrs: string[] | null): Promise<EnqueuedTask> {
    getSettingsState(index).searchableAttributes = attrs ?? ['*']
    return nextTask(index, 'settingsUpdate')
  },
  async resetSearchableAttributes(index: string): Promise<EnqueuedTask> {
    getSettingsState(index).searchableAttributes = ['*']
    return nextTask(index, 'settingsUpdate')
  },

  async getSortableAttributes(index: string): Promise<string[]> {
    return getSettingsState(index).sortableAttributes ?? []
  },
  async updateSortableAttributes(index: string, attrs: string[] | null): Promise<EnqueuedTask> {
    getSettingsState(index).sortableAttributes = attrs ?? []
    return nextTask(index, 'settingsUpdate')
  },
  async resetSortableAttributes(index: string): Promise<EnqueuedTask> {
    getSettingsState(index).sortableAttributes = []
    return nextTask(index, 'settingsUpdate')
  },

  async getDisplayedAttributes(index: string): Promise<string[]> {
    return getSettingsState(index).displayedAttributes ?? ['*']
  },
  async updateDisplayedAttributes(index: string, attrs: string[] | null): Promise<EnqueuedTask> {
    getSettingsState(index).displayedAttributes = attrs ?? ['*']
    return nextTask(index, 'settingsUpdate')
  },
  async resetDisplayedAttributes(index: string): Promise<EnqueuedTask> {
    getSettingsState(index).displayedAttributes = ['*']
    return nextTask(index, 'settingsUpdate')
  },

  async getSettings(index: string): Promise<Settings> {
    return { ...getSettingsState(index) }
  },
  async updateSettings(index: string, settings: Settings): Promise<EnqueuedTask> {
    Object.assign(getSettingsState(index), settings)
    return nextTask(index, 'settingsUpdate')
  },
  async resetSettings(index: string): Promise<EnqueuedTask> {
    indexSettings.set(index, {})
    return nextTask(index, 'settingsUpdate')
  },

  async getPagination(index: string): Promise<PaginationSettings> {
    return getSettingsState(index).pagination ?? { maxTotalHits: 1000 }
  },
  async updatePagination(index: string, pagination: PaginationSettings): Promise<EnqueuedTask> {
    getSettingsState(index).pagination = pagination
    return nextTask(index, 'settingsUpdate')
  },
  async resetPagination(index: string): Promise<EnqueuedTask> {
    delete getSettingsState(index).pagination
    return nextTask(index, 'settingsUpdate')
  },

  async getSynonyms(index: string): Promise<Synonyms> {
    return getSettingsState(index).synonyms ?? {}
  },
  async updateSynonyms(index: string, synonyms: Synonyms): Promise<EnqueuedTask> {
    getSettingsState(index).synonyms = synonyms
    return nextTask(index, 'settingsUpdate')
  },
  async resetSynonyms(index: string): Promise<EnqueuedTask> {
    getSettingsState(index).synonyms = {}
    return nextTask(index, 'settingsUpdate')
  },

  listCurations: async (): Promise<SearchCuration[]> => unsupportedFeature('database', 'Curation'),
  upsertCuration: async (): Promise<SearchCuration> => unsupportedFeature('database', 'Curation'),
  deleteCuration: async () => unsupportedFeature('database', 'Curation'),

  async upsertPreset(name: string, params: SearchEngineSearchParams): Promise<SearchPreset> {
    const preset: SearchPreset = { name, params }
    presets.set(name, preset)
    return preset
  },
  async getPreset(name: string): Promise<SearchPreset | null> {
    return presets.get(name) ?? null
  },
  async listPresets(): Promise<SearchPreset[]> {
    return [...presets.values()]
  },
  async deletePreset(name: string): Promise<void> {
    presets.delete(name)
  },

  async getRankingRules(index: string): Promise<string[]> {
    return getSettingsState(index).rankingRules ?? []
  },
  async updateRankingRules(index: string, rules: string[] | null): Promise<EnqueuedTask> {
    getSettingsState(index).rankingRules = rules ?? []
    return nextTask(index, 'settingsUpdate')
  },
  async resetRankingRules(index: string): Promise<EnqueuedTask> {
    getSettingsState(index).rankingRules = []
    return nextTask(index, 'settingsUpdate')
  },

  async getDistinctAttribute(index: string): Promise<string | null> {
    return getSettingsState(index).distinctAttribute ?? null
  },
  async updateDistinctAttribute(index: string, attr: string | null): Promise<EnqueuedTask> {
    getSettingsState(index).distinctAttribute = attr
    return nextTask(index, 'settingsUpdate')
  },
  async resetDistinctAttribute(index: string): Promise<EnqueuedTask> {
    getSettingsState(index).distinctAttribute = null
    return nextTask(index, 'settingsUpdate')
  },

  async getFaceting(index: string): Promise<Faceting> {
    return getSettingsState(index).faceting ?? { maxValuesPerFacet: 100 }
  },
  async updateFaceting(index: string, faceting: Faceting): Promise<EnqueuedTask> {
    getSettingsState(index).faceting = faceting
    return nextTask(index, 'settingsUpdate')
  },
  async resetFaceting(index: string): Promise<EnqueuedTask> {
    delete getSettingsState(index).faceting
    return nextTask(index, 'settingsUpdate')
  },

  async getTypoTolerance(index: string): Promise<TypoTolerance> {
    return getSettingsState(index).typoTolerance ?? { enabled: false }
  },
  async updateTypoTolerance(index: string, typoTolerance: TypoTolerance | null): Promise<EnqueuedTask> {
    getSettingsState(index).typoTolerance = typoTolerance ?? { enabled: false }
    return nextTask(index, 'settingsUpdate')
  },
  async resetTypoTolerance(index: string): Promise<EnqueuedTask> {
    delete getSettingsState(index).typoTolerance
    return nextTask(index, 'settingsUpdate')
  },

  async getDictionary(index: string): Promise<Dictionary> {
    return getSettingsState(index).dictionary ?? []
  },
  async updateDictionary(index: string, dictionary: Dictionary | null): Promise<EnqueuedTask> {
    getSettingsState(index).dictionary = dictionary ?? []
    return nextTask(index, 'settingsUpdate')
  },
  async resetDictionary(index: string): Promise<EnqueuedTask> {
    getSettingsState(index).dictionary = []
    return nextTask(index, 'settingsUpdate')
  },
}

export default databaseDriver
