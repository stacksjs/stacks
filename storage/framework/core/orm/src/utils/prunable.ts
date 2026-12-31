import { log } from '@stacksjs/logging/runtime'
import { db, mutationCount, sqlDateTime } from '@stacksjs/database/runtime'
import { assertSafeIdentifier, getModelRegistry } from '@stacksjs/query-builder'
import { executeOrmWrite } from '../relations-runtime'

function extractTopLevelWhereClause(sql: string): string | null {
  const findKeyword = (keywordRe: RegExp, startFrom = 0): { index: number, length: number } | null => {
    let depth = 0
    let inSingle = false
    let inDouble = false
    let inBacktick = false

    for (let i = startFrom; i < sql.length; i++) {
      const ch = sql[i]!

      if (inSingle) {
        if (ch === '\'' && sql[i + 1] === '\'') { i++; continue }
        if (ch === '\'') inSingle = false
        continue
      }

      if (inDouble) {
        if (ch === '"' && sql[i + 1] === '"') { i++; continue }
        if (ch === '"') inDouble = false
        continue
      }

      if (inBacktick) {
        if (ch === '`' && sql[i + 1] === '`') { i++; continue }
        if (ch === '`') inBacktick = false
        continue
      }

      if (ch === '\'') { inSingle = true; continue }
      if (ch === '"') { inDouble = true; continue }
      if (ch === '`') { inBacktick = true; continue }
      if (ch === '(') { depth++; continue }
      if (ch === ')') { if (depth > 0) depth--; continue }

      if (depth === 0) {
        const prev = i > 0 ? sql[i - 1]! : ' '
        if (/[A-Za-z0-9_$]/.test(prev)) continue

        keywordRe.lastIndex = i
        const m = keywordRe.exec(sql)
        if (m && m.index === i) return { index: i, length: m[0].length }
      }
    }

    return null
  }
  const whereHit = findKeyword(/WHERE(?=\s|\()/iy)
  if (!whereHit) return null

  const start = whereHit.index + whereHit.length
  const endHit = findKeyword(/(?:GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET|FOR\s+UPDATE|FOR\s+SHARE)(?=\s|$)/iy, start)
  const slice = (endHit ? sql.slice(start, endHit.index) : sql.slice(start)).trim()
  return slice || null
}

export interface PrunableQueryLike {
  where: (...args: unknown[]) => PrunableQueryLike
  withTrashed?: () => PrunableQueryLike
  orderBy: (column: string, direction?: 'asc' | 'desc') => PrunableQueryLike
  limit: (count: number) => PrunableQueryLike
  get: () => Promise<Array<PrunableRecordLike>>
  count?: () => Promise<number | Record<string, unknown>>
  toSql?: () => { sql: string, params: unknown[] }
  select?: (column: string) => PrunableQueryLike
  execute?: () => Promise<unknown>
}

export interface PrunableRecordLike {
  forceDelete?: () => Promise<unknown>
  delete?: () => Promise<unknown>
  _attributes?: Record<string, unknown>
  [key: string]: unknown
}

export interface PrunableModelDefinitionLike {
  name?: string
  table?: string
  primaryKey?: string
  pruning?: (record: PrunableRecordLike) => void | Promise<void>
  traits?: Record<string, unknown> & {
    useSoftDeletes?: unknown
    softDeletable?: unknown
    prunable?: boolean | PrunableOptions
  }
}

export interface PrunableModelLike {
  getDefinition?: () => PrunableModelDefinitionLike
  definition?: PrunableModelDefinitionLike
  query?: () => PrunableQueryLike
  pruning?: (record: PrunableRecordLike) => void | Promise<void>
  delete?: (id: unknown) => Promise<unknown>
  forceDelete?: (id: unknown) => Promise<unknown>
}

export interface PrunableOptions {
  olderThanDays?: number
  column?: string
  query?: (qb: PrunableQueryLike) => PrunableQueryLike | void
  /** Batch size when chunking model records during `prunable()`. Default 1000. */
  chunkSize?: number
  /** Count records that would be pruned without deleting anything. */
  pretend?: boolean
  /** Callback invoked for each record right before it is deleted (not called by `massPrunable`). */
  pruning?: (model: PrunableRecordLike) => void | Promise<void>
  /** Explicit model reference when calling `prunable(tableName, { model })`. */
  model?: PrunableModelLike
  /** Use bulk SQL delete instead of per-model deletion. */
  mass?: boolean
}

export interface PruneModelResult {
  model: string
  table: string
  pruned: number
  pretend: boolean
  mass: boolean
}

export interface PruneAllOptions {
  /** Specific models to prune. Defaults to all registered models declaring `traits.prunable`. */
  models?: Array<PrunableModelLike>
  /** Count matching records without deleting them. */
  pretend?: boolean
  /** Force mass pruning (bulk SQL delete) for all models. */
  mass?: boolean
  /** Chunk size for model-by-model deletion. */
  chunkSize?: number
}

export interface PruneAllResult {
  totalPruned: number
  results: PruneModelResult[]
}

function getModelDef(model: unknown): PrunableModelDefinitionLike | undefined {
  if (!model || typeof model !== 'object') return undefined

  const candidate = model as PrunableModelLike
  return candidate.getDefinition?.() ?? candidate.definition ?? (candidate as PrunableModelDefinitionLike)
}

function findRegisteredModelForTable(tableName: string): PrunableModelLike | undefined {
  try {
    const registry = getModelRegistry()

    for (const model of Object.values(registry)) {
      const def = getModelDef(model)
      if (def?.table === tableName)
        return model as unknown as PrunableModelLike
    }
  }
  catch {
    // Model registry unavailable
  }

  return undefined
}

function cutoffIso(olderThanDays: number): string {
  const cutoffDate = new Date()
  cutoffDate.setDate(cutoffDate.getDate() - olderThanDays)
  return sqlDateTime(cutoffDate)
}

/**
 * Prune old records from a model or table.
 *
 * When a model is provided (or registered for `tableName`), records are fetched
 * in chunks and deleted individually through the model so `pruning()` callbacks
 * and `deleting` / `deleted` lifecycle events fire. For raw tables with no
 * registered model, deletes directly via SQL while still supporting `pretend`
 * and `pruning()` callbacks.
 */
export async function prunable(
  tableOrModel: string | PrunableModelLike,
  options: PrunableOptions = {},
): Promise<number> {
  const isModelInput = typeof tableOrModel !== 'string'
  const targetModel: PrunableModelLike | undefined = isModelInput
    ? tableOrModel
    : (options.model ?? findRegisteredModelForTable(tableOrModel))
  const def = getModelDef(targetModel)
  const tableName = isModelInput ? String(def?.table ?? '') : tableOrModel

  if (!tableName)
    throw new Error('[ORM] prunable() requires a table name or a defined model')

  const {
    olderThanDays = 30,
    column = 'created_at',
    query,
    chunkSize = 1000,
    pretend = false,
  } = options

  const pruningCallback: ((model: PrunableRecordLike) => void | Promise<void>) | undefined = options.pruning
    ?? (typeof targetModel?.pruning === 'function' ? targetModel.pruning : undefined)
    ?? (typeof def?.pruning === 'function' ? def.pruning : undefined)
    ?? (typeof def?.traits?.prunable === 'object' ? def.traits.prunable?.pruning : undefined)

  try {
    // Model-aware chunked pruning: fires `pruning()` callback and model `deleting`/`deleted` events.
    if (targetModel && typeof targetModel.query === 'function') {
      const pk = def?.primaryKey || 'id'
      const hasSoftDeletes = Boolean(def?.traits?.useSoftDeletes || def?.traits?.softDeletable)
      const cutoff = cutoffIso(olderThanDays)

      const buildBaseQuery = () => {
        let qb = targetModel.query!()
        if (hasSoftDeletes && typeof qb.withTrashed === 'function')
          qb = qb.withTrashed()

        if (query) {
          qb = query(qb) ?? qb
        }
        else {
          qb = qb.where(column, '<', cutoff)
        }

        return qb
      }

      if (pretend) {
        const count = Number(await buildBaseQuery().count?.()) || 0
        log.info(`[pretend] Would prune ${count} records from ${tableName}`)
        return count
      }

      let deletedTotal = 0
      let lastId: unknown
      const effectiveChunkSize = Math.max(1, Math.trunc(chunkSize))

      for (;;) {
        let batchQb = buildBaseQuery()
        if (lastId !== undefined)
          batchQb = batchQb.where(pk, '>', lastId)
        const rows: PrunableRecordLike[] = (await batchQb.orderBy(pk, 'asc').limit(effectiveChunkSize).get()) ?? []
        if (rows.length === 0) break

        for (const record of rows) {
          if (pruningCallback)
            await pruningCallback(record)

          let deleted = false

          if (hasSoftDeletes && typeof record?.forceDelete === 'function') {
            deleted = Boolean(await record.forceDelete())
          }
          else if (typeof record?.delete === 'function') {
            deleted = Boolean(await record.delete())
          }
          else {
            const id = record?.[pk] ?? record?._attributes?.[pk]

            if (id != null) {
              const delFn = hasSoftDeletes && typeof targetModel.forceDelete === 'function'
                ? targetModel.forceDelete
                : targetModel.delete
              if (typeof delFn === 'function')
                deleted = Boolean(await delFn.call(targetModel, id))
            }
          }

          if (deleted) deletedTotal++
        }

        const nextLast = rows.at(-1)?.[pk] ?? rows.at(-1)?._attributes?.[pk]
        if (rows.length < effectiveChunkSize || nextLast === undefined || nextLast === lastId)
          break

        lastId = nextLast
      }

      log.info(`Pruned ${deletedTotal} records from ${tableName}`)
      return deletedTotal
    }

    // Fallback for raw table names without a registered model
    if (pretend) {
      let qb = db.selectFrom(tableName) as unknown as PrunableQueryLike
      if (query) qb = query(qb) ?? qb
      else qb = qb.where(column, '<', cutoffIso(olderThanDays))
      const rows = (await qb.execute?.()) as unknown[]
      return Array.isArray(rows) ? rows.length : 0
    }

    if (pruningCallback) {
      let qb = db.selectFrom(tableName) as unknown as PrunableQueryLike
      if (query) qb = query(qb) ?? qb
      else qb = qb.where(column, '<', cutoffIso(olderThanDays))
      const rows = (await qb.execute?.()) as Array<PrunableRecordLike>
      let deletedTotal = 0

      for (const row of rows) {
        await pruningCallback(row)

        if (row.id != null) {
          deletedTotal += mutationCount(await db.deleteFrom(tableName).where('id', '=', row.id).execute())
        }
      }

      log.info(`Pruned ${deletedTotal} records from ${tableName}`)
      return deletedTotal
    }

    return await massPrunable(tableName, options)
  }
  catch (error) {
    log.error(`Failed to prune ${tableName}:`, error)
    throw error
  }
}

/**
 * Mass prune old records from a model or table using a bulk SQL DELETE (no per-row model events).
 */
export async function massPrunable(
  tableOrModel: string | PrunableModelLike,
  options: PrunableOptions = {},
): Promise<number> {
  const isModelInput = typeof tableOrModel !== 'string'
  const targetModel: PrunableModelLike | undefined = isModelInput ? tableOrModel : options.model
  const def = getModelDef(targetModel)
  const tableName = isModelInput ? String(def?.table ?? '') : tableOrModel

  if (!tableName)
    throw new Error('[ORM] massPrunable() requires a table name or a defined model')

  const { olderThanDays = 30, column = 'created_at', query, pretend = false } = options

  try {
    // When given a model, build the WHERE clause through the model's query builder
    // and execute a single bulk SQL DELETE via the model's executor (no per-row events).
    if (targetModel && typeof targetModel.query === 'function') {
      assertSafeIdentifier(tableName, { context: 'massPrunable table' })
      const hasSoftDeletes = Boolean(def?.traits?.useSoftDeletes || def?.traits?.softDeletable)
      let qb = targetModel.query()
      if (hasSoftDeletes && typeof qb.withTrashed === 'function')
        qb = qb.withTrashed()
      if (query) qb = query(qb) ?? qb
      else qb = qb.where(column, '<', cutoffIso(olderThanDays))

      if (pretend) {
        const count = Number(await qb.count?.()) || 0
        log.info(`[pretend] Would mass-prune ${count} records from ${tableName}`)
        return count
      }

      const built = typeof qb.toSql === 'function' ? qb.toSql() : null
      if (!built) {
        throw new Error(`[ORM] massPrunable() requires query builder to expose toSql() for '${tableName}'`)
      }

      const whereSql = extractTopLevelWhereClause(built.sql)
      if (!whereSql) {
        throw new Error(`[ORM] massPrunable() refused unfiltered DELETE on '${tableName}' without a WHERE clause`)
      }

      const count = await executeOrmWrite(`DELETE FROM ${tableName} WHERE ${whereSql}`, built.params ?? [])
      log.info(`Pruned ${count} records from ${tableName}`)
      return count
    }

    if (pretend) {
      let qb = db.selectFrom(tableName) as unknown as PrunableQueryLike
      if (query) qb = query(qb) ?? qb
      else qb = qb.where(column, '<', cutoffIso(olderThanDays))

      if (typeof qb.count === 'function') {
        const count = Number(await qb.count()) || 0
        log.info(`[pretend] Would mass-prune ${count} records from ${tableName}`)
        return count
      }

      const rows = (await qb.select?.(column).execute?.()) as unknown[]
      const count = Array.isArray(rows) ? rows.length : 0
      log.info(`[pretend] Would mass-prune ${count} records from ${tableName}`)
      return count
    }

    if (query) {
      let qb = db.deleteFrom(tableName) as unknown as PrunableQueryLike
      qb = query(qb) ?? qb
      const count = mutationCount(await qb.execute?.())
      log.info(`Pruned ${count} records from ${tableName}`)
      return count
    }

    const result = await db
      .deleteFrom(tableName)
      .where(column, '<', cutoffIso(olderThanDays))
      .execute()

    const count = mutationCount(result)
    log.info(`Pruned ${count} records from ${tableName} older than ${olderThanDays} days`)
    return count
  }
  catch (error) {
    log.error(`Failed to prune ${tableName}:`, error)
    throw error
  }
}

/**
 * Get prunable configuration from a model's traits.
 */
export function getPrunableConfig(traits: Record<string, unknown>): PrunableOptions | null {
  if (!traits?.prunable)
    return null

  if (typeof traits.prunable === 'boolean')
    return { olderThanDays: 30, column: 'created_at' }

  return traits.prunable as PrunableOptions
}

/**
 * Run pruning across all prunable models (or an explicit list of models).
 * Designed for direct invocation by `buddy model:prune` and scheduled tasks.
 */
export async function pruneAllModels(options: PruneAllOptions = {}): Promise<PruneAllResult> {
  const candidates: PrunableModelLike[] = options.models
    ? [...options.models]
    : (Object.values(getModelRegistry()) as unknown as PrunableModelLike[])

  const results: PruneModelResult[] = []
  let totalPruned = 0

  for (const model of candidates) {
    const def = getModelDef(model)
    if (!def?.table) continue

    const config = getPrunableConfig(def.traits ?? {})
    if (!config) continue

    const useMass = Boolean(options.mass ?? config.mass ?? false)
    const runOptions: PrunableOptions = {
      ...config,
      pretend: Boolean(options.pretend),
      chunkSize: options.chunkSize ?? config.chunkSize,
      model,
    }

    const pruned = useMass
      ? await massPrunable(model, runOptions)
      : await prunable(model, runOptions)

    totalPruned += pruned
    results.push({
      model: String(def.name ?? def.table),
      table: String(def.table),
      pruned,
      pretend: Boolean(options.pretend),
      mass: useMass,
    })
  }

  return { totalPruned, results }
}
