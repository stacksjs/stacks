import type { SQLQueryBindings } from 'bun:sqlite'
import {
  db,
  getDatabaseDialect,
  hasBeforeQueryHooks,
  hasReadReplicas,
  isInTransaction,
  isPretending,
  markContextWrote,
  mutationCount,
  recordPretendedQuery,
  runBeforeQueryHooks,
  serializeSqliteWrite,
  shouldRouteCurrentReadToReplica,
  sqlDateTime,
} from '@stacksjs/database/runtime'
import {
  assertSafeIdentifier,
  assertSafeOperator,
  getDatabase,
  getModel,
  getModelRegistry,
  toDialectPlaceholders,
} from '@stacksjs/query-builder'
import { snakeCase } from '@stacksjs/strings'
import { resolveTenancyConfig, Tenancy } from './tenancy'

export interface OrmRelationEntryConfig {
  model?: string
  name?: string
  relationName?: string
  foreignKey?: string
  localKey?: string
  ownerKey?: string
  firstKey?: string
  secondKey?: string
  secondLocalKey?: string
  through?: string
  table?: string
  pivotTable?: string
  firstForeignKey?: string
  secondForeignKey?: string
  relatedKey?: string
  pivot?: {
    columns?: Record<string, unknown>
    timestamps?: boolean
  }
  morphName?: string
  morphType?: string
  morphValue?: string
  morphMap?: Record<string, string>
  typeColumn?: string
  idColumn?: string
  foreignPivotKey?: string
  relatedPivotKey?: string
  aggregate?: 'max' | 'min'
  column?: string
  where?: WithConstraint
  withDefault?: boolean | Record<string, unknown> | ((related: OrmInstanceLike, parent: OrmInstanceLike) => unknown)
}

export interface OrmRelationModelDef {
  readonly name?: string
  readonly table?: string
  readonly primaryKey?: string
  readonly traits?: {
    readonly useSoftDeletes?: unknown
    readonly softDeletable?: unknown
    readonly useTimestamps?: unknown
    readonly timestampable?: unknown
  }
  readonly attributes?: Record<string, unknown>
  readonly touches?: readonly string[]
  readonly belongsTo?: unknown
  readonly hasMany?: unknown
  readonly hasOne?: unknown
  readonly belongsToMany?: unknown
  readonly hasManyThrough?: unknown
  readonly hasOneThrough?: unknown
  readonly morphMany?: unknown
  readonly morphOne?: unknown
  readonly morphTo?: unknown
  readonly morphToMany?: unknown
  readonly morphedByMany?: unknown
  readonly hasOneOfMany?: unknown
  readonly latestOfMany?: unknown
  readonly oldestOfMany?: unknown
}

export interface OrmInstanceLike {
  _attributes?: Record<string, unknown>
  _original?: Record<string, unknown> | null
  _relations?: Record<string, unknown>
  _definition?: OrmRelationModelDef
  _exists?: boolean
  setRelation?: (name: string, value: unknown) => void
  [key: string]: unknown
}

export interface OrmRelationQueryBuilder {
  where: (...args: unknown[]) => OrmRelationQueryBuilder
  orWhere: (...args: unknown[]) => OrmRelationQueryBuilder
  whereIn: (column: string, values: readonly unknown[]) => OrmRelationQueryBuilder
  whereNotIn: (column: string, values: readonly unknown[]) => OrmRelationQueryBuilder
  whereNull: (column: string) => OrmRelationQueryBuilder
  whereNotNull: (column: string) => OrmRelationQueryBuilder
  whereBetween: (column: string, range: readonly [unknown, unknown]) => OrmRelationQueryBuilder
  whereNotBetween: (column: string, range: readonly [unknown, unknown]) => OrmRelationQueryBuilder
  whereLike: (column: string, pattern: string) => OrmRelationQueryBuilder
  whereRaw: (sql: string, params?: unknown[]) => OrmRelationQueryBuilder
  whereColumn: (first: string, operator: string, second?: string) => OrmRelationQueryBuilder
  whereHas: (relation: string, callback?: WithConstraint | string | number, operator?: string | number, count?: number) => OrmRelationQueryBuilder
  whereDoesntHave: (relation: string, callback?: WithConstraint) => OrmRelationQueryBuilder
  orWhereHas: (relation: string, callback?: WithConstraint | string | number, operator?: string | number, count?: number) => OrmRelationQueryBuilder
  orWhereDoesntHave: (relation: string, callback?: WithConstraint) => OrmRelationQueryBuilder
  has: (relation: string, operator?: string | number, count?: number) => OrmRelationQueryBuilder
  doesntHave: (relation: string) => OrmRelationQueryBuilder
  when: (condition: unknown, callback: (query: OrmRelationQueryBuilder) => OrmRelationQueryBuilder | void) => OrmRelationQueryBuilder
  orderBy: (column: string, direction?: 'asc' | 'desc') => OrmRelationQueryBuilder
  orderByAsc: (column: string) => OrmRelationQueryBuilder
  orderByDesc: (column: string) => OrmRelationQueryBuilder
  latest: (column?: string) => OrmRelationQueryBuilder
  oldest: (column?: string) => OrmRelationQueryBuilder
  inRandomOrder: () => OrmRelationQueryBuilder
  groupBy: (...columns: string[]) => OrmRelationQueryBuilder
  having: (...args: unknown[]) => OrmRelationQueryBuilder
  select: (...columns: unknown[]) => OrmRelationQueryBuilder
  distinct: (...columns: string[]) => OrmRelationQueryBuilder
  limit: (count: number) => OrmRelationQueryBuilder
  take: (count: number) => OrmRelationQueryBuilder
  offset: (count: number) => OrmRelationQueryBuilder
  skip: (count: number) => OrmRelationQueryBuilder
  with: (...relations: WithInput[]) => OrmRelationQueryBuilder
  withCount: (...relations: unknown[]) => OrmRelationQueryBuilder
  withSum: (relation: string | Record<string, WithConstraint | undefined>, column: string) => OrmRelationQueryBuilder
  withAvg: (relation: string | Record<string, WithConstraint | undefined>, column: string) => OrmRelationQueryBuilder
  withMin: (relation: string | Record<string, WithConstraint | undefined>, column: string) => OrmRelationQueryBuilder
  withMax: (relation: string | Record<string, WithConstraint | undefined>, column: string) => OrmRelationQueryBuilder
  withExists: (...relations: unknown[]) => OrmRelationQueryBuilder
  withTrashed: () => OrmRelationQueryBuilder
  onlyTrashed: () => OrmRelationQueryBuilder
  withoutGlobalScope: (name: string) => OrmRelationQueryBuilder
  withoutGlobalScopes: (names?: readonly string[]) => OrmRelationQueryBuilder
  get: () => Promise<OrmInstanceLike[]> | OrmInstanceLike[]
  first: () => Promise<OrmInstanceLike | undefined> | OrmInstanceLike | undefined
  count: () => Promise<number> | number
  toSql?: () => { sql: string, params: unknown[] }
  [key: string]: unknown
}

export interface OrmRegisteredModel {
  getDefinition?: () => OrmRelationModelDef
  definition?: OrmRelationModelDef
  _definition?: OrmRelationModelDef
  query: () => OrmRelationQueryBuilder
  make?: (attrs: Record<string, unknown>) => OrmInstanceLike
  find?: (id: unknown) => Promise<OrmInstanceLike | null | undefined>
}

function resolveRegisteredModelByTable(tableName: string): OrmRelationModelDef | undefined {
  const registry = getModelRegistry() as unknown as Map<string, OrmRegisteredModel> | Record<string, OrmRegisteredModel> | undefined
  if (!registry) return undefined

  const entries = registry instanceof Map ? registry.values() : Object.values(registry)

  for (const model of entries) {
    const def = typeof model?.getDefinition === 'function' ? model.getDefinition() : model?._definition
    if (def?.table === tableName) return def
  }

  return undefined
}

function throughTableScopeClauses(
  throughTable: string,
  tableAliasSql: string,
  dialect: ReturnType<typeof getDatabaseDialect>,
): { clauses: string[], params: unknown[] } {
  const clauses: string[] = []
  const params: unknown[] = []
  const throughDef = resolveRegisteredModelByTable(throughTable)
  if (!throughDef) return { clauses, params }
  const q = (ident: string) => quoteSqlIdent(ident, dialect)
  if (throughDef.traits?.useSoftDeletes || throughDef.traits?.softDeletable) {
    clauses.push(`${tableAliasSql}.${q('deleted_at')} IS NULL`)
  }
  const tenancyCfg = resolveTenancyConfig(throughDef.traits as Record<string, unknown> | undefined)
  if (tenancyCfg && !Tenancy.isSuspended()) {
    const tenantId = Tenancy.current()

    if (tenantId !== null) {
      assertSafeIdentifier(tenancyCfg.column, { context: 'through tenancy column' })
      clauses.push(`${tableAliasSql}.${q(tenancyCfg.column)} = ?`)
      params.push(tenantId)
    }
  }
  return { clauses, params }
}

// =============================================================================
// Global Morph Map
// =============================================================================

const MORPH_MAP_KEY = Symbol.for('stacks.orm.morphMap')
const MORPH_MAP_ENFORCED_KEY = Symbol.for('stacks.orm.morphMapEnforced')

/**
 * Thrown when `enforceMorphMap()` is active and a polymorphic read or write
 * encounters a model name or type string with no registered morph-map alias.
 */
export class MorphMapViolationError extends Error {
  readonly modelOrType: string
  readonly operation: 'read' | 'write' | 'resolve'

  constructor(modelOrType: string, operation: 'read' | 'write' | 'resolve' = 'resolve') {
    super(
      `[ORM] No morph map alias registered for '${modelOrType}' while strict morph map enforcement is active (${operation}). Register an explicit alias via enforceMorphMap() or registerMorphMap().`,
    )
    this.name = 'MorphMapViolationError'
    this.modelOrType = modelOrType
    this.operation = operation
  }
}

function morphMapStore(): Map<string, string> {
  const host = globalThis as unknown as Record<symbol, Map<string, string> | undefined>
  return host[MORPH_MAP_KEY] ??= new Map<string, string>()
}

/** Whether strict morph map enforcement is currently enabled. */
export function isMorphMapEnforced(): boolean {
  const host = globalThis as unknown as Record<symbol, boolean | undefined>
  return host[MORPH_MAP_ENFORCED_KEY] === true
}

function setMorphMapEnforced(enforced: boolean): void {
  const host = globalThis as unknown as Record<symbol, boolean | undefined>
  host[MORPH_MAP_ENFORCED_KEY] = enforced
}

/** Register short aliases for polymorphic `*_type` columns (e.g. `{ post: 'Post', video: 'Video' }`). Non-enforcing for backwards compatibility. */
export function registerMorphMap(map: Record<string, string>): void {
  const store = morphMapStore()

  for (const [alias, modelName] of Object.entries(map)) {
    store.set(alias, modelName)
  }
}

/**
 * Enable strict morph map enforcement and register `map` aliases.
 * Once enforced, any polymorphic read or write involving an unmapped model name
 * or unmapped `*_type` value throws {@link MorphMapViolationError} instead of
 * silently leaking internal class/table names.
 */
export function enforceMorphMap(map?: Record<string, string>): void {
  if (map)
    registerMorphMap(map)
  setMorphMapEnforced(true)
}

/** Return the current morph map as a plain object. */
export function getMorphMap(): Record<string, string> {
  return Object.fromEntries(morphMapStore().entries())
}

/** Clear all registered morph-map aliases and disable strict enforcement. */
export function clearMorphMap(): void {
  morphMapStore().clear()
  setMorphMapEnforced(false)
}

/** Test helper alias for {@link clearMorphMap}. */
export function resetMorphMap(): void {
  clearMorphMap()
}

function findAliasesForModel(
  modelName: string,
  tableName?: string,
  snakeName?: string,
  localMorphMap?: Record<string, string>,
): string[] {
  const candidates = new Set(
    [modelName, tableName, snakeName]
      .filter((v): v is string => Boolean(v))
      .map(v => v.toLowerCase()),
  )
  const aliases: string[] = []
  const scan = (entries: Iterable<[string, string]>) => {
    for (const [alias, mappedModel] of entries) {
      if (
        mappedModel === modelName
        || candidates.has(mappedModel.toLowerCase())
        || candidates.has(snakeCase(mappedModel).toLowerCase())
      ) {
        if (!aliases.includes(alias))
          aliases.push(alias)
      }
    }
  }
  if (localMorphMap)
    scan(Object.entries(localMorphMap))
  scan(morphMapStore().entries())
  return aliases
}

/**
 * Resolve the persisted `*_type` alias to write for a model.
 * Throws {@link MorphMapViolationError} when strict enforcement is active
 * and no alias exists for `modelName`.
 */
export function resolveMorphAlias(
  modelName: string,
  localMorphMap?: Record<string, string>,
): string {
  const aliases = findAliasesForModel(modelName, undefined, snakeCase(modelName), localMorphMap)
  if (aliases.length > 0)
    return aliases[0]!
  if (isMorphMapEnforced())
    throw new MorphMapViolationError(modelName, 'write')

  return modelName
}

function resolveMorphTypeValues(
  modelName: string,
  tableName?: string,
  snakeName?: string,
  explicitType?: string,
  localMorphMap?: Record<string, string>,
): string[] {
  if (explicitType) {
    if (isMorphMapEnforced()) {
      const knownInLocal = Boolean(localMorphMap && Object.hasOwn(localMorphMap, explicitType))
      const knownInGlobal = morphMapStore().has(explicitType)
      if (!knownInLocal && !knownInGlobal)
        throw new MorphMapViolationError(explicitType, 'read')
    }

    return [explicitType]
  }

  const aliases = findAliasesForModel(modelName, tableName, snakeName, localMorphMap)

  if (isMorphMapEnforced()) {
    if (aliases.length === 0)
      throw new MorphMapViolationError(modelName || tableName || 'unknown', 'read')

    return aliases
  }

  return [...new Set([...aliases, modelName, tableName, snakeName].filter((v): v is string => Boolean(v)))]
}

function resolveMorphTargetModel(
  typeVal: string,
  localMorphMap?: Record<string, string>,
  operation: 'read' | 'write' = 'read',
): OrmRegisteredModel | undefined {
  if (!typeVal) return undefined

  const localMapped = localMorphMap && Object.hasOwn(localMorphMap, typeVal) ? localMorphMap[typeVal] : undefined
  const globalMapped = morphMapStore().get(typeVal)
  const mapped = localMapped ?? globalMapped
  if (isMorphMapEnforced() && !mapped)
    throw new MorphMapViolationError(typeVal, operation)

  return resolveRegisteredModel(mapped ?? typeVal, localMorphMap)
}

// =============================================================================
// Low-level ORM SQL execution (transaction- and replica-aware)
// =============================================================================

export type OrmReadMode = 'auto' | 'primary' | 'replica'

function normalizeRows(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) return raw as Record<string, unknown>[]
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rows?: unknown[] }).rows))
    return (raw as { rows: Record<string, unknown>[] }).rows

  return []
}

/**
 * Quote a validated SQL identifier safely for the active dialect:
 * backticks on MySQL-family dialects (`mysql`, `singlestore`, `vitess`),
 * double quotes on SQLite and PostgreSQL.
 */
export function quoteSqlIdent(ident: string, dialect: string = getDatabaseDialect()): string {
  assertSafeIdentifier(ident, { context: 'SQL identifier' })
  if (dialect === 'mysql' || dialect === 'singlestore' || dialect === 'vitess')
    return `\`${ident.replace(/`/g, '``')}\``

  return `"${ident.replace(/"/g, '""')}"`
}

const SQL_NON_COLUMN_KEYWORDS = new Set([
  'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'TRUE', 'FALSE', 'LIKE', 'ILIKE',
  'BETWEEN', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'EXISTS', 'SELECT',
  'FROM', 'WHERE', 'AS', 'CAST', 'GLOB', 'REGEXP', 'MATCH',
])

const COMPARISON_LOOKAHEAD = /^\s*(?:=|!=|<>|<=|>=|<|>|(?:NOT\s+)?(?:IN|LIKE|ILIKE|BETWEEN)\b|IS\b)/i

/**
 * Qualify bare (and singly-quoted/unqualified) column references inside a SQL
 * WHERE fragment with `alias.` while leaving string literals (`'...'`),
 * already-qualified references (`t.col`, `"t"."col"`), SQL keywords, and
 * function calls untouched.
 */
export function qualifySqlWhereColumns(
  whereSql: string,
  alias: string,
  dialect: string = getDatabaseDialect(),
): string {
  const len = whereSql.length
  let out = ''
  let i = 0
  let prevNonSpace = ''

  const peekNextNonSpace = (start: number): string => {
    let j = start
    while (j < len && /\s/.test(whereSql[j]!)) j++
    return j < len ? whereSql[j]! : ''
  }

  while (i < len) {
    const ch = whereSql[i]!

    // Single-quoted string literal: copy verbatim
    if (ch === '\'') {
      let j = i + 1

      while (j < len) {
        if (whereSql[j] === '\\' && dialect === 'mysql' && j + 1 < len) {
          j += 2
          continue
        }

        if (whereSql[j] === '\'') {
          if (whereSql[j + 1] === '\'') {
            j += 2
            continue
          }

          j++
          break
        }

        j++
      }

      out += whereSql.slice(i, j)
      prevNonSpace = '\''
      i = j
      continue
    }

    // Quoted identifier ("..." or `...`)
    if (ch === '"' || ch === '`') {
      const quoteChar = ch
      let j = i + 1

      while (j < len) {
        if (whereSql[j] === quoteChar) {
          if (whereSql[j + 1] === quoteChar) {
            j += 2
            continue
          }

          j++
          break
        }

        j++
      }

      const token = whereSql.slice(i, j)
      const nextNonSpace = peekNextNonSpace(j)
      const rest = whereSql.slice(j)

      if (prevNonSpace !== '.' && nextNonSpace !== '.' && nextNonSpace !== '(' && COMPARISON_LOOKAHEAD.test(rest)) {
        out += `${quoteSqlIdent(alias, dialect)}.${token}`
      }
      else {
        out += token
      }

      prevNonSpace = quoteChar
      i = j
      continue
    }

    // Bare identifier / keyword
    if (/[a-z_]/i.test(ch)) {
      let j = i + 1
      while (j < len && /[a-z0-9_]/i.test(whereSql[j]!)) j++
      const word = whereSql.slice(i, j)
      const upper = word.toUpperCase()
      const nextNonSpace = peekNextNonSpace(j)
      const rest = whereSql.slice(j)

      if (
        !SQL_NON_COLUMN_KEYWORDS.has(upper)
        && prevNonSpace !== '.'
        && nextNonSpace !== '.'
        && nextNonSpace !== '('
        && COMPARISON_LOOKAHEAD.test(rest)
      ) {
        out += `${quoteSqlIdent(alias, dialect)}.${quoteSqlIdent(word, dialect)}`
      }
      else {
        out += word
      }

      prevNonSpace = word[word.length - 1] ?? ''
      i = j
      continue
    }

    out += ch
    if (!/\s/.test(ch)) prevNonSpace = ch
    i++
  }

  return out
}

const MAX_IN_CHUNK_SIZE = 400

function chunkIds<T>(items: T[], size = MAX_IN_CHUNK_SIZE): T[][] {
  if (items.length <= size) return items.length === 0 ? [] : [items]

  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size)
    chunks.push(items.slice(i, i + size))
  return chunks
}

async function runChunkedWhereInQuery(
  model: OrmRegisteredModel,
  column: string,
  ids: unknown[],
  applyExtra?: WithConstraint,
): Promise<OrmInstanceLike[]> {
  const chunks = chunkIds(ids)
  if (chunks.length === 0) return []

  if (chunks.length === 1) {
    return await runModelQuery(model, (q) => {
      const qb = q.whereIn(column, chunks[0]!)
      return applyExtra ? ((applyExtra(qb) as OrmRelationQueryBuilder | undefined) ?? qb) : qb
    })
  }

  const allRows: OrmInstanceLike[] = []

  for (const chunk of chunks) {
    const rows = await runModelQuery(model, (q) => {
      const qb = q.whereIn(column, chunk)
      return applyExtra ? ((applyExtra(qb) as OrmRelationQueryBuilder | undefined) ?? qb) : qb
    })
    allRows.push(...rows)
  }

  return allRows
}

interface LinkTable {
  table: string
  parentColumn: string
  relatedColumn: string
  /** More conditions on the link table, starting with ` AND `. */
  where?: string
  params?: unknown[]
}

/**
 * Load the rows related to `parentIds` through a table between them, grouped by
 * parent in the order the constraint sorts them.
 *
 * Parents are loaded a chunk at a time, and everything one chunk is related to
 * comes back from one query: a sort only holds within a query, so splitting a
 * parent's related ids over several would order each part and not the whole.
 * More ids than fit in an `IN` list are matched by a subquery on the table.
 */
async function loadThroughLinks(
  targetModel: OrmRegisteredModel,
  targetPk: string,
  matchColumn: string,
  link: LinkTable,
  parentIds: unknown[],
  constraint?: WithConstraint,
): Promise<{ byParent: Map<string, OrmInstanceLike[]>, rows: OrmInstanceLike[] }> {
  const dialect = getDatabaseDialect()
  const q = (ident: string) => quoteSqlIdent(ident, dialect)
  const parentColumn = q(link.parentColumn)
  const relatedColumn = q(link.relatedColumn)
  const from = `FROM ${q(link.table)} WHERE ${parentColumn} IN`
  const byParent = new Map<string, OrmInstanceLike[]>()
  // A row related to parents in two chunks is one instance, not two.
  const loaded = new Map<string, OrmInstanceLike>()

  for (const idChunk of chunkIds(parentIds)) {
    const condition = `(${idChunk.map(() => '?').join(', ')})${link.where ?? ''}`
    const params = [...idChunk, ...(link.params ?? [])]
    const links = (await executeOrmSql(`SELECT ${parentColumn}, ${relatedColumn} ${from} ${condition}`, params))
      .filter(row => row[link.relatedColumn] != null)
    const relatedIds = [...new Set(links.map(row => row[link.relatedColumn]))]
    if (relatedIds.length === 0) continue

    const found = await runModelQuery(targetModel, (query) => {
      const matched = relatedIds.length <= MAX_IN_CHUNK_SIZE
        ? query.whereIn(matchColumn, relatedIds)
        : query.whereRaw(`${q(matchColumn)} IN (SELECT ${relatedColumn} ${from} ${condition})`, params)
      return constraint ? ((constraint(matched) as OrmRelationQueryBuilder | undefined) ?? matched) : matched
    })

    const rowsByKey = new Map<string, OrmInstanceLike[]>()
    const position = new Map<OrmInstanceLike, number>()

    for (const row of found) {
      const pk = String(getRawAttr(row, targetPk))
      const shared = loaded.get(pk) ?? row
      loaded.set(pk, shared)
      position.set(shared, position.size)
      const key = String(getRawAttr(row, matchColumn))
      const bucket = rowsByKey.get(key)
      if (bucket) bucket.push(shared)
      else rowsByKey.set(key, [shared])
    }

    const chunkByParent = new Map<string, OrmInstanceLike[]>()

    for (const row of links) {
      const related = rowsByKey.get(String(row[link.relatedColumn]))
      if (!related) continue

      const key = String(row[link.parentColumn])
      const list = chunkByParent.get(key)
      if (list) list.push(...related)
      else chunkByParent.set(key, [...related])
    }

    for (const [key, list] of chunkByParent) {
      // Left alone, the rows keep the order they were linked in.
      if (constraint)
        list.sort((a, b) => position.get(a)! - position.get(b)!)
      byParent.set(key, list)
    }
  }
  return { byParent, rows: [...loaded.values()] }
}

function comparePrimaryKeys(a: unknown, b: unknown): number {
  const aStr = String(a ?? '')
  const bStr = String(b ?? '')
  const aNum = aStr !== '' ? Number(a) : Number.NaN
  const bNum = bStr !== '' ? Number(b) : Number.NaN
  if (Number.isFinite(aNum) && Number.isFinite(bNum))
    return aNum - bNum

  return aStr < bStr ? -1 : aStr > bStr ? 1 : 0
}

export async function executeOrmSql(
  sql: string,
  params: unknown[] = [],
  options: { readMode?: OrmReadMode } = {},
): Promise<Record<string, unknown>[]> {
  if (isPretending()) {
    recordPretendedQuery(sql, params)
    return []
  }

  if (hasBeforeQueryHooks())
    await runBeforeQueryHooks()

  const dialect = getDatabaseDialect() as 'sqlite' | 'postgres' | 'mysql'
  const readMode = options.readMode ?? 'auto'

  if (isInTransaction()) {
    const adapted = toDialectPlaceholders(sql, dialect)
    return normalizeRows(await db.unsafe(adapted, params).execute())
  }

  if ((readMode === 'replica' && hasReadReplicas()) || (readMode === 'auto' && shouldRouteCurrentReadToReplica())) {
    const adapted = toDialectPlaceholders(sql, dialect)
    return normalizeRows(await db.read.unsafe(adapted, params).execute())
  }

  if (dialect === 'sqlite') {
    let sqliteDb: ReturnType<typeof getDatabase> | undefined

    try {
      sqliteDb = getDatabase()
    }
    catch {
      // Direct sqlite handle unavailable — fall through to db.unsafe
    }

    if (sqliteDb && typeof sqliteDb.query === 'function')
      return sqliteDb.query(sql).all(...(params as SQLQueryBindings[])) as Record<string, unknown>[]
  }

  const adapted = toDialectPlaceholders(sql, dialect)
  const target = readMode === 'primary' ? db.primary : db
  return normalizeRows(await target.unsafe(adapted, params).execute())
}

export interface BulkStatement {
  sql: string
  params: unknown[]
}

export async function executeBulkStatements(statements: BulkStatement[]): Promise<number> {
  const write = async () => {
    let affected = 0
    for (const { sql, params } of statements)
      affected += await executeOrmWrite(sql, params)
    return affected
  }
  // Splitting a single logical write at the parameter limit must preserve atomicity.
  if (statements.length < 2 || isPretending()) return write()
  if (isInTransaction()) return db.savepoint(write)
  // Use the same SQLite handle as executeOrmWrite. A separately configured
  // ORM can have its own in-memory database. Never yield inside its transaction.
  if (getDatabaseDialect() === 'sqlite') {
    if (hasBeforeQueryHooks()) {
      for (let i = 0; i < statements.length; i++) await runBeforeQueryHooks()
    }

    markContextWrote()
    return await serializeSqliteWrite(() => {
      const sqlite = getDatabase()
      if (sqlite && typeof sqlite.transaction === 'function') {
        return sqlite.transaction(() => {
          let count = 0
          for (const { sql, params } of statements)
            count += mutationCount((sqlite.run as (query: string, ...args: SQLQueryBindings[]) => unknown)(sql, ...(params as SQLQueryBindings[])))
          return count
        })()
      }

      return db.transaction(write)
    })
  }

  return db.transaction(write)
}

export async function executeOrmWrite(sql: string, params: unknown[] = []): Promise<number> {
  if (isPretending()) {
    recordPretendedQuery(sql, params)
    return 0
  }

  if (hasBeforeQueryHooks())
    await runBeforeQueryHooks()

  markContextWrote()
  const dialect = getDatabaseDialect() as 'sqlite' | 'postgres' | 'mysql'

  if (isInTransaction()) {
    const adapted = toDialectPlaceholders(sql, dialect)
    return mutationCount(await db.unsafe(adapted, params).execute())
  }

  if (dialect === 'sqlite') {
    return await serializeSqliteWrite(() => {
      let sqliteDb: ReturnType<typeof getDatabase> | undefined

      try {
        sqliteDb = getDatabase()
      }
      catch {
        // Direct sqlite handle unavailable - fall through to db.unsafe
      }

      if (sqliteDb && typeof sqliteDb.run === 'function') {
        const res = (sqliteDb.run as (query: string, ...args: SQLQueryBindings[]) => unknown)(sql, ...(params as SQLQueryBindings[]))
        return mutationCount(res)
      }

      const adapted = toDialectPlaceholders(sql, dialect)
      return Promise.resolve(db.unsafe(adapted, params).execute()).then(mutationCount)
    })
  }

  const adapted = toDialectPlaceholders(sql, dialect)
  return mutationCount(await db.unsafe(adapted, params).execute())
}

// =============================================================================
// Naming & Model Registry Helpers
// =============================================================================

function singularizeSimple(name: string): string {
  if (name.endsWith('ies') && name.length > 3)
    return `${name.slice(0, -3)}y`
  if (name.endsWith('ses') || name.endsWith('xes') || name.endsWith('zes') || name.endsWith('ches') || name.endsWith('shes'))
    return name.slice(0, -2)
  if (name.endsWith('s') && !name.endsWith('ss') && name.length > 1)
    return name.slice(0, -1)

  return name
}

function pluralizeSimple(name: string): string {
  if (name.endsWith('y') && !/[aeiou]y$/i.test(name))
    return `${name.slice(0, -1)}ies`
  if (/(?:s|x|z|ch|sh)$/i.test(name))
    return `${name}es`

  return `${name}s`
}

export function resolveRegisteredModel(nameOrAlias: string, localMorphMap?: Record<string, string>): OrmRegisteredModel | undefined {
  if (!nameOrAlias) return undefined

  const mapped = localMorphMap?.[nameOrAlias] ?? morphMapStore().get(nameOrAlias)
  const lookup = mapped ?? nameOrAlias

  const direct = getModel(lookup)
  if (direct) return direct as unknown as OrmRegisteredModel

  const registry = getModelRegistry()
  const lower = lookup.toLowerCase()
  const snake = snakeCase(lookup)
  const singular = singularizeSimple(snake)

  for (const [key, model] of Object.entries(registry)) {
    const candidate = model as unknown as OrmRegisteredModel
    const def = candidate?.getDefinition?.() ?? candidate?.definition ?? (candidate as unknown as OrmRelationModelDef)
    const modelName = String(def?.name ?? key)
    const table = String(def?.table ?? '')

    if (
      modelName === lookup
      || modelName.toLowerCase() === lower
      || snakeCase(modelName) === snake
      || snakeCase(modelName) === singular
      || table === lookup
      || table === snake
      || singularizeSimple(table) === singular
    ) {
      return candidate
    }
  }

  return undefined
}

function getDefinitionOf(model: OrmRegisteredModel | OrmRelationModelDef | undefined): OrmRelationModelDef | undefined {
  if (!model) return undefined

  const m = model as OrmRegisteredModel
  return m.getDefinition?.() ?? m.definition ?? (model as OrmRelationModelDef)
}

function modelHasSoftDeletes(def: OrmRelationModelDef | undefined): boolean {
  const traits = def?.traits
  return Boolean(traits?.useSoftDeletes || traits?.softDeletable)
}

// =============================================================================
// Relation Metadata Resolution
// =============================================================================

export type OrmRelationType =
  | 'hasMany'
  | 'hasOne'
  | 'belongsTo'
  | 'belongsToMany'
  | 'hasManyThrough'
  | 'hasOneThrough'
  | 'morphMany'
  | 'morphOne'
  | 'morphTo'
  | 'morphToMany'
  | 'morphedByMany'
  | 'hasOneOfMany'

export interface ResolvedOrmRelation {
  name: string
  type: OrmRelationType
  relatedModelName?: string
  relatedTable?: string
  relatedPrimaryKey?: string
  foreignKey: string
  localKey: string
  // belongsToMany / morphToMany / morphedByMany
  pivotTable?: string
  pivotFkParent?: string
  pivotFkRelated?: string
  pivotTimestamps?: boolean
  pivotWritableColumns?: readonly string[]
  // through
  throughModelName?: string
  throughTable?: string
  throughForeignKey?: string
  throughLocalKey?: string
  targetForeignKey?: string
  // morph
  morphTypeColumn?: string
  morphIdColumn?: string
  morphTypeValues?: string[]
  morphMap?: Record<string, string>
  // hasOneOfMany / latestOfMany / oldestOfMany
  ofManyAggregate?: 'max' | 'min'
  ofManyColumn?: string
  ofManyWhere?: WithConstraint
  // withDefault option on belongsTo / hasOne
  withDefault?: boolean | Record<string, unknown> | ((related: OrmInstanceLike, parent: OrmInstanceLike) => unknown)
}

function relationNameMatches(declaredKey: string, modelName: string | undefined, requested: string): boolean {
  if (declaredKey === requested) return true

  const reqSnake = snakeCase(requested)
  const keySnake = snakeCase(declaredKey)
  if (keySnake === reqSnake) return true

  if (modelName) {
    const modelSnake = snakeCase(modelName)
    if (requested === modelName || reqSnake === modelSnake || reqSnake === pluralizeSimple(modelSnake) || reqSnake === `${modelSnake}s`)
      return true
  }

  return false
}

type RawRelationEntry = string | OrmRelationEntryConfig

function asRelationEntryConfig(entry: RawRelationEntry): OrmRelationEntryConfig | undefined {
  return typeof entry === 'object' && entry !== null ? entry : undefined
}

export function resolveOrmRelation(definition: OrmRelationModelDef, relationName: string): ResolvedOrmRelation | null {
  const pk = definition.primaryKey || 'id'
  const parentSnake = snakeCase(definition.name || singularizeSimple(definition.table || 'model'))

  // 1. hasOneOfMany / latestOfMany / oldestOfMany
  for (const [kind, defaultAgg] of [
    ['hasOneOfMany', 'max'],
    ['latestOfMany', 'max'],
    ['oldestOfMany', 'min'],
  ] as const) {
    const bag = definition[kind]
    if (!bag || typeof bag !== 'object') continue

    for (const [key, entry] of Object.entries(bag as Record<string, RawRelationEntry>)) {
      const cfg = asRelationEntryConfig(entry)
      const modelName = typeof entry === 'string' ? entry : cfg?.model
      if (!relationNameMatches(key, undefined, relationName)) continue

      const relatedModel = modelName ? resolveRegisteredModel(modelName) : undefined
      const relDef = getDefinitionOf(relatedModel)
      const relatedTable = relDef?.table ?? pluralizeSimple(snakeCase(modelName || key))
      const relatedPk = relDef?.primaryKey ?? 'id'
      const fk = cfg?.foreignKey || `${parentSnake}_id`
      const localKey = cfg?.localKey || pk
      const aggregate: 'max' | 'min' = cfg?.aggregate || defaultAgg
      const column: string = cfg?.column || relatedPk
      const whereFn = typeof cfg?.where === 'function' ? cfg.where : undefined
      return {
        name: key,
        type: 'hasOneOfMany',
        relatedModelName: modelName,
        relatedTable,
        relatedPrimaryKey: relatedPk,
        foreignKey: fk,
        localKey,
        ofManyAggregate: aggregate,
        ofManyColumn: column,
        ofManyWhere: whereFn,
      }
    }
  }

  // 2. morphTo
  const morphTo = definition.morphTo

  if (morphTo) {
    const entries: Array<[string, RawRelationEntry]> = Array.isArray(morphTo)
      ? (morphTo as RawRelationEntry[]).map(item => typeof item === 'string' ? [item, {}] : [item.name ?? 'morphable', item])
      : typeof morphTo === 'object'
        ? Object.entries(morphTo as Record<string, RawRelationEntry>)
        : []

    for (const [key, entry] of entries) {
      if (!relationNameMatches(key, undefined, relationName)) continue

      const cfg = !Array.isArray(entry) ? asRelationEntryConfig(entry) : undefined
      const base = snakeCase(key)
      const typeCol = cfg?.typeColumn || `${base}_type`
      const idCol = cfg?.idColumn || `${base}_id`
      const morphMap = cfg?.morphMap
      return {
        name: key,
        type: 'morphTo',
        foreignKey: idCol,
        localKey: 'id',
        morphTypeColumn: typeCol,
        morphIdColumn: idCol,
        morphMap,
      }
    }
  }

  // 3. morphToMany
  const morphToMany = definition.morphToMany

  if (morphToMany) {
    const entries: Array<[string, RawRelationEntry]> = Array.isArray(morphToMany)
      ? (morphToMany as RawRelationEntry[]).map((item) => {
          const cfg = asRelationEntryConfig(item)
          const modelName = typeof item === 'string' ? item : cfg?.model
          const relName = cfg?.relationName || pluralizeSimple(snakeCase(modelName || ''))
          return [relName, item]
        })
      : typeof morphToMany === 'object'
        ? Object.entries(morphToMany as Record<string, RawRelationEntry>)
        : []

    for (const [key, entry] of entries) {
      const cfg = asRelationEntryConfig(entry)
      const modelName = typeof entry === 'string' ? entry : cfg?.model
      if (!relationNameMatches(key, modelName, relationName)) continue

      const relatedModel = modelName ? resolveRegisteredModel(modelName) : undefined
      const relDef = getDefinitionOf(relatedModel)
      const relatedTable = relDef?.table ?? pluralizeSimple(snakeCase(modelName || key))
      const relatedPk = relDef?.primaryKey ?? 'id'
      const relatedSnake = snakeCase(modelName || singularizeSimple(relatedTable))
      const morphName = cfg?.name || `${relatedSnake}able`
      const pivotTable = cfg?.table || pluralizeSimple(morphName)
      const morphTypeColumn = cfg?.morphType || `${morphName}_type`
      const pivotFkParent = cfg?.foreignPivotKey || `${morphName}_id`
      const pivotFkRelated = cfg?.relatedPivotKey || `${relatedSnake}_id`
      const explicitType = cfg?.morphValue
      const morphTypeValues = resolveMorphTypeValues(definition.name ?? '', definition.table, parentSnake, explicitType)
      return {
        name: key,
        type: 'morphToMany',
        relatedModelName: modelName,
        relatedTable,
        relatedPrimaryKey: relatedPk,
        foreignKey: pivotFkParent,
        localKey: pk,
        pivotTable,
        pivotFkParent,
        pivotFkRelated,
        morphTypeColumn,
        morphTypeValues,
      }
    }
  }

  // 4. morphedByMany
  const morphedByMany = definition.morphedByMany

  if (morphedByMany) {
    const entries: Array<[string, RawRelationEntry]> = Array.isArray(morphedByMany)
      ? (morphedByMany as RawRelationEntry[]).map((item) => {
          const cfg = asRelationEntryConfig(item)
          const modelName = typeof item === 'string' ? item : cfg?.model
          const relName = cfg?.relationName || pluralizeSimple(snakeCase(modelName || ''))
          return [relName, item]
        })
      : typeof morphedByMany === 'object'
        ? Object.entries(morphedByMany as Record<string, RawRelationEntry>)
        : []

    for (const [key, entry] of entries) {
      const cfg = asRelationEntryConfig(entry)
      const modelName = typeof entry === 'string' ? entry : cfg?.model
      if (!relationNameMatches(key, modelName, relationName)) continue

      const relatedModel = modelName ? resolveRegisteredModel(modelName) : undefined
      const relDef = getDefinitionOf(relatedModel)
      const relatedTable = relDef?.table ?? pluralizeSimple(snakeCase(modelName || key))
      const relatedPk = relDef?.primaryKey ?? 'id'
      const relatedSnake = snakeCase(modelName || singularizeSimple(relatedTable))
      const morphName = cfg?.name || `${parentSnake}able`
      const pivotTable = cfg?.table || pluralizeSimple(morphName)
      const morphTypeColumn = cfg?.morphType || `${morphName}_type`
      const pivotFkParent = cfg?.foreignPivotKey || `${parentSnake}_id`
      const pivotFkRelated = cfg?.relatedPivotKey || `${morphName}_id`
      const explicitType = cfg?.morphValue
      const morphTypeValues = resolveMorphTypeValues(relDef?.name ?? modelName ?? '', relatedTable, relatedSnake, explicitType)
      return {
        name: key,
        type: 'morphedByMany',
        relatedModelName: modelName,
        relatedTable,
        relatedPrimaryKey: relatedPk,
        foreignKey: pivotFkParent,
        localKey: pk,
        pivotTable,
        pivotFkParent,
        pivotFkRelated,
        morphTypeColumn,
        morphTypeValues,
      }
    }
  }

  // 5. morphMany / morphOne
  for (const kind of ['morphMany', 'morphOne'] as const) {
    const bag = definition[kind]
    if (!bag) continue

    const entries: Array<[string, RawRelationEntry]> = Array.isArray(bag)
      ? (bag as RawRelationEntry[]).map((item) => {
          const cfg = asRelationEntryConfig(item)
          const modelName = typeof item === 'string' ? item : cfg?.model
          const relName = cfg?.relationName || (kind === 'morphMany' ? pluralizeSimple(snakeCase(modelName || '')) : snakeCase(modelName || ''))
          return [relName, item]
        })
      : typeof bag === 'object'
        ? Object.entries(bag as Record<string, RawRelationEntry>)
        : []

    for (const [key, entry] of entries) {
      const cfg = asRelationEntryConfig(entry)
      const modelName = typeof entry === 'string' ? entry : cfg?.model
      if (!relationNameMatches(key, modelName, relationName)) continue

      const relatedModel = modelName ? resolveRegisteredModel(modelName) : undefined
      const relDef = getDefinitionOf(relatedModel)
      const relatedTable = relDef?.table ?? pluralizeSimple(snakeCase(modelName || key))
      const relatedPk = relDef?.primaryKey ?? 'id'
      const morphName = cfg?.morphName || snakeCase(key)
      const morphTypeColumn = cfg?.morphType || `${morphName}_type`
      const foreignKey = cfg?.foreignKey || `${morphName}_id`
      const explicitType = cfg?.morphValue
      const morphTypeValues = resolveMorphTypeValues(definition.name ?? '', definition.table, parentSnake, explicitType)
      return {
        name: key,
        type: kind,
        relatedModelName: modelName,
        relatedTable,
        relatedPrimaryKey: relatedPk,
        foreignKey,
        localKey: pk,
        morphTypeColumn,
        morphTypeValues,
      }
    }
  }

  // 6. hasMany / hasOne
  for (const kind of ['hasMany', 'hasOne'] as const) {
    const bag = definition[kind]
    if (!bag) continue

    const entries: Array<[string, RawRelationEntry]> = Array.isArray(bag)
      ? (bag as RawRelationEntry[]).map((item) => {
          const cfg = asRelationEntryConfig(item)
          const modelName = typeof item === 'string' ? item : cfg?.model
          const relName = cfg?.relationName || (kind === 'hasMany' ? pluralizeSimple(snakeCase(modelName || '')) : snakeCase(modelName || ''))
          return [relName, item]
        })
      : typeof bag === 'object'
        ? Object.entries(bag as Record<string, RawRelationEntry>)
        : []

    for (const [key, entry] of entries) {
      const cfg = asRelationEntryConfig(entry)
      const modelName = typeof entry === 'string' ? entry : cfg?.model
      if (!relationNameMatches(key, modelName, relationName)) continue

      const relatedModel = modelName ? resolveRegisteredModel(modelName) : undefined
      const relDef = getDefinitionOf(relatedModel)
      const relatedTable = relDef?.table ?? pluralizeSimple(snakeCase(modelName || key))
      const relatedPk = relDef?.primaryKey ?? 'id'
      let inferredFk: string | undefined

      if (!cfg?.foreignKey && relDef?.belongsTo) {
        const bt = relDef.belongsTo
        const btEntries: RawRelationEntry[] = Array.isArray(bt) ? bt as RawRelationEntry[] : Object.values(bt as Record<string, RawRelationEntry>)
        const inverse = btEntries.find((e): e is OrmRelationEntryConfig => typeof e === 'object' && e !== null && e.model === definition.name && typeof e.foreignKey === 'string')
        if (inverse) inferredFk = inverse.foreignKey
      }

      const foreignKey = cfg?.foreignKey || inferredFk || `${parentSnake}_id`
      const localKey = cfg?.localKey || pk
      const withDefault = kind === 'hasOne' ? cfg?.withDefault : undefined
      return {
        name: key,
        type: kind,
        relatedModelName: modelName,
        relatedTable,
        relatedPrimaryKey: relatedPk,
        foreignKey,
        localKey,
        ...(withDefault !== undefined ? { withDefault } : {}),
      }
    }
  }

  // 7. belongsTo
  const belongsTo = definition.belongsTo

  if (belongsTo) {
    const entries: Array<[string, RawRelationEntry]> = Array.isArray(belongsTo)
      ? (belongsTo as RawRelationEntry[]).map((item) => {
          const cfg = asRelationEntryConfig(item)
          const modelName = typeof item === 'string' ? item : cfg?.model
          const relName = cfg?.relationName || snakeCase(modelName || '')
          return [relName, item]
        })
      : typeof belongsTo === 'object'
        ? Object.entries(belongsTo as Record<string, RawRelationEntry>)
        : []

    for (const [key, entry] of entries) {
      const cfg = asRelationEntryConfig(entry)
      const modelName = typeof entry === 'string' ? entry : cfg?.model
      if (!relationNameMatches(key, modelName, relationName)) continue

      const relatedModel = modelName ? resolveRegisteredModel(modelName) : undefined
      const relDef = getDefinitionOf(relatedModel)
      const relatedTable = relDef?.table ?? pluralizeSimple(snakeCase(modelName || key))
      const relatedPk = relDef?.primaryKey ?? 'id'
      const foreignKey = cfg?.foreignKey || `${snakeCase(modelName || key)}_id`
      const ownerKey = cfg?.ownerKey || relatedPk
      const withDefault = cfg?.withDefault
      return {
        name: key,
        type: 'belongsTo',
        relatedModelName: modelName,
        relatedTable,
        relatedPrimaryKey: relatedPk,
        foreignKey,
        localKey: ownerKey,
        ...(withDefault !== undefined ? { withDefault } : {}),
      }
    }
  }

  // 8. belongsToMany
  const belongsToMany = definition.belongsToMany

  if (belongsToMany) {
    const entries: Array<[string, RawRelationEntry]> = Array.isArray(belongsToMany)
      ? (belongsToMany as RawRelationEntry[]).map((item) => {
          const cfg = asRelationEntryConfig(item)
          const modelName = typeof item === 'string' ? item : cfg?.model
          const relName = cfg?.relationName || pluralizeSimple(snakeCase(modelName || ''))
          return [relName, item]
        })
      : typeof belongsToMany === 'object'
        ? Object.entries(belongsToMany as Record<string, RawRelationEntry>)
        : []

    for (const [key, entry] of entries) {
      const options = asRelationEntryConfig(entry)
      const modelName = typeof entry === 'string' ? entry : options?.model
      if (!relationNameMatches(key, modelName, relationName)) continue

      const relatedModel = modelName ? resolveRegisteredModel(modelName) : undefined
      const relDef = getDefinitionOf(relatedModel)
      const relatedTable = relDef?.table ?? pluralizeSimple(snakeCase(modelName || key))
      const relatedPk = relDef?.primaryKey ?? 'id'
      const relatedSnake = snakeCase(modelName || singularizeSimple(relatedTable))
      const throughDef = options?.through ? getDefinitionOf(resolveRegisteredModel(options.through)) : undefined
      let pivotTable: string

      if (options?.table || options?.pivotTable) {
        pivotTable = (options.table ?? options.pivotTable)!
      }
      else if (options?.through) {
        pivotTable = throughDef?.table ?? pluralizeSimple(snakeCase(options.through))
      }
      else {
        pivotTable = [parentSnake, relatedSnake].sort().join('_')
      }

      const pivotFkParent = options?.foreignKey || options?.firstForeignKey || `${parentSnake}_id`
      const pivotFkRelated = options?.relatedKey || options?.secondForeignKey || `${relatedSnake}_id`
      const pivotColumns = options?.pivot?.columns ?? throughDef?.attributes
      return {
        name: key,
        type: 'belongsToMany',
        relatedModelName: modelName,
        relatedTable,
        relatedPrimaryKey: relatedPk,
        foreignKey: pivotFkParent,
        localKey: pk,
        pivotTable,
        pivotFkParent,
        pivotFkRelated,
        pivotTimestamps: options?.pivot?.timestamps ?? (typeof entry === 'string' || Boolean(options?.pivotTable || options?.firstForeignKey || options?.secondForeignKey)),
        pivotWritableColumns: pivotColumns ? Object.keys(pivotColumns).map(column => snakeCase(column)) : undefined,
      }
    }
  }

  // 9. hasManyThrough / hasOneThrough
  for (const kind of ['hasManyThrough', 'hasOneThrough'] as const) {
    const bag = definition[kind]
    if (!bag) continue

    const entries: Array<[string, RawRelationEntry]> = Array.isArray(bag)
      ? (bag as RawRelationEntry[]).map((item) => {
          const cfg = asRelationEntryConfig(item)
          const modelName = typeof item === 'string' ? item : cfg?.model
          const relName = cfg?.relationName || (kind === 'hasManyThrough' ? pluralizeSimple(snakeCase(modelName || '')) : snakeCase(modelName || ''))
          return [relName, item]
        })
      : typeof bag === 'object'
        ? Object.entries(bag as Record<string, RawRelationEntry>)
        : []

    for (const [key, entry] of entries) {
      const cfg = asRelationEntryConfig(entry)
      const modelName = typeof entry === 'string' ? entry : cfg?.model
      if (!relationNameMatches(key, modelName, relationName)) continue

      const relatedModel = modelName ? resolveRegisteredModel(modelName) : undefined
      const relDef = getDefinitionOf(relatedModel)
      const throughModelName = cfg?.through
      const throughModel = throughModelName ? resolveRegisteredModel(throughModelName) : undefined
      const throughDef = getDefinitionOf(throughModel)
      const relatedTable = relDef?.table ?? pluralizeSimple(snakeCase(modelName || key))
      const throughTable = throughDef?.table ?? (throughModelName ? pluralizeSimple(snakeCase(throughModelName)) : '')
      const throughSnake = snakeCase(throughModelName || singularizeSimple(throughTable))
      return {
        name: key,
        type: kind,
        relatedModelName: modelName,
        relatedTable,
        relatedPrimaryKey: relDef?.primaryKey ?? 'id',
        foreignKey: cfg?.firstKey || `${parentSnake}_id`,
        localKey: cfg?.localKey || pk,
        throughModelName,
        throughTable,
        throughForeignKey: cfg?.firstKey || `${parentSnake}_id`,
        throughLocalKey: cfg?.secondLocalKey || throughDef?.primaryKey || 'id',
        targetForeignKey: cfg?.secondKey || `${throughSnake}_id`,
      }
    }
  }

  return null
}

const declaredRelationNamesCache = new WeakMap<object, Set<string>>()
const EMPTY_DECLARED_RELATION_NAMES = new Set<string>()

/** Collect all declared relation names on a model definition (for strict lazy-loading checks). */
export function getDeclaredRelationNames(definition: OrmRelationModelDef | undefined): Set<string> {
  if (!definition || typeof definition !== 'object') return EMPTY_DECLARED_RELATION_NAMES

  const cached = declaredRelationNamesCache.get(definition)
  if (cached) return cached

  const names = new Set<string>()

  const addEntry = (key: string | undefined, modelName: string | undefined, plural: boolean) => {
    if (key) {
      names.add(key)
      names.add(snakeCase(key))
    }

    if (modelName) {
      const s = snakeCase(modelName)
      names.add(plural ? pluralizeSimple(s) : s)
      names.add(plural ? `${s}s` : s)
    }
  }

  const scan = (bag: unknown, plural: boolean) => {
    if (!bag) return

    if (Array.isArray(bag)) {
      for (const item of bag as RawRelationEntry[]) {
        if (typeof item === 'string') addEntry(undefined, item, plural)
        else if (item && typeof item === 'object') addEntry(item.relationName, item.model, plural)
      }
    }
    else if (typeof bag === 'object') {
      for (const [k, v] of Object.entries(bag as Record<string, RawRelationEntry>)) {
        const modelName = typeof v === 'string' ? v : v?.model
        addEntry(k, modelName, plural)
      }
    }
  }

  scan(definition.hasMany, true)
  scan(definition.hasOne, false)
  scan(definition.belongsTo, false)
  scan(definition.belongsToMany, true)
  scan(definition.hasManyThrough, true)
  scan(definition.hasOneThrough, false)
  scan(definition.morphMany, true)
  scan(definition.morphOne, false)
  scan(definition.morphToMany, true)
  scan(definition.morphedByMany, true)

  for (const kind of ['morphTo', 'hasOneOfMany', 'latestOfMany', 'oldestOfMany'] as const) {
    const bag = definition[kind]

    if (Array.isArray(bag)) {
      for (const item of bag) {
        const key = typeof item === 'string' ? item : item?.name

        if (key) {
          names.add(key)
          names.add(snakeCase(key))
        }
      }
    }
    else if (bag && typeof bag === 'object') {
      for (const key of Object.keys(bag)) {
        names.add(key)
        names.add(snakeCase(key))
      }
    }
  }

  declaredRelationNamesCache.set(definition, names)
  return names
}

// =============================================================================
// Constrained & Nested Dot-Path `with()` Parsing and Batch Eager Loading
// =============================================================================

export type WithConstraint = (query: OrmRelationQueryBuilder) => unknown
export type WithInput = string | readonly string[] | Record<string, WithConstraint | undefined>

export interface WithTreeNode {
  name: string
  constraint?: WithConstraint
  children: Map<string, WithTreeNode>
}

export function mergeWithArgs(target: Map<string, WithTreeNode>, args: unknown[]): void {
  const insertPath = (dotPath: string, constraint?: WithConstraint) => {
    const segments = dotPath.split('.').map(s => s.trim()).filter(Boolean)
    if (segments.length === 0) return

    let current = target

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!
      let node = current.get(seg)

      if (!node) {
        node = { name: seg, children: new Map() }
        current.set(seg, node)
      }

      if (i === segments.length - 1 && constraint) {
        const prev = node.constraint
        node.constraint = prev
          ? (q: OrmRelationQueryBuilder) => {
              const r1 = (prev(q) as OrmRelationQueryBuilder | undefined) ?? q
              return (constraint(r1) as OrmRelationQueryBuilder | undefined) ?? r1
            }
          : constraint
      }

      current = node.children
    }
  }

  for (const arg of args) {
    if (typeof arg === 'string') {
      insertPath(arg)
    }
    else if (Array.isArray(arg)) {
      for (const item of arg) {
        if (typeof item === 'string') insertPath(item)
        else if (item && typeof item === 'object') mergeWithArgs(target, [item])
      }
    }
    else if (arg && typeof arg === 'object') {
      for (const [path, cb] of Object.entries(arg as Record<string, WithConstraint | undefined>)) {
        insertPath(path, typeof cb === 'function' ? cb : undefined)
      }
    }
  }
}

function getRawAttr(instance: OrmInstanceLike | null | undefined, col: string): unknown {
  if (!instance) return undefined
  if (instance._attributes && col in instance._attributes) return instance._attributes[col]

  return instance[col]
}

function setInstanceRelation(instance: OrmInstanceLike, name: string, value: unknown): void {
  if (typeof instance.setRelation === 'function') {
    instance.setRelation(name, value)
    return
  }

  instance._relations ??= {}
  instance._relations[name] = value
}

function hasLoadedRelation(instance: OrmInstanceLike | null | undefined, name: string): boolean {
  const rels = instance?._relations
  return Boolean(rels && Object.hasOwn(rels, name))
}

function getLoadedRelation(instance: OrmInstanceLike | null | undefined, name: string): unknown {
  const rels = instance?._relations
  return rels ? rels[name] : undefined
}

function buildDefaultRelation(
  rel: ResolvedOrmRelation,
  targetModel: OrmRegisteredModel | undefined,
  parent: OrmInstanceLike,
): unknown {
  const spec = rel.withDefault
  if (!spec) return null

  const makeInstance = (attrs: Record<string, unknown> = {}): OrmInstanceLike => {
    if (targetModel && typeof targetModel.make === 'function') {
      const inst = targetModel.make(attrs)

      if (inst && typeof inst === 'object') {
        inst._exists = false
      }

      return inst
    }

    return { ...attrs }
  }

  if (typeof spec === 'function') {
    const base = makeInstance({})
    const result = spec(base, parent)

    if (result !== undefined && result !== null && result !== base) {
      if (typeof result === 'object' && !('_attributes' in result) && targetModel && typeof targetModel.make === 'function') {
        return makeInstance(result as Record<string, unknown>)
      }

      return result
    }

    return base
  }

  if (typeof spec === 'object') {
    return makeInstance({ ...spec })
  }

  return makeInstance({})
}

function hydrateWithModel(relatedModel: OrmRegisteredModel | undefined, rows: Record<string, unknown>[]): OrmInstanceLike[] {
  if (!relatedModel || typeof relatedModel.make !== 'function') return rows

  return rows.map((row) => {
    const inst = relatedModel.make!(row)
    // Mark as existing DB record with clean original snapshot without overwriting casted values
    if (inst && typeof inst === 'object') {
      inst._exists = true

      if (inst._attributes) {
        for (const [k, v] of Object.entries(row)) {
          if (!(k in inst._attributes))
            inst._attributes[k] = v
        }

        inst._original = { ...inst._attributes }
      }
    }

    return inst
  })
}

function countSqlPlaceholders(sql: string): number {
  let count = 0
  let inSingle = false
  let inDouble = false

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!
    const next = sql[i + 1]

    if (inSingle) {
      if (ch === '\'' && next === '\'') { i++; continue }
      if (ch === '\'') inSingle = false
      continue
    }

    if (inDouble) {
      if (ch === '"' && next === '"') { i++; continue }
      if (ch === '"') inDouble = false
      continue
    }

    if (ch === '\'') { inSingle = true; continue }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '?') count++
    else if (ch === '$' && next && /\d/.test(next)) {
      count++
      while (i + 1 < sql.length && /\d/.test(sql[i + 1]!)) i++
    }
  }

  return count
}

function extractTopLevelWhere(sql: string): { beforeWhere: string, whereSql: string } {
  let depth = 0
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  let whereStart = -1
  let whereBodyStart = -1
  let whereEnd = sql.length

  const isWordChar = (c: string | undefined) => Boolean(c && /[a-z0-9_]/i.test(c))
  const matchKeywordAt = (pos: number, kw: string): boolean => {
    if (pos + kw.length > sql.length) return false
    if (pos > 0 && isWordChar(sql[pos - 1])) return false
    if (pos + kw.length < sql.length && isWordChar(sql[pos + kw.length])) return false

    return sql.slice(pos, pos + kw.length).toUpperCase() === kw
  }

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!
    const next = sql[i + 1]

    if (inSingle) {
      if (ch === '\'' && next === '\'') { i++; continue }
      if (ch === '\'') inSingle = false
      continue
    }

    if (inDouble) {
      if (ch === '"' && next === '"') { i++; continue }
      if (ch === '"') inDouble = false
      continue
    }

    if (inBacktick) {
      if (ch === '`' && next === '`') { i++; continue }
      if (ch === '`') inBacktick = false
      continue
    }

    if (ch === '\'') { inSingle = true; continue }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '`') { inBacktick = true; continue }
    if (ch === '(') { depth++; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue }
    if (depth !== 0) continue

    if (whereStart === -1 && matchKeywordAt(i, 'WHERE')) {
      whereStart = i
      whereBodyStart = i + 5
      i += 4
      continue
    }

    if (whereStart !== -1) {
      if (
        matchKeywordAt(i, 'GROUP')
        || matchKeywordAt(i, 'HAVING')
        || matchKeywordAt(i, 'ORDER')
        || matchKeywordAt(i, 'LIMIT')
        || matchKeywordAt(i, 'OFFSET')
        || matchKeywordAt(i, 'UNION')
      ) {
        whereEnd = i
        break
      }
    }
  }

  if (whereStart === -1) return { beforeWhere: sql, whereSql: '' }

  return {
    beforeWhere: sql.slice(0, whereStart),
    whereSql: sql.slice(whereBodyStart, whereEnd).trim(),
  }
}

/**
 * Extract the top-level WHERE clause and its exact slice of bound params
 * produced by running a constraint callback against a model's query builder.
 */
function extractConstraintWhere(relatedModel: OrmRegisteredModel | undefined, constraint?: WithConstraint): { whereSql: string, params: unknown[] } {
  const baseQb = typeof relatedModel?.query === 'function' ? relatedModel.query() : null
  if (!baseQb) return { whereSql: '', params: [] }

  const constrained = constraint ? ((constraint(baseQb) as OrmRelationQueryBuilder | undefined) ?? baseQb) : baseQb
  if (typeof constrained.toSql !== 'function') return { whereSql: '', params: [] }

  const built = constrained.toSql()
  const { beforeWhere, whereSql } = extractTopLevelWhere(built.sql)
  if (!whereSql) return { whereSql: '', params: [] }

  const allParams = built.params ?? []
  const skipCount = countSqlPlaceholders(beforeWhere)
  const whereParamCount = countSqlPlaceholders(whereSql)
  return {
    whereSql,
    params: allParams.slice(skipCount, skipCount + whereParamCount),
  }
}

async function runModelQuery(relatedModel: OrmRegisteredModel, build: (qb: OrmRelationQueryBuilder) => OrmRelationQueryBuilder | void): Promise<OrmInstanceLike[]> {
  let qb = relatedModel.query()
  qb = build(qb) ?? qb
  const res = await qb.get()
  return Array.isArray(res) ? res : []
}

async function loadSingleNode(
  instances: OrmInstanceLike[],
  definition: OrmRelationModelDef,
  node: WithTreeNode,
  missingOnly: boolean,
): Promise<void> {
  if (instances.length === 0) return

  const rel = resolveOrmRelation(definition, node.name)
  if (!rel)
    throw new Error(`[ORM] Unknown relation '${node.name}' on model '${definition.name}'`)

  const toLoad = missingOnly ? instances.filter(inst => !hasLoadedRelation(inst, node.name)) : instances
  const loadedChildrenByModel = new Map<OrmRelationModelDef, OrmInstanceLike[]>()

  const collectForRecursion = (relDef: OrmRelationModelDef | undefined, items: OrmInstanceLike[]) => {
    if (!relDef || items.length === 0) return

    let bucket = loadedChildrenByModel.get(relDef)

    if (!bucket) {
      bucket = []
      loadedChildrenByModel.set(relDef, bucket)
    }

    bucket.push(...items)
  }

  // If some instances ALREADY had the relation loaded and we have nested children,
  // still gather those already-loaded children for recursive `loadMissing('a.b')`!
  if (missingOnly && node.children.size > 0) {
    for (const inst of instances) {
      if (!hasLoadedRelation(inst, node.name)) continue

      const existing = getLoadedRelation(inst, node.name)
      const list = Array.isArray(existing) ? existing as OrmInstanceLike[] : (existing ? [existing as OrmInstanceLike] : [])

      for (const child of list) {
        const childDef = child?._definition
        if (childDef) collectForRecursion(childDef, [child])
      }
    }
  }

  if (toLoad.length > 0) {
    if (rel.type === 'morphTo') {
      const typeCol = rel.morphTypeColumn!
      const idCol = rel.morphIdColumn!
      // Group parent instances by target morph type
      const byType = new Map<string, { instances: OrmInstanceLike[], ids: Set<unknown> }>()

      for (const inst of toLoad) {
        const typeVal = getRawAttr(inst, typeCol)
        const idVal = getRawAttr(inst, idCol)

        if (typeVal == null || idVal == null) {
          setInstanceRelation(inst, node.name, null)
          continue
        }

        const key = String(typeVal)
        let group = byType.get(key)

        if (!group) {
          group = { instances: [], ids: new Set() }
          byType.set(key, group)
        }

        group.instances.push(inst)
        group.ids.add(idVal)
      }

      for (const [typeKey, group] of byType.entries()) {
        const targetModel = resolveMorphTargetModel(typeKey, rel.morphMap, 'read')

        if (!targetModel) {
          for (const inst of group.instances) setInstanceRelation(inst, node.name, null)
          continue
        }

        const targetDef = getDefinitionOf(targetModel)!
        const targetPk = targetDef.primaryKey || 'id'
        const ids = [...group.ids]
        const rows = await runChunkedWhereInQuery(targetModel, targetPk, ids, node.constraint)
        const byId = new Map<string, OrmInstanceLike>()
        for (const r of rows) byId.set(String(getRawAttr(r, targetPk)), r)

        for (const inst of group.instances) {
          const target = byId.get(String(getRawAttr(inst, idCol))) ?? null
          setInstanceRelation(inst, node.name, target)
        }

        collectForRecursion(targetDef, rows)
      }
    }
    else if (rel.type === 'hasOneOfMany') {
      const targetModel = rel.relatedModelName ? resolveRegisteredModel(rel.relatedModelName) : undefined
      if (!targetModel)
        throw new Error(`[ORM] Related model '${rel.relatedModelName}' for '${node.name}' is not registered`)

      const targetDef = getDefinitionOf(targetModel)!
      const targetPk = targetDef.primaryKey || 'id'
      const parentIds = [...new Set(toLoad.map(i => getRawAttr(i, rel.localKey)).filter(v => v != null))]

      if (parentIds.length === 0) {
        for (const inst of toLoad) setInstanceRelation(inst, node.name, null)
      }
      else {
        assertSafeIdentifier(rel.relatedTable!, { context: 'hasOneOfMany relatedTable' })
        assertSafeIdentifier(rel.foreignKey, { context: 'hasOneOfMany foreignKey' })
        assertSafeIdentifier(rel.ofManyColumn!, { context: 'hasOneOfMany column' })
        assertSafeIdentifier(targetPk, { context: 'hasOneOfMany primaryKey' })

        const dialect = getDatabaseDialect()
        const q = (ident: string) => quoteSqlIdent(ident, dialect)
        const combinedConstraint = (qBuilder: OrmRelationQueryBuilder) => {
          let cur = qBuilder
          if (rel.ofManyWhere) cur = (rel.ofManyWhere(cur) as OrmRelationQueryBuilder | undefined) ?? cur
          if (node.constraint) cur = (node.constraint(cur) as OrmRelationQueryBuilder | undefined) ?? cur
          return cur
        }
        const { whereSql, params: whereParams } = extractConstraintWhere(targetModel, combinedConstraint)
        const aggFn = rel.ofManyAggregate === 'min' ? 'MIN' : 'MAX'
        const extraWhere = whereSql ? ` AND (${whereSql})` : ''
        const qualifiedExtraWhere = whereSql ? ` AND (${qualifySqlWhereColumns(whereSql, 'r', dialect)})` : ''
        const qTable = q(rel.relatedTable!)
        const qFk = q(rel.foreignKey)
        const qCol = q(rel.ofManyColumn!)
        const rawRows: Record<string, unknown>[] = []

        for (const idChunk of chunkIds(parentIds)) {
          const placeholders = idChunk.map(() => '?').join(', ')
          const subSql = `SELECT ${qFk} AS __fk, ${aggFn}(${qCol}) AS __agg FROM ${qTable} WHERE ${qFk} IN (${placeholders})${extraWhere} GROUP BY ${qFk}`
          const fullSql = `SELECT r.* FROM ${qTable} r INNER JOIN (${subSql}) __om ON r.${qFk} = __om.__fk AND r.${qCol} = __om.__agg WHERE r.${qFk} IN (${placeholders})${qualifiedExtraWhere}`
          const allParams = [...idChunk, ...whereParams, ...idChunk, ...whereParams]
          rawRows.push(...await executeOrmSql(fullSql, allParams))
        }

        const hydrated = hydrateWithModel(targetModel, rawRows)

        // Deterministic tie-breaking by primary key (numeric or string/UUID) if multiple rows share the same agg column value
        const winners = new Map<string, OrmInstanceLike>()

        for (const row of hydrated) {
          const fkVal = String(getRawAttr(row, rel.foreignKey))
          const prev = winners.get(fkVal)

          if (!prev) {
            winners.set(fkVal, row)
          }
          else {
            const cmp = comparePrimaryKeys(getRawAttr(row, targetPk), getRawAttr(prev, targetPk))
            if ((rel.ofManyAggregate === 'min' && cmp < 0) || (rel.ofManyAggregate !== 'min' && cmp > 0))
              winners.set(fkVal, row)
          }
        }

        for (const inst of toLoad) {
          const parentId = getRawAttr(inst, rel.localKey)
          setInstanceRelation(inst, node.name, parentId != null ? (winners.get(String(parentId)) ?? null) : null)
        }

        collectForRecursion(targetDef, [...winners.values()])
      }
    }
    else if (rel.type === 'morphToMany' || rel.type === 'morphedByMany') {
      const targetModel = rel.relatedModelName ? resolveRegisteredModel(rel.relatedModelName) : undefined
      if (!targetModel)
        throw new Error(`[ORM] Related model '${rel.relatedModelName}' for '${node.name}' is not registered`)

      const targetDef = getDefinitionOf(targetModel)!
      const targetPk = targetDef.primaryKey || 'id'
      const parentIds = [...new Set(toLoad.map(i => getRawAttr(i, rel.localKey)).filter(v => v != null))]

      if (parentIds.length === 0) {
        for (const inst of toLoad) setInstanceRelation(inst, node.name, [])
      }
      else {
        assertSafeIdentifier(rel.pivotTable!, { context: 'morph pivot table' })
        assertSafeIdentifier(rel.pivotFkParent!, { context: 'morph pivot parent FK' })
        assertSafeIdentifier(rel.pivotFkRelated!, { context: 'morph pivot related FK' })
        assertSafeIdentifier(rel.morphTypeColumn!, { context: 'morph type column' })

        const typeValues = rel.morphTypeValues ?? []
        const { byParent, rows } = await loadThroughLinks(targetModel, targetPk, targetPk, {
          table: rel.pivotTable!,
          parentColumn: rel.pivotFkParent!,
          relatedColumn: rel.pivotFkRelated!,
          where: typeValues.length > 0 ? ` AND ${quoteSqlIdent(rel.morphTypeColumn!, getDatabaseDialect())} IN (${typeValues.map(() => '?').join(', ')})` : '',
          params: typeValues,
        }, parentIds, node.constraint)

        for (const inst of toLoad) {
          const pId = getRawAttr(inst, rel.localKey)
          setInstanceRelation(inst, node.name, pId != null ? (byParent.get(String(pId)) ?? []) : [])
        }

        collectForRecursion(targetDef, rows)
      }
    }
    else if (rel.type === 'belongsToMany') {
      const targetModel = rel.relatedModelName ? resolveRegisteredModel(rel.relatedModelName) : undefined
      if (!targetModel)
        throw new Error(`[ORM] Related model '${rel.relatedModelName}' for '${node.name}' is not registered`)

      const targetDef = getDefinitionOf(targetModel)!
      const targetPk = targetDef.primaryKey || 'id'
      const parentIds = [...new Set(toLoad.map(i => getRawAttr(i, rel.localKey)).filter(v => v != null))]

      if (parentIds.length === 0) {
        for (const inst of toLoad) setInstanceRelation(inst, node.name, [])
      }
      else {
        assertSafeIdentifier(rel.pivotTable!, { context: 'belongsToMany pivot table' })
        assertSafeIdentifier(rel.pivotFkParent!, { context: 'belongsToMany pivot parent FK' })
        assertSafeIdentifier(rel.pivotFkRelated!, { context: 'belongsToMany pivot related FK' })
        const { byParent, rows } = await loadThroughLinks(targetModel, targetPk, targetPk, {
          table: rel.pivotTable!,
          parentColumn: rel.pivotFkParent!,
          relatedColumn: rel.pivotFkRelated!,
        }, parentIds, node.constraint)

        for (const inst of toLoad) {
          const pId = getRawAttr(inst, rel.localKey)
          setInstanceRelation(inst, node.name, pId != null ? (byParent.get(String(pId)) ?? []) : [])
        }

        collectForRecursion(targetDef, rows)
      }
    }
    else if (rel.type === 'hasManyThrough' || rel.type === 'hasOneThrough') {
      const targetModel = rel.relatedModelName ? resolveRegisteredModel(rel.relatedModelName) : undefined
      if (!targetModel)
        throw new Error(`[ORM] Related model '${rel.relatedModelName}' for '${node.name}' is not registered`)

      const targetDef = getDefinitionOf(targetModel)!
      const parentIds = [...new Set(toLoad.map(i => getRawAttr(i, rel.localKey)).filter(v => v != null))]

      if (parentIds.length === 0 || !rel.throughTable) {
        for (const inst of toLoad) setInstanceRelation(inst, node.name, rel.type === 'hasOneThrough' ? null : [])
      }
      else {
        assertSafeIdentifier(rel.throughTable, { context: 'through table' })
        assertSafeIdentifier(rel.throughForeignKey!, { context: 'through foreign key' })
        assertSafeIdentifier(rel.throughLocalKey!, { context: 'through local key' })
        const dialect = getDatabaseDialect()
        const q = (ident: string) => quoteSqlIdent(ident, dialect)
        const qThroughTbl = q(rel.throughTable)
        const throughScope = throughTableScopeClauses(rel.throughTable, qThroughTbl, dialect)
        const extraThroughSql = throughScope.clauses.length > 0 ? ` AND ${throughScope.clauses.join(' AND ')}` : ''
        const { byParent, rows } = await loadThroughLinks(targetModel, targetDef.primaryKey || 'id', rel.targetForeignKey!, {
          table: rel.throughTable,
          parentColumn: rel.throughForeignKey!,
          relatedColumn: rel.throughLocalKey!,
          where: extraThroughSql,
          params: throughScope.params,
        }, parentIds, node.constraint)

        for (const inst of toLoad) {
          const pId = getRawAttr(inst, rel.localKey)
          const list = pId != null ? (byParent.get(String(pId)) ?? []) : []
          setInstanceRelation(inst, node.name, rel.type === 'hasOneThrough' ? (list[0] ?? null) : list)
        }

        collectForRecursion(targetDef, rows)
      }
    }
    else if (rel.type === 'belongsTo') {
      const targetModel = rel.relatedModelName ? resolveRegisteredModel(rel.relatedModelName) : undefined
      if (!targetModel)
        throw new Error(`[ORM] Related model '${rel.relatedModelName}' for '${node.name}' is not registered`)

      const targetDef = getDefinitionOf(targetModel)!
      const fkIds = [...new Set(toLoad.map(i => getRawAttr(i, rel.foreignKey)).filter(v => v != null))]

      if (fkIds.length === 0) {
        for (const inst of toLoad) setInstanceRelation(inst, node.name, buildDefaultRelation(rel, targetModel, inst))
      }
      else {
        const relatedRows = await runChunkedWhereInQuery(targetModel, rel.localKey, fkIds, node.constraint)
        const byId = new Map<string, OrmInstanceLike>()
        for (const r of relatedRows) byId.set(String(getRawAttr(r, rel.localKey)), r)

        for (const inst of toLoad) {
          const fk = getRawAttr(inst, rel.foreignKey)
          const matched = fk != null ? (byId.get(String(fk)) ?? null) : null
          setInstanceRelation(inst, node.name, matched ?? buildDefaultRelation(rel, targetModel, inst))
        }

        collectForRecursion(targetDef, relatedRows)
      }
    }
    else {
      // hasMany, hasOne, morphMany, morphOne
      const targetModel = rel.relatedModelName ? resolveRegisteredModel(rel.relatedModelName) : undefined
      if (!targetModel)
        throw new Error(`[ORM] Related model '${rel.relatedModelName}' for '${node.name}' is not registered`)

      const targetDef = getDefinitionOf(targetModel)!
      const isSingle = rel.type === 'hasOne' || rel.type === 'morphOne'
      const parentIds = [...new Set(toLoad.map(i => getRawAttr(i, rel.localKey)).filter(v => v != null))]

      if (parentIds.length === 0) {
        for (const inst of toLoad) {
          setInstanceRelation(inst, node.name, isSingle ? buildDefaultRelation(rel, targetModel, inst) : [])
        }
      }
      else {
        const relatedRows = await runChunkedWhereInQuery(targetModel, rel.foreignKey, parentIds, (qb) => {
          let cur = qb

          if (rel.morphTypeColumn && rel.morphTypeValues && rel.morphTypeValues.length > 0) {
            cur = rel.morphTypeValues.length === 1
              ? cur.where(rel.morphTypeColumn, rel.morphTypeValues[0])
              : cur.whereIn(rel.morphTypeColumn, rel.morphTypeValues)
          }

          if (node.constraint) cur = (node.constraint(cur) as OrmRelationQueryBuilder | undefined) ?? cur
          return cur
        })
        const byParent = new Map<string, OrmInstanceLike[]>()

        for (const r of relatedRows) {
          const fkVal = String(getRawAttr(r, rel.foreignKey))
          let arr = byParent.get(fkVal)

          if (!arr) {
            arr = []
            byParent.set(fkVal, arr)
          }

          arr.push(r)
        }

        for (const inst of toLoad) {
          const pId = getRawAttr(inst, rel.localKey)
          const list = pId != null ? (byParent.get(String(pId)) ?? []) : []
          setInstanceRelation(
            inst,
            node.name,
            isSingle ? (list[0] ?? buildDefaultRelation(rel, targetModel, inst)) : list,
          )
        }

        collectForRecursion(targetDef, relatedRows)
      }
    }
  }

  // Recursively load nested children
  if (node.children.size > 0) {
    for (const [childDef, childInstances] of loadedChildrenByModel.entries()) {
      await loadRelationTree(childInstances, childDef, node.children, { missingOnly })
    }
  }
}

export async function loadRelationTree(
  instances: OrmInstanceLike[],
  definition: OrmRelationModelDef,
  tree: Map<string, WithTreeNode>,
  options: { missingOnly?: boolean } = {},
): Promise<void> {
  if (instances.length === 0 || tree.size === 0) return

  const nodes = [...tree.values()]

  if (nodes.length === 1) {
    await loadSingleNode(instances, definition, nodes[0]!, Boolean(options.missingOnly))
    return
  }

  await Promise.all(nodes.map(node => loadSingleNode(instances, definition, node, Boolean(options.missingOnly))))
}

/** Batch-eager-load relations onto a collection of already-fetched model instances. */
export async function loadRelations<T extends object>(instances: T[], ...relations: WithInput[]): Promise<T[]> {
  if (!Array.isArray(instances) || instances.length === 0 || relations.length === 0) return instances

  const tree = new Map<string, WithTreeNode>()
  mergeWithArgs(tree, relations)
  const firstDef = (instances[0] as OrmInstanceLike | undefined)?._definition
  if (!firstDef) return instances

  await loadRelationTree(instances as unknown as OrmInstanceLike[], firstDef, tree, { missingOnly: false })
  return instances
}

/** Batch-eager-load only missing relations onto a collection of already-fetched model instances. */
export async function loadMissingRelations<T extends object>(instances: T[], ...relations: WithInput[]): Promise<T[]> {
  if (!Array.isArray(instances) || instances.length === 0 || relations.length === 0) return instances

  const tree = new Map<string, WithTreeNode>()
  mergeWithArgs(tree, relations)
  const firstDef = (instances[0] as OrmInstanceLike | undefined)?._definition
  if (!firstDef) return instances

  await loadRelationTree(instances as unknown as OrmInstanceLike[], firstDef, tree, { missingOnly: true })
  return instances
}

// =============================================================================
// Relation Aggregates (withCount, withSum, withAvg, withMin, withMax, withExists)
// =============================================================================

export type AggregateKind = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'exists'

export interface RelationAggregateSpec {
  kind: AggregateKind
  relation: string
  column?: string
  alias: string
  constraint?: WithConstraint
}

function parseRelationAndAlias(raw: string, kind: AggregateKind, column?: string): { relation: string, alias: string } {
  const match = raw.trim().match(/^(\S+)\s+as\s+(\S+)$/i)

  if (match) {
    const relation = match[1]!
    const alias = match[2]!
    assertSafeIdentifier(alias, { context: `with${kind} alias` })
    return { relation, alias }
  }

  const relation = raw.trim()
  const base = snakeCase(relation)
  let alias: string
  if (kind === 'count') alias = `${base}_count`
  else if (kind === 'exists') alias = `${base}_exists`
  else alias = `${base}_${kind}_${snakeCase(column || 'id')}`
  assertSafeIdentifier(alias, { context: `with${kind} alias` })
  return { relation, alias }
}

export function parseAggregateSpecs(kind: AggregateKind, args: unknown[]): RelationAggregateSpec[] {
  const specs: RelationAggregateSpec[] = []

  if (kind === 'count' || kind === 'exists') {
    for (const arg of args) {
      if (typeof arg === 'string') {
        const { relation, alias } = parseRelationAndAlias(arg, kind)
        specs.push({ kind, relation, alias })
      }
      else if (Array.isArray(arg)) {
        for (const item of arg) {
          if (typeof item === 'string') {
            const { relation, alias } = parseRelationAndAlias(item, kind)
            specs.push({ kind, relation, alias })
          }
          else if (item && typeof item === 'object') {
            specs.push(...parseAggregateSpecs(kind, [item]))
          }
        }
      }
      else if (arg && typeof arg === 'object') {
        for (const [k, cb] of Object.entries(arg as Record<string, WithConstraint | undefined>)) {
          const { relation, alias } = parseRelationAndAlias(k, kind)
          specs.push({ kind, relation, alias, constraint: typeof cb === 'function' ? cb : undefined })
        }
      }
    }

    return specs
  }

  // sum / avg / min / max: (relation | { relation: cb }, column)
  const [relArg, columnArg] = args
  const column = typeof columnArg === 'string' ? columnArg : undefined
  if (!column)
    throw new TypeError(`[ORM] with${kind.charAt(0).toUpperCase() + kind.slice(1)}() requires a column name as the second argument`)

  assertSafeIdentifier(column, { context: `with${kind} column` })

  if (typeof relArg === 'string') {
    const { relation, alias } = parseRelationAndAlias(relArg, kind, column)
    specs.push({ kind, relation, column, alias })
  }
  else if (relArg && typeof relArg === 'object' && !Array.isArray(relArg)) {
    for (const [k, cb] of Object.entries(relArg as Record<string, WithConstraint | undefined>)) {
      const { relation, alias } = parseRelationAndAlias(k, kind, column)
      specs.push({ kind, relation, column, alias, constraint: typeof cb === 'function' ? cb : undefined })
    }
  }

  return specs
}

export async function attachRelationAggregates(
  instances: OrmInstanceLike[],
  definition: OrmRelationModelDef,
  specs: RelationAggregateSpec[],
): Promise<void> {
  if (instances.length === 0 || specs.length === 0) return

  const setAggAttr = (inst: OrmInstanceLike, alias: string, value: unknown) => {
    if (inst?._attributes && typeof inst._attributes === 'object') {
      inst._attributes[alias] = value
    }
    else if (inst && typeof inst === 'object') {
      inst[alias] = value
    }
  }

  const defaultValueFor = (kind: AggregateKind): unknown => {
    if (kind === 'count') return 0
    if (kind === 'exists') return false

    return null
  }

  const parseAggVal = (kind: AggregateKind, raw: unknown): unknown => {
    if (kind === 'count') return Number(raw ?? 0)
    if (kind === 'exists') return Number(raw ?? 0) > 0
    if (raw == null) return null
    if (kind === 'sum' || kind === 'avg') return Number(raw)

    return raw
  }

  const processSpec = async (spec: RelationAggregateSpec): Promise<void> => {
    const rel = resolveOrmRelation(definition, spec.relation)
    if (!rel)
      throw new Error(`[ORM] Unknown relation '${spec.relation}' on model '${definition.name}'`)

    const parentKeyCol = rel.type === 'belongsTo' ? rel.foreignKey : rel.localKey
    const parentKeys = [...new Set(instances.map(i => getRawAttr(i, parentKeyCol)).filter(v => v != null))]

    if (parentKeys.length === 0) {
      for (const inst of instances) setAggAttr(inst, spec.alias, defaultValueFor(spec.kind))
      return
    }

    const relatedModel = rel.relatedModelName ? resolveRegisteredModel(rel.relatedModelName) : undefined
    const { whereSql: rawConstraintWhere, params: constraintParams } = extractConstraintWhere(relatedModel, spec.constraint)

    const dialect = getDatabaseDialect()
    const q = (ident: string) => quoteSqlIdent(ident, dialect)
    const constraintWhere = rawConstraintWhere ? qualifySqlWhereColumns(rawConstraintWhere, 'r', dialect) : ''
    const aggExpr = spec.kind === 'count' || spec.kind === 'exists'
      ? 'COUNT(*)'
      : `${spec.kind.toUpperCase()}(r.${q(spec.column!)})`

    const aggRows: Record<string, unknown>[] = []

    for (const keyChunk of chunkIds(parentKeys)) {
      const placeholders = keyChunk.map(() => '?').join(', ')
      let sql: string
      let sqlParams: unknown[]

      if (rel.type === 'belongsTo') {
        assertSafeIdentifier(rel.relatedTable!, { context: 'aggregate table' })
        assertSafeIdentifier(rel.localKey, { context: 'aggregate owner key' })
        const extraWhere = constraintWhere ? ` AND (${constraintWhere})` : ''
        const qLocal = q(rel.localKey)
        sql = `SELECT r.${qLocal} AS __group_key, ${aggExpr} AS __agg_val FROM ${q(rel.relatedTable!)} r WHERE r.${qLocal} IN (${placeholders})${extraWhere} GROUP BY r.${qLocal}`
        sqlParams = [...keyChunk, ...constraintParams]
      }
      else if (rel.type === 'belongsToMany' || rel.type === 'morphToMany' || rel.type === 'morphedByMany') {
        assertSafeIdentifier(rel.pivotTable!, { context: 'aggregate pivot table' })
        assertSafeIdentifier(rel.pivotFkParent!, { context: 'aggregate pivot parent FK' })
        assertSafeIdentifier(rel.pivotFkRelated!, { context: 'aggregate pivot related FK' })
        assertSafeIdentifier(rel.relatedTable!, { context: 'aggregate related table' })
        const relPk: string = rel.relatedPrimaryKey || 'id'
        assertSafeIdentifier(relPk, { context: 'aggregate related PK' })

        const qPivotParent = q(rel.pivotFkParent!)
        const whereParts = [`p.${qPivotParent} IN (${placeholders})`]
        sqlParams = [...keyChunk]

        if ((rel.type === 'morphToMany' || rel.type === 'morphedByMany') && rel.morphTypeColumn && rel.morphTypeValues?.length) {
          assertSafeIdentifier(rel.morphTypeColumn, { context: 'aggregate morph type' })
          whereParts.push(`p.${q(rel.morphTypeColumn)} IN (${rel.morphTypeValues.map(() => '?').join(', ')})`)
          sqlParams.push(...rel.morphTypeValues)
        }

        if (constraintWhere) {
          whereParts.push(`(${constraintWhere})`)
          sqlParams.push(...constraintParams)
        }

        sql = `SELECT p.${qPivotParent} AS __group_key, ${aggExpr} AS __agg_val FROM ${q(rel.pivotTable!)} p INNER JOIN ${q(rel.relatedTable!)} r ON r.${q(relPk)} = p.${q(rel.pivotFkRelated!)} WHERE ${whereParts.join(' AND ')} GROUP BY p.${qPivotParent}`
      }
      else if (rel.type === 'hasManyThrough' || rel.type === 'hasOneThrough') {
        assertSafeIdentifier(rel.throughTable!, { context: 'aggregate through table' })
        assertSafeIdentifier(rel.throughForeignKey!, { context: 'aggregate through FK' })
        assertSafeIdentifier(rel.throughLocalKey!, { context: 'aggregate through local key' })
        assertSafeIdentifier(rel.relatedTable!, { context: 'aggregate related table' })
        assertSafeIdentifier(rel.targetForeignKey!, { context: 'aggregate target FK' })
        const throughScope = throughTableScopeClauses(rel.throughTable!, 't', dialect)
        const whereParts = [`t.${q(rel.throughForeignKey!)} IN (${placeholders})`, ...throughScope.clauses]
        sqlParams = [...keyChunk, ...throughScope.params]

        if (constraintWhere) {
          whereParts.push(`(${constraintWhere})`)
          sqlParams.push(...constraintParams)
        }

        const qThroughFk = q(rel.throughForeignKey!)
        sql = `SELECT t.${qThroughFk} AS __group_key, ${aggExpr} AS __agg_val FROM ${q(rel.throughTable!)} t INNER JOIN ${q(rel.relatedTable!)} r ON r.${q(rel.targetForeignKey!)} = t.${q(rel.throughLocalKey!)} WHERE ${whereParts.join(' AND ')} GROUP BY t.${qThroughFk}`
      }
      else {
        // hasMany, hasOne, morphMany, morphOne, hasOneOfMany
        assertSafeIdentifier(rel.relatedTable!, { context: 'aggregate related table' })
        assertSafeIdentifier(rel.foreignKey, { context: 'aggregate FK' })
        const qFk = q(rel.foreignKey)
        const whereParts = [`r.${qFk} IN (${placeholders})`]
        sqlParams = [...keyChunk]

        if (rel.morphTypeColumn && rel.morphTypeValues?.length) {
          assertSafeIdentifier(rel.morphTypeColumn, { context: 'aggregate morph type' })
          whereParts.push(`r.${q(rel.morphTypeColumn)} IN (${rel.morphTypeValues.map(() => '?').join(', ')})`)
          sqlParams.push(...rel.morphTypeValues)
        }

        if (constraintWhere) {
          whereParts.push(`(${constraintWhere})`)
          sqlParams.push(...constraintParams)
        }

        sql = `SELECT r.${qFk} AS __group_key, ${aggExpr} AS __agg_val FROM ${q(rel.relatedTable!)} r WHERE ${whereParts.join(' AND ')} GROUP BY r.${qFk}`
      }

      aggRows.push(...await executeOrmSql(sql, sqlParams))
    }

    const map = new Map<string, unknown>()

    for (const row of aggRows) {
      map.set(String(row.__group_key), parseAggVal(spec.kind, row.__agg_val))
    }

    for (const inst of instances) {
      const pKey = getRawAttr(inst, parentKeyCol)
      const val = pKey != null && map.has(String(pKey)) ? map.get(String(pKey)) : defaultValueFor(spec.kind)
      setAggAttr(inst, spec.alias, val)
    }
  }

  if (specs.length === 1) {
    await processSpec(specs[0]!)
    return
  }

  await Promise.all(specs.map(processSpec))
}

// =============================================================================
// Relationship Existence SQL Builder (has / doesntHave / whereHas / orWhereHas)
// =============================================================================

export interface ExistsClauseResult {
  sql: string
  params: unknown[]
}

/**
 * Build a SQL `EXISTS (...)`, `NOT EXISTS (...)`, or `(SELECT COUNT(*) ...) <op> ?`
 * clause for relationship existence queries on `ModelQueryBuilder`.
 * Supports nested dot-paths (e.g. `posts.comments`).
 */
export function buildRelationExistsClause(
  parentDefinition: OrmRelationModelDef,
  relationPath: string,
  options: {
    callback?: WithConstraint
    operator?: string
    count?: number
    negate?: boolean
    outerTableAlias?: string
  } = {},
): ExistsClauseResult {
  const segments = relationPath.split('.').map(s => s.trim()).filter(Boolean)
  if (segments.length === 0)
    throw new Error('[ORM] Relation name cannot be empty in has/whereHas')

  const head = segments[0]!
  const rest = segments.slice(1).join('.')

  const rel = resolveOrmRelation(parentDefinition, head)
  if (!rel)
    throw new Error(`[ORM] Unknown relation '${head}' on model '${parentDefinition.name}'`)

  const outerTable = options.outerTableAlias ?? parentDefinition.table ?? ''
  assertSafeIdentifier(outerTable, { context: 'whereHas outer table' })

  const relatedModel = rel.relatedModelName ? resolveRegisteredModel(rel.relatedModelName) : undefined
  const relatedDef = getDefinitionOf(relatedModel)
  const relatedTable = rel.relatedTable!
  assertSafeIdentifier(relatedTable, { context: 'whereHas related table' })

  const dialect = getDatabaseDialect()
  const q = (ident: string) => quoteSqlIdent(ident, dialect)

  // Use a unique depth-qualified alias whenever self-referencing (including 3+ levels deep
  // like `parent.parent.parent`) so nested EXISTS subqueries never collide on the same alias.
  const isSelfRef = relatedTable === outerTable || outerTable.startsWith(`${relatedTable}_rel`)
  const aliasDepthMatch = outerTable.match(/_rel_(\d+)$/)
  const nextDepth = aliasDepthMatch ? Number(aliasDepthMatch[1]) + 1 : 1
  const innerRef = isSelfRef ? `${relatedTable}_rel_${nextDepth}` : relatedTable
  const qOuter = q(outerTable)
  const qInner = q(innerRef)
  const fromClause = isSelfRef ? `${q(relatedTable)} AS ${qInner}` : q(relatedTable)

  const whereParts: string[] = []
  const params: unknown[] = []
  let joinClause = ''

  if (rel.type === 'belongsTo') {
    assertSafeIdentifier(rel.localKey, { context: 'whereHas owner key' })
    assertSafeIdentifier(rel.foreignKey, { context: 'whereHas FK' })
    whereParts.push(`${qInner}.${q(rel.localKey)} = ${qOuter}.${q(rel.foreignKey)}`)
  }
  else if (rel.type === 'belongsToMany' || rel.type === 'morphToMany' || rel.type === 'morphedByMany') {
    assertSafeIdentifier(rel.pivotTable!, { context: 'whereHas pivot table' })
    assertSafeIdentifier(rel.pivotFkParent!, { context: 'whereHas pivot parent FK' })
    assertSafeIdentifier(rel.pivotFkRelated!, { context: 'whereHas pivot related FK' })
    const relPk = rel.relatedPrimaryKey || 'id'
    assertSafeIdentifier(relPk, { context: 'whereHas related PK' })
    const qPivot = q(rel.pivotTable!)
    joinClause = ` INNER JOIN ${qPivot} ON ${qPivot}.${q(rel.pivotFkRelated!)} = ${qInner}.${q(relPk)}`
    whereParts.push(`${qPivot}.${q(rel.pivotFkParent!)} = ${qOuter}.${q(rel.localKey)}`)

    if ((rel.type === 'morphToMany' || rel.type === 'morphedByMany') && rel.morphTypeColumn && rel.morphTypeValues?.length) {
      assertSafeIdentifier(rel.morphTypeColumn, { context: 'whereHas morph type' })
      whereParts.push(`${qPivot}.${q(rel.morphTypeColumn)} IN (${rel.morphTypeValues.map(() => '?').join(', ')})`)
      params.push(...rel.morphTypeValues)
    }
  }
  else if (rel.type === 'hasManyThrough' || rel.type === 'hasOneThrough') {
    assertSafeIdentifier(rel.throughTable!, { context: 'whereHas through table' })
    assertSafeIdentifier(rel.throughForeignKey!, { context: 'whereHas through FK' })
    assertSafeIdentifier(rel.throughLocalKey!, { context: 'whereHas through local key' })
    assertSafeIdentifier(rel.targetForeignKey!, { context: 'whereHas target FK' })
    const qThrough = q(rel.throughTable!)
    joinClause = ` INNER JOIN ${qThrough} ON ${qThrough}.${q(rel.throughLocalKey!)} = ${qInner}.${q(rel.targetForeignKey!)}`
    whereParts.push(`${qThrough}.${q(rel.throughForeignKey!)} = ${qOuter}.${q(rel.localKey)}`)
    const throughScope = throughTableScopeClauses(rel.throughTable!, qThrough, dialect)
    whereParts.push(...throughScope.clauses)
    params.push(...throughScope.params)
  }
  else {
    // hasMany, hasOne, morphMany, morphOne, hasOneOfMany
    assertSafeIdentifier(rel.foreignKey, { context: 'whereHas FK' })
    assertSafeIdentifier(rel.localKey, { context: 'whereHas local key' })
    whereParts.push(`${qInner}.${q(rel.foreignKey)} = ${qOuter}.${q(rel.localKey)}`)

    if (rel.morphTypeColumn && rel.morphTypeValues?.length) {
      assertSafeIdentifier(rel.morphTypeColumn, { context: 'whereHas morph type' })
      whereParts.push(`${qInner}.${q(rel.morphTypeColumn)} IN (${rel.morphTypeValues.map(() => '?').join(', ')})`)
      params.push(...rel.morphTypeValues)
    }
  }

  // If nested dot path (e.g. `posts.comments`), recurse into nested EXISTS; otherwise apply callback
  if (rest) {
    if (!relatedDef)
      throw new Error(`[ORM] Cannot resolve nested relation '${rest}' — model '${rel.relatedModelName}' is not registered`)

    if (modelHasSoftDeletes(relatedDef))
      whereParts.push(`${qInner}.${q('deleted_at')} IS NULL`)
    const nested = buildRelationExistsClause(relatedDef, rest, {
      callback: options.callback,
      operator: '>=',
      count: 1,
      negate: false,
      outerTableAlias: innerRef,
    })
    whereParts.push(nested.sql)
    params.push(...nested.params)
  }
  else if (relatedModel) {
    const { whereSql, params: cbParams } = extractConstraintWhere(relatedModel, options.callback)

    if (whereSql) {
      whereParts.push(`(${qualifySqlWhereColumns(whereSql, innerRef, dialect)})`)
      params.push(...cbParams)
    }
  }

  const whereStr = whereParts.join(' AND ')
  const op = options.operator ?? '>='
  const count = options.count ?? 1

  if (options.negate) {
    return {
      sql: `NOT EXISTS (SELECT 1 FROM ${fromClause}${joinClause} WHERE ${whereStr})`,
      params,
    }
  }

  if (op === '>=' && count === 1) {
    return {
      sql: `EXISTS (SELECT 1 FROM ${fromClause}${joinClause} WHERE ${whereStr})`,
      params,
    }
  }

  assertSafeOperator(op, 'has/whereHas count operator')
  return {
    sql: `(SELECT COUNT(*) FROM ${fromClause}${joinClause} WHERE ${whereStr}) ${op} ?`,
    params: [...params, count],
  }
}

// =============================================================================
// Parent Timestamp Touching (`touch()` & `touches`)
// =============================================================================

export async function touchInstance(
  instance: OrmInstanceLike,
  definition: OrmRelationModelDef,
  attribute: string = 'updated_at',
): Promise<boolean> {
  const pk = definition.primaryKey || 'id'
  const id = getRawAttr(instance, pk)
  if (id == null) return false

  const col = snakeCase(attribute)
  const table = definition.table ?? ''
  assertSafeIdentifier(table, { context: 'touch table' })
  assertSafeIdentifier(col, { context: 'touch column' })
  assertSafeIdentifier(pk, { context: 'touch primaryKey' })

  const dialect = getDatabaseDialect()
  const q = (ident: string) => quoteSqlIdent(ident, dialect)
  const now = sqlDateTime()
  await executeOrmWrite(`UPDATE ${q(table)} SET ${q(col)} = ? WHERE ${q(pk)} = ?`, [now, id])

  if (instance?._attributes && typeof instance._attributes === 'object') {
    instance._attributes[col] = now
  }

  await touchParents(definition, instance)
  return true
}

export async function touchParents(
  definition: OrmRelationModelDef,
  rowOrInstance: OrmInstanceLike | null | undefined,
  visited: Set<string> = new Set(),
): Promise<void> {
  const touches = definition?.touches as readonly string[] | undefined
  if (!Array.isArray(touches) || touches.length === 0 || !rowOrInstance) return

  const selfTable = definition?.table ?? definition?.name ?? ''
  const selfPk = definition?.primaryKey || 'id'
  const selfId = getRawAttr(rowOrInstance, selfPk)
  if (selfTable && selfId != null)
    visited.add(`${selfTable}:${String(selfId)}`)

  const now = sqlDateTime()

  for (const relationName of touches) {
    const rel = resolveOrmRelation(definition, relationName)
    if (!rel) continue

    if (rel.type === 'belongsTo') {
      const parentId = getRawAttr(rowOrInstance, rel.foreignKey)
      if (parentId == null) continue

      const parentModel = rel.relatedModelName ? resolveRegisteredModel(rel.relatedModelName) : undefined
      const parentDef = getDefinitionOf(parentModel)
      const parentTable = parentDef?.table ?? rel.relatedTable
      const parentPk = parentDef?.primaryKey ?? rel.localKey
      if (!parentTable) continue

      const visitKey = `${parentTable}:${String(parentId)}`
      if (visited.has(visitKey)) continue

      visited.add(visitKey)

      assertSafeIdentifier(parentTable, { context: 'touches parent table' })
      assertSafeIdentifier(parentPk, { context: 'touches parent pk' })
      const dialect = getDatabaseDialect()
      const q = (ident: string) => quoteSqlIdent(ident, dialect)
      await executeOrmWrite(`UPDATE ${q(parentTable)} SET ${q('updated_at')} = ? WHERE ${q(parentPk)} = ?`, [now, parentId])
      // Also cascade if the parent itself declares `touches`
      if (parentDef?.touches?.length && parentModel?.find) {
        const parentRow = await parentModel.find(parentId)
        if (parentRow) await touchParents(parentDef, parentRow, visited)
      }
    }
    else if (rel.type === 'morphTo') {
      const typeVal = getRawAttr(rowOrInstance, rel.morphTypeColumn!)
      const idVal = getRawAttr(rowOrInstance, rel.morphIdColumn!)
      if (typeVal == null || idVal == null) continue

      const parentModel = resolveMorphTargetModel(String(typeVal), rel.morphMap, 'write')
      const parentDef = getDefinitionOf(parentModel)
      if (!parentDef?.table) continue

      const visitKey = `${parentDef.table}:${String(idVal)}`
      if (visited.has(visitKey)) continue

      visited.add(visitKey)

      const parentPk = parentDef.primaryKey || 'id'
      assertSafeIdentifier(parentDef.table, { context: 'touches morph parent table' })
      assertSafeIdentifier(parentPk, { context: 'touches morph parent pk' })
      const dialect = getDatabaseDialect()
      const q = (ident: string) => quoteSqlIdent(ident, dialect)
      await executeOrmWrite(`UPDATE ${q(parentDef.table)} SET ${q('updated_at')} = ? WHERE ${q(parentPk)} = ?`, [now, idVal])

      if (parentDef?.touches?.length && parentModel?.find) {
        const parentRow = await parentModel.find(idVal)
        if (parentRow) await touchParents(parentDef, parentRow, visited)
      }
    }
  }
}
