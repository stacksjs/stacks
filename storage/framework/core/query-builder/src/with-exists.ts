import * as bunQueryBuilder from 'bun-query-builder'
import { assertSafeIdentifier } from './index'

export interface WithExistsSubqueryBuilder {
  select: (columns: string | string[]) => this
  selectRaw: (expression: unknown) => this
  where: (...args: unknown[]) => this
  orWhere?: (...args: unknown[]) => this
  whereIn: (column: string, values: unknown[]) => this
  whereNull: (column: string) => this
  whereNotNull?: (column: string) => this
  innerJoin: (table: string, first: string, operator: string, second: string) => this
  distinct?: () => this
  orderBy?: (...args: unknown[]) => this
  limit?: (count: number) => this
  execute: () => Promise<Record<string, unknown>[]>
  [key: string]: unknown
}

export type WithExistsConstraint<TBuilder = WithExistsSubqueryBuilder> = (qb: TBuilder) => unknown
export type WithExistsInput<TRelation extends string = string, TBuilder = WithExistsSubqueryBuilder> =
  | TRelation
  | `${TRelation} as ${string}`
  | readonly (TRelation | `${TRelation} as ${string}`)[]
  | Partial<Record<TRelation | `${TRelation} as ${string}`, WithExistsConstraint<TBuilder> | undefined>>

interface ParsedWithExistsSpec {
  relation: string
  alias: string
  constraint?: WithExistsConstraint
}

interface ResolvedQbRelation {
  type: 'hasMany' | 'hasOne' | 'belongsTo' | 'belongsToMany' | 'morphMany' | 'morphOne'
  relatedTable: string
  foreignKey: string
  localKey: string
  relatedKey?: string
  relatedSoftDeletes?: boolean
  relatedPrimaryKey?: string
  pivotTable?: string
  pivotFkParent?: string
  pivotFkRelated?: string
  morphTypeColumn?: string
  morphTypeValue?: string
}

function toExistsBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'bigint') return value !== 0n

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    return normalized !== '' && normalized !== '0' && normalized !== 'false' && normalized !== 'f'
  }

  return Boolean(value)
}

function toSnakeCase(str: string): string {
  return str
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

function singularizeSimple(name: string): string {
  if (name.endsWith('ies') && name.length > 3)
    return `${name.slice(0, -3)}y`
  if (name.endsWith('ses') || name.endsWith('xes') || name.endsWith('zes') || name.endsWith('ches') || name.endsWith('shes'))
    return name.slice(0, -2)
  if (name.endsWith('s') && !name.endsWith('ss') && name.length > 1)
    return name.slice(0, -1)

  return name
}

function parseWithExistsInputs(inputs: unknown[]): ParsedWithExistsSpec[] {
  const specs: ParsedWithExistsSpec[] = []
  const parseName = (raw: string): { relation: string, alias: string } => {
    const match = raw.trim().match(/^(\S+)\s+as\s+(\S+)$/i)

    if (match) {
      const relation = match[1]!
      const alias = match[2]!
      assertSafeIdentifier(alias, { context: 'withExists alias' })
      return { relation, alias }
    }

    const relation = raw.trim()
    const alias = `${toSnakeCase(relation)}_exists`
    assertSafeIdentifier(alias, { context: 'withExists alias' })
    return { relation, alias }
  }

  for (const input of inputs) {
    if (typeof input === 'string') {
      specs.push(parseName(input))
    }
    else if (Array.isArray(input)) {
      for (const item of input) {
        if (typeof item === 'string')
          specs.push(parseName(item))
      }
    }
    else if (input && typeof input === 'object') {
      for (const [key, constraint] of Object.entries(input as Record<string, WithExistsConstraint | undefined>)) {
        const parsed = parseName(key)
        specs.push({ ...parsed, constraint: typeof constraint === 'function' ? constraint : undefined })
      }
    }
  }

  return specs
}

interface RegisteredRelationEntry {
  model?: string
  relationName?: string
  foreignKey?: string
  firstForeignKey?: string
  relatedKey?: string
  secondForeignKey?: string
  table?: string
  pivotTable?: string
}

interface RegisteredModelDef {
  name?: string
  table?: string
  primaryKey?: string
  hasMany?: unknown
  hasOne?: unknown
  belongsTo?: unknown
  belongsToMany?: unknown
  traits?: {
    useSoftDeletes?: boolean
    softDeletable?: boolean
  }
}

interface RegisteredModelEntry extends RegisteredModelDef {
  getDefinition?: () => RegisteredModelDef
  definition?: RegisteredModelDef
}

interface WithExistsQueryBuilderLike {
  selectFrom?: (table: string, ...rest: unknown[]) => WithExistsSubqueryBuilder
  raw?: (sql: string) => unknown
  dialect?: string
  getRelationshipType?: (table: string, relation: string) => string | undefined
  getRelationshipTarget?: (table: string, relation: string) => string | undefined
}

function resolveModelRegistryRelation(table: string, relation: string): ResolvedQbRelation | null {
  const getRegistry = (bunQueryBuilder as { getModelRegistry?: () => Record<string, RegisteredModelEntry> }).getModelRegistry
  if (typeof getRegistry !== 'function') return null

  const registry = getRegistry()
  const models = Object.values(registry)
  const parentModel = models.find((m) => {
    const def = m?.getDefinition?.() ?? m?.definition ?? m
    return def?.table === table
  })
  if (!parentModel) return null

  const def = parentModel?.getDefinition?.() ?? parentModel?.definition ?? parentModel
  const pk = def.primaryKey || 'id'
  const normRel = toSnakeCase(relation)

  const findRelatedDef = (modelName: string): RegisteredModelDef | undefined => {
    const m = registry[modelName] ?? models.find(x => (x?.getDefinition?.() ?? x?.definition ?? x)?.name === modelName)
    return m?.getDefinition?.() ?? m?.definition ?? m
  }

  const checkList = (entries: unknown, type: 'hasMany' | 'hasOne' | 'belongsTo'): ResolvedQbRelation | null => {
    if (!entries) return null

    const pairs: Array<[string, string | RegisteredRelationEntry]> = Array.isArray(entries)
      ? entries.map((e: string | RegisteredRelationEntry): [string, string | RegisteredRelationEntry] => {
          const modelName = typeof e === 'string' ? e : (e?.model ?? '')
          const relName = typeof e === 'object' && e?.relationName
            ? e.relationName
            : (type === 'hasMany' ? `${toSnakeCase(modelName)}s` : toSnakeCase(modelName))
          return [relName, e]
        })
      : Object.entries(entries as Record<string, string | RegisteredRelationEntry>)

    for (const [key, entry] of pairs) {
      const modelName = typeof entry === 'string' ? entry : entry?.model
      if (!modelName) continue

      const candidates = new Set([
        key,
        toSnakeCase(key),
        toSnakeCase(modelName),
        `${toSnakeCase(modelName)}s`,
        singularizeSimple(toSnakeCase(key)),
        modelName.toLowerCase(),
      ])
      if (!candidates.has(relation) && !candidates.has(normRel)) continue

      const relDef = findRelatedDef(modelName)
      const relatedTable = relDef?.table ?? `${toSnakeCase(modelName)}s`
      const relatedPk = relDef?.primaryKey ?? 'id'
      const relatedSoftDeletes = Boolean(relDef?.traits?.useSoftDeletes || relDef?.traits?.softDeletable)

      if (type === 'belongsTo') {
        const fk = (typeof entry === 'object' && entry?.foreignKey) || `${toSnakeCase(modelName)}_id`
        return { type, relatedTable, foreignKey: fk, localKey: relatedPk, relatedSoftDeletes, relatedPrimaryKey: relatedPk }
      }

      const fk = (typeof entry === 'object' && entry?.foreignKey) || `${toSnakeCase(def.name ?? '')}_id`
      return { type, relatedTable, foreignKey: fk, localKey: pk, relatedSoftDeletes, relatedPrimaryKey: relatedPk }
    }

    return null
  }

  return checkList(def.hasMany, 'hasMany')
    ?? checkList(def.hasOne, 'hasOne')
    ?? checkList(def.belongsTo, 'belongsTo')
    ?? (() => {
      const btm = def.belongsToMany
      if (!btm) return null

      const pairs: Array<[string, string | RegisteredRelationEntry]> = Array.isArray(btm)
        ? btm.map((e: string | RegisteredRelationEntry): [string, string | RegisteredRelationEntry] => {
            const modelName = typeof e === 'string' ? e : (e?.model ?? '')
            return [`${toSnakeCase(modelName)}s`, e]
          })
        : Object.entries(btm as Record<string, string | RegisteredRelationEntry>)

      for (const [key, entry] of pairs) {
        const modelName = typeof entry === 'string' ? entry : entry?.model
        if (!modelName) continue

        const candidates = new Set([key, toSnakeCase(key), `${toSnakeCase(modelName)}s`, toSnakeCase(modelName)])
        if (!candidates.has(relation) && !candidates.has(normRel)) continue

        const relDef = findRelatedDef(modelName)
        const relatedTable = relDef?.table ?? `${toSnakeCase(modelName)}s`
        const relatedPk = relDef?.primaryKey ?? 'id'
        const relatedSoftDeletes = Boolean(relDef?.traits?.useSoftDeletes || relDef?.traits?.softDeletable)
        const p1 = singularizeSimple(table)
        const p2 = singularizeSimple(relatedTable)
        const pivotTable = (typeof entry === 'object' && (entry?.table || entry?.pivotTable)) || [p1, p2].sort().join('_')
        const pivotFkParent = (typeof entry === 'object' && (entry?.foreignKey || entry?.firstForeignKey)) || `${p1}_id`
        const pivotFkRelated = (typeof entry === 'object' && (entry?.relatedKey || entry?.secondForeignKey)) || `${p2}_id`
        return {
          type: 'belongsToMany',
          relatedTable,
          foreignKey: pivotFkParent,
          localKey: pk,
          relatedKey: relatedPk,
          relatedSoftDeletes,
          relatedPrimaryKey: relatedPk,
          pivotTable,
          pivotFkParent,
          pivotFkRelated,
        }
      }

      return null
    })()
}

function resolveQbRelation(qb: WithExistsQueryBuilderLike, table: string, relation: string): ResolvedQbRelation {
  const fromModels = resolveModelRegistryRelation(table, relation)
  if (fromModels) return fromModels

  if (typeof qb?.getRelationshipType === 'function' && typeof qb?.getRelationshipTarget === 'function') {
    const relType = qb.getRelationshipType(table, relation)
    const target = qb.getRelationshipTarget(table, relation)

    if (relType && target) {
      if (relType === 'belongsTo') {
        return {
          type: 'belongsTo',
          relatedTable: target,
          foreignKey: `${singularizeSimple(target)}_id`,
          localKey: 'id',
        }
      }

      if (relType === 'belongsToMany') {
        const p1 = singularizeSimple(table)
        const p2 = singularizeSimple(target)
        return {
          type: 'belongsToMany',
          relatedTable: target,
          foreignKey: `${p1}_id`,
          localKey: 'id',
          pivotTable: [p1, p2].sort().join('_'),
          pivotFkParent: `${p1}_id`,
          pivotFkRelated: `${p2}_id`,
        }
      }

      return {
        type: relType === 'hasOne' ? 'hasOne' : 'hasMany',
        relatedTable: target,
        foreignKey: `${singularizeSimple(table)}_id`,
        localKey: 'id',
      }
    }
  }

  // Conventional fallback: treat relation name as related table with `<singular(table)>_id`.
  assertSafeIdentifier(relation, { context: 'withExists relation' })
  return {
    type: 'hasMany',
    relatedTable: relation,
    foreignKey: `${singularizeSimple(table)}_id`,
    localKey: 'id',
  }
}

function quoteSqlIdentifier(ident: string, dialect?: string): string {
  const active = (dialect ?? (bunQueryBuilder as { config?: { dialect?: string } }).config?.dialect ?? 'sqlite').toLowerCase()
  if (active === 'mysql' || active === 'singlestore' || active === 'vitess')
    return `\`${ident.replace(/`/g, '``')}\``

  return `"${ident.replace(/"/g, '""')}"`
}

export function buildExistsSqlExpression(table: string, rel: ResolvedQbRelation, alias: string, dialect?: string): string {
  assertSafeIdentifier(table, { context: 'withExists table' })
  assertSafeIdentifier(rel.relatedTable, { context: 'withExists relatedTable' })
  assertSafeIdentifier(rel.foreignKey, { context: 'withExists foreignKey' })
  assertSafeIdentifier(rel.localKey, { context: 'withExists localKey' })
  assertSafeIdentifier(alias, { context: 'withExists alias' })

  const qTable = quoteSqlIdentifier(table, dialect)
  const qRelTable = quoteSqlIdentifier(rel.relatedTable, dialect)
  const qForeignKey = quoteSqlIdentifier(rel.foreignKey, dialect)
  const qLocalKey = quoteSqlIdentifier(rel.localKey, dialect)
  const qAlias = quoteSqlIdentifier(alias, dialect)

  // Alias the inner table when self-referencing so the subquery correlates against the outer table
  // rather than tautologically comparing the inner table to itself.
  const isSelfRef = rel.relatedTable === table
  const qInnerRef = isSelfRef ? quoteSqlIdentifier(`${rel.relatedTable}_exists_sub`, dialect) : qRelTable
  const fromClause = isSelfRef ? `${qRelTable} AS ${qInnerRef}` : qRelTable

  const relatedSoftDeletes = Boolean(rel.relatedSoftDeletes)
  const qDeletedAt = quoteSqlIdentifier('deleted_at', dialect)
  const softDeleteAnd = relatedSoftDeletes ? ` AND ${qInnerRef}.${qDeletedAt} IS NULL` : ''

  if (rel.type === 'belongsTo') {
    return `EXISTS (SELECT 1 FROM ${fromClause} WHERE ${qInnerRef}.${qLocalKey} = ${qTable}.${qForeignKey}${softDeleteAnd}) AS ${qAlias}`
  }

  if (rel.type === 'belongsToMany' && rel.pivotTable && rel.pivotFkParent && rel.pivotFkRelated) {
    assertSafeIdentifier(rel.pivotTable, { context: 'withExists pivotTable' })
    assertSafeIdentifier(rel.pivotFkParent, { context: 'withExists pivotFkParent' })
    assertSafeIdentifier(rel.pivotFkRelated, { context: 'withExists pivotFkRelated' })
    const qPivotTable = quoteSqlIdentifier(rel.pivotTable, dialect)
    const isSelfPivot = rel.pivotTable === table
    const qPivotRef = isSelfPivot ? quoteSqlIdentifier(`${rel.pivotTable}_pivot_sub`, dialect) : qPivotTable
    const pivotFrom = isSelfPivot ? `${qPivotTable} AS ${qPivotRef}` : qPivotTable
    const qPivotFkParent = quoteSqlIdentifier(rel.pivotFkParent, dialect)
    const relPk = rel.relatedPrimaryKey || rel.relatedKey || 'id'
    assertSafeIdentifier(relPk, { context: 'withExists related primaryKey' })
    const qPivotFkRelated = quoteSqlIdentifier(rel.pivotFkRelated, dialect)
    const qRelPk = quoteSqlIdentifier(relPk, dialect)
    return `EXISTS (SELECT 1 FROM ${pivotFrom} INNER JOIN ${fromClause} ON ${qInnerRef}.${qRelPk} = ${qPivotRef}.${qPivotFkRelated} WHERE ${qPivotRef}.${qPivotFkParent} = ${qTable}.${qLocalKey}${softDeleteAnd}) AS ${qAlias}`
  }

  return `EXISTS (SELECT 1 FROM ${fromClause} WHERE ${qInnerRef}.${qForeignKey} = ${qTable}.${qLocalKey}${softDeleteAnd}) AS ${qAlias}`
}

const WITH_EXISTS_IN_CHUNK_SIZE = 500

async function applyConstrainedWithExists(
  qb: WithExistsQueryBuilderLike,
  rows: Record<string, unknown>[],
  specs: Array<{ spec: ParsedWithExistsSpec, rel: ResolvedQbRelation }>,
): Promise<void> {
  if (rows.length === 0 || specs.length === 0 || typeof qb.selectFrom !== 'function') return

  for (const { spec, rel } of specs) {
    const parentKeyCol = rel.type === 'belongsTo' ? rel.foreignKey : rel.localKey
    const parentKeys = [...new Set(rows.map(r => r?.[parentKeyCol]).filter(v => v != null))]

    if (parentKeys.length === 0) {
      for (const row of rows) row[spec.alias] = false
      continue
    }

    const present = new Set<string>()

    for (let start = 0; start < parentKeys.length; start += WITH_EXISTS_IN_CHUNK_SIZE) {
      const keyChunk = parentKeys.slice(start, start + WITH_EXISTS_IN_CHUNK_SIZE)
      let sub: WithExistsSubqueryBuilder
      let matchCol: string

      if (rel.type === 'belongsTo') {
        matchCol = rel.localKey
        sub = qb.selectFrom(rel.relatedTable).whereIn(rel.localKey, keyChunk)
        if (typeof sub.select === 'function')
          sub = sub.select([matchCol])
      }
      else if (rel.type === 'belongsToMany' && rel.pivotTable && rel.pivotFkParent && rel.pivotFkRelated) {
        const relatedPk = rel.relatedKey || 'id'
        assertSafeIdentifier(rel.relatedTable, { context: 'withExists relatedTable' })
        assertSafeIdentifier(relatedPk, { context: 'withExists relatedKey' })
        assertSafeIdentifier(rel.pivotTable, { context: 'withExists pivotTable' })
        assertSafeIdentifier(rel.pivotFkParent, { context: 'withExists pivotFkParent' })
        assertSafeIdentifier(rel.pivotFkRelated, { context: 'withExists pivotFkRelated' })
        sub = qb.selectFrom(rel.relatedTable)
          .innerJoin(rel.pivotTable, `${rel.pivotTable}.${rel.pivotFkRelated}`, '=', `${rel.relatedTable}.${relatedPk}`)
          .whereIn(`${rel.pivotTable}.${rel.pivotFkParent}`, keyChunk)
          .select([`${rel.pivotTable}.${rel.pivotFkParent} as __exists_parent_key`])
        matchCol = '__exists_parent_key'
      }
      else {
        matchCol = rel.foreignKey
        sub = qb.selectFrom(rel.relatedTable).whereIn(rel.foreignKey, keyChunk)
        if (typeof sub.select === 'function')
          sub = sub.select([matchCol])
      }

      if (rel.relatedSoftDeletes)
        sub = sub.whereNull(`${rel.relatedTable}.deleted_at`)

      if (typeof sub.distinct === 'function')
        sub = sub.distinct()

      if (spec.constraint) {
        const constrained = spec.constraint(sub)
        if (constrained && typeof constrained === 'object') sub = constrained as WithExistsSubqueryBuilder
      }

      const matchedRows = await sub.execute()

      if (Array.isArray(matchedRows)) {
        for (const matched of matchedRows) {
          if (matched && matched[matchCol] != null)
            present.add(String(matched[matchCol]))
        }
      }
    }

    for (const row of rows) {
      const keyVal = row[parentKeyCol]
      row[spec.alias] = keyVal != null && present.has(String(keyVal))
    }
  }
}

const WITH_EXISTS_ENHANCED = Symbol.for('stacks.qb.withExistsEnhanced')

/**
 * Attach `.withExists(...)` onto a `SelectQueryBuilder` instance so raw query
 * builder queries can project boolean `<relation>_exists` flags matching
 * `withCount` / `withSum` / `withAvg` / `withMin` / `withMax`.
 */
export function attachWithExistsToQueryBuilder<T extends object>(qb: T): T {
  const target = qb as WithExistsQueryBuilderLike & Record<symbol, unknown>
  if (!qb || typeof qb !== 'object' || target[WITH_EXISTS_ENHANCED])
    return qb

  const originalSelectFrom = target.selectFrom
  if (typeof originalSelectFrom !== 'function')
    return qb

  target.selectFrom = function (this: unknown, table: string, ...rest: unknown[]) {
    const selectBuilder = originalSelectFrom.call(this, table, ...rest) as WithExistsSubqueryBuilder & Record<string, unknown>
    if (!selectBuilder || typeof selectBuilder !== 'object')
      return selectBuilder

    const sqlAliases: string[] = []
    const sqlExpressions: string[] = []
    const constrainedSpecs: Array<{ spec: ParsedWithExistsSpec, rel: ResolvedQbRelation }> = []
    let terminalsPatched = false
    let flushedExpressionCount = 0
    const normalizedRows = new WeakSet<object>()

    const flushSqlExpressions = () => {
      if (flushedExpressionCount >= sqlExpressions.length) return

      const pending = sqlExpressions.slice(flushedExpressionCount)
      flushedExpressionCount = sqlExpressions.length
      if (typeof target.raw === 'function')
        selectBuilder.selectRaw(target.raw(pending.join(', ')))
    }

    const normalizeRows = (result: unknown): unknown => {
      const applyAliases = (row: unknown) => {
        if (!row || typeof row !== 'object') return

        const rec = row as Record<string, unknown>

        for (const alias of sqlAliases) {
          if (alias in rec)
            rec[alias] = toExistsBoolean(rec[alias])
        }
      }

      if (constrainedSpecs.length > 0) {
        const allRows = Array.isArray(result) ? result : (result && typeof result === 'object' ? [result] : [])
        const pendingRows = (allRows as Record<string, unknown>[]).filter((row) => {
          if (!row || typeof row !== 'object' || normalizedRows.has(row)) return false

          normalizedRows.add(row)
          return true
        })
        if (pendingRows.length === 0) return result

        return applyConstrainedWithExists(target, pendingRows, constrainedSpecs).then(() => {
          for (const row of pendingRows) applyAliases(row)
          return result
        })
      }

      if (Array.isArray(result)) {
        for (const row of result) applyAliases(row)
      }
      else {
        applyAliases(result)
      }

      return result
    }

    const patchTerminals = () => {
      if (terminalsPatched) return

      terminalsPatched = true
      const builderRecord = selectBuilder as Record<string, unknown>

      for (const inspectMethod of ['toSQL', 'toSql'] as const) {
        const origInspect = builderRecord[inspectMethod]
        if (typeof origInspect !== 'function') continue

        builderRecord[inspectMethod] = function (this: unknown, ...args: unknown[]) {
          flushSqlExpressions()
          return (origInspect as (...a: unknown[]) => unknown).apply(this, args)
        }
      }

      for (const terminal of ['execute', 'executeTakeFirst', 'executeTakeFirstOrThrow', 'get', 'first', 'firstOrFail'] as const) {
        const orig = builderRecord[terminal]
        if (typeof orig !== 'function') continue

        builderRecord[terminal] = function (this: unknown, ...args: unknown[]) {
          flushSqlExpressions()
          const out = (orig as (...a: unknown[]) => unknown).apply(this, args)
          if (out && typeof (out as PromiseLike<unknown>).then === 'function')
            return (out as Promise<unknown>).then(normalizeRows)
          return normalizeRows(out)
        }
      }
    }

    selectBuilder.withExists = function (...inputs: unknown[]) {
      const specs = parseWithExistsInputs(inputs)
      if (specs.length === 0) return selectBuilder
      patchTerminals()

      for (const spec of specs) {
        const rel = resolveQbRelation(target, table, spec.relation)

        if (spec.constraint) {
          constrainedSpecs.push({ spec, rel })
        }
        else {
          const dialect = typeof target.dialect === 'string' ? target.dialect : undefined
          const expr = buildExistsSqlExpression(table, rel, spec.alias, dialect)
          sqlExpressions.push(expr)
          sqlAliases.push(spec.alias)
        }
      }
      return selectBuilder
    }

    return selectBuilder
  }

  Object.defineProperty(qb, WITH_EXISTS_ENHANCED, { value: true, enumerable: false })
  return qb
}
