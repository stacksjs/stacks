import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { response as routerResponse } from '@stacksjs/router'
import { safeGet } from '../../../../resources/functions/dashboard/data'
import { resolveDashboardModel } from '../../../../resources/functions/dashboard/model-access'
import { hiddenModelColumns } from '../../../../resources/functions/dashboard/model-columns'
import { dashboardOperationalError } from '../dashboard-response'
import { applyModelFilters, type ModelFilterValue, modelFilters, parseFilters, withStoredChoices } from './model-filters'
import { isUnmigratedTable } from './model-migration'
import { isValidModelSlug, modelColumnLabel, modelSchemaColumns, slugToPascal } from './model-write'
import { searchColumnsFor } from './ModelShowAction'

export type ModelExportFormat = 'csv' | 'ndjson'

const DEFAULT_EXPORT_LIMIT = 1000
const MAX_EXPORT_LIMIT = 10_000
const FORMULA_PREFIX = /^[\t\r ]*[=+\-@\t\r]/

function pascalToSnake(str: string): string {
  return str.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
}

function pluralize(word: string): string {
  if (word.endsWith('y') && !/[aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`
  if (/(?:s|x|ch|sh)$/.test(word)) return `${word}es`
  return `${word}s`
}

function isSafeColumn(name: string, allowed: Set<string>): boolean {
  return /^[A-Za-z_]\w*$/.test(name) && allowed.has(name)
}

function queryValue(request: RequestInstance, key: string, fallback = ''): string {
  const value = request.get<unknown>(key, fallback)
  if (Array.isArray(value))
    return value.length > 0 ? String(value[0]) : fallback
  return value == null ? fallback : String(value)
}

/**
 * Neutralize spreadsheet formula-injection payloads (OWASP CSV Injection) and
 * apply RFC 4180 CSV quoting.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined)
    return ''

  let raw: string
  if (value instanceof Date) {
    raw = value.toISOString()
  }
  else if (typeof value === 'object') {
    try {
      raw = JSON.stringify(value)
    }
    catch {
      raw = String(value)
    }
  }
  else {
    raw = String(value)
  }

  // Neutralize values that spreadsheet engines evaluate as formulas (`=`, `+`, `-`, `@`, tab, CR).
  // Allow plain negative finite numbers (e.g. `-42`, `-12.50`) so numeric columns stay intact.
  const isPlainNegativeNumber = /^-\d+(?:\.\d+)?$/.test(raw.trim())
  const safe = !isPlainNegativeNumber && FORMULA_PREFIX.test(raw)
    ? `'${raw}`
    : raw

  if (/[",\r\n]/.test(safe))
    return `"${safe.replaceAll('"', '""')}"`

  return safe
}

/**
 * Serialize table rows into RFC 4180 CSV (`\r\n` line endings) with formula
 * injection protection across headers and cells.
 */
export function serializeRowsToCsv(
  columns: readonly string[],
  rows: ReadonlyArray<Record<string, unknown>>,
): string {
  if (columns.length === 0)
    return ''

  const lines: string[] = [columns.map(col => escapeCsvCell(col)).join(',')]
  for (const row of rows) {
    lines.push(columns.map(col => escapeCsvCell(row[col])).join(','))
  }
  return `${lines.join('\r\n')}\r\n`
}

/**
 * Serialize table rows into newline-delimited JSON (NDJSON), keeping only the
 * explicitly permitted non-hidden columns.
 */
export function serializeRowsToNdjson(
  columns: readonly string[],
  rows: ReadonlyArray<Record<string, unknown>>,
): string {
  if (rows.length === 0)
    return ''

  const lines = rows.map((row) => {
    const projected: Record<string, unknown> = {}
    for (const col of columns)
      projected[col] = row[col] ?? null
    return JSON.stringify(projected)
  })
  return `${lines.join('\n')}\n`
}

export default new Action({
  name: 'Dashboard Model Export',
  description: 'Exports any model table as formula-safe RFC 4180 CSV or NDJSON with search, sort, and filter support.',
  method: 'GET',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const slug = request.getParam('slug')
    if (!isValidModelSlug(slug))
      return routerResponse.json({ message: 'Model slug must be lowercase kebab-case.' }, 400)

    const rawFormat = queryValue(request, 'format', 'csv').trim().toLowerCase()
    if (rawFormat !== 'csv' && rawFormat !== 'ndjson')
      return routerResponse.json({ message: 'Export format must be "csv" or "ndjson".' }, 422)
    const format: ModelExportFormat = rawFormat

    const modelName = slugToPascal(slug)
    const fallbackTable = pluralize(pascalToSnake(modelName))
    const requestedSort = queryValue(request, 'sort').trim()
    const dir: 'asc' | 'desc' = queryValue(request, 'dir') === 'asc' ? 'asc' : 'desc'
    const q = queryValue(request, 'q').trim()
    const limit = Math.min(
      MAX_EXPORT_LIMIT,
      Math.max(1, Number.parseInt(queryValue(request, 'limit', String(DEFAULT_EXPORT_LIMIT)), 10) || DEFAULT_EXPORT_LIMIT),
    )

    let filters: Record<string, ModelFilterValue>
    try {
      filters = parseFilters(queryValue(request, 'filters') || null)
    }
    catch (error) {
      return routerResponse.json({
        message: error instanceof Error ? error.message : 'Model filters are invalid.',
      }, 422)
    }

    let Model: any
    try {
      Model = await resolveDashboardModel(modelName)
    }
    catch (error) {
      return dashboardOperationalError(error, `${modelName} could not be loaded.`, 'ModelExportAction.resolve')
    }

    if (!Model || typeof Model.where !== 'function')
      return routerResponse.json({ message: `No ORM model named ${modelName}.` }, 404)

    const tableName = String(Model.table || fallbackTable)

    try {
      const schemaColumns = modelSchemaColumns(Model)
      const primaryKey = schemaColumns[0] || 'id'
      const probe = await Model.orderByDesc(primaryKey).take(1).get() as Array<Record<string, unknown>>
      const first = Array.isArray(probe) ? probe[0] : undefined
      const shape = first && typeof first === 'object'
        ? ((first as { attributes?: Record<string, unknown> }).attributes ?? first)
        : {}

      const hiddenColumns = hiddenModelColumns(Model)
      let columns = Object.keys(shape).filter(k => typeof k === 'string' && !k.startsWith('_') && !hiddenColumns.has(k))
      if (columns.length === 0)
        columns = schemaColumns.filter(column => !hiddenColumns.has(column))

      const allowed = new Set(columns)
      const unknownFilter = Object.keys(filters).find(column => !isSafeColumn(column, allowed))
      if (unknownFilter)
        return routerResponse.json({ message: `Unknown model filter column "${unknownFilter}".` }, 422)
      if (requestedSort && !isSafeColumn(requestedSort, allowed))
        return routerResponse.json({ message: `Unknown model sort column "${requestedSort}".` }, 422)

      const sort = isSafeColumn(requestedSort, allowed) ? requestedSort : primaryKey
      const searchColumns = searchColumnsFor(allowed, first)

      const offered = modelFilters(Model, columns)
      offered.filters = await withStoredChoices(tableName, offered.filters)
      const called = (column: string) => modelColumnLabel(Model, column)
      const narrowed = applyModelFilters(Model.query() as any, filters, offered.filters, called)
      if (narrowed.error)
        return routerResponse.json({ message: narrowed.error }, 422)

      let rows: Array<Record<string, unknown>> = []
      if (!(q && searchColumns.length === 0)) {
        let chain = applyModelFilters(Model.query() as any, filters, offered.filters).query as any
        if (q && searchColumns.length > 0) {
          chain = chain.whereGroup((group: any) => {
            for (const [index, column] of searchColumns.entries()) {
              const match = `LOWER(${column}) LIKE LOWER(?)`
              group = index === 0
                ? group.whereRaw(match, `%${q}%`)
                : group.orWhereRaw(match, `%${q}%`)
            }
            return group
          })
        }
        const fetched = await chain.orderBy(sort, dir).take(limit).get() as Array<Record<string, unknown>>
        rows = (Array.isArray(fetched) ? fetched : []).map((row) => {
          const flat: Record<string, unknown> = {}
          for (const col of columns)
            flat[col] = safeGet(row, col, null)
          return flat
        })
      }

      const body = format === 'csv'
        ? serializeRowsToCsv(columns, rows)
        : serializeRowsToNdjson(columns, rows)

      const contentType = format === 'csv'
        ? 'text/csv; charset=utf-8'
        : 'application/x-ndjson; charset=utf-8'

      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Disposition': `attachment; filename="${slug}-export.${format}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }
    catch (error) {
      if (await isUnmigratedTable(tableName))
        return routerResponse.json({ message: `The ${tableName} table has not been created yet.` }, 404)
      return dashboardOperationalError(error, `${modelName} export failed.`, 'ModelExportAction.query')
    }
  },
})
