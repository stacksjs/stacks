import { hiddenModelColumns } from '../../../../resources/functions/dashboard/model-columns'
import type { RequestInstance } from '@stacksjs/types'
import type { DashboardModelLike } from './model-types'
import { Action } from '@stacksjs/actions/runtime'
import { getDatabaseDialect } from '@stacksjs/database/runtime'
import { anonymizedRows, auditsModelReads, personalColumns, recordModelRead } from '@stacksjs/orm'
import { response as routerResponse } from '@stacksjs/router'
import { safeGet } from '../../../../resources/functions/dashboard/data'
import { resolveDashboardModel } from '../../../../resources/functions/dashboard/model-access'
import { containsPattern } from '../Content/content-list'
import { dashboardOperationalError } from '../dashboard-response'
import { type ModelCustomAction, modelActionApplies, modelActions, publicModelAction } from './model-actions'
import { applyModelFilters, listSortColumn, type ModelFilter, type ModelFilterValue, modelFilters, modelSortableColumns, parseFilters, withStoredChoices } from './model-filters'
import { modelFormFields, reachableRelations } from './model-forms'
import { isUnmigratedTable } from './model-migration'
import { recordNames } from './model-options'
import { addSecondFactorColumn, hasSecondFactorColumn, SECOND_FACTOR_COLUMN, SECOND_FACTOR_DISPLAY, SECOND_FACTOR_LABEL } from './model-second-factor'
import { modelSwitchColumns, modelSwitchFields } from './model-switches'
import type { ModelFieldDisplay } from './model-fields'
import { humanizeIdentifier, isErasureSubject, isValidModelSlug, type ModelCreateField, type ModelWriteCapabilities, modelColumnDisplay, modelColumnLabel, modelFieldProblems, modelListColumns, modelRowKey, modelSchemaColumns, modelSingular, modelWritableColumns, modelWriteCapabilities, parseRowKey, slugToPascal } from './model-write'

/** Models already told, this process, that `dashboard.columns` names a column they lack. */
const warnedColumns = new Set<string>()
/** Models already told, this process, what is wrong with their `dashboard.fields`. */
const warnedFields = new Set<string>()
const warnedFilters = new Set<string>()

/**
 * `GET /api/dashboard/models/{slug}` (stacksjs/stacks#1838).
 *
 * The query engine behind the dashboard's generic model browser
 * (`views/dashboard/models/[model].stx`) — the page every model gets for
 * free, whether or not someone hand-built a dedicated view for it.
 *
 * Everything is resolved server-side: paging, sorting, a global search
 * across text columns, and per-column equality filters. The page used to
 * receive the first 50 rows and nothing else, so its pagination controls
 * were inert and a table with real volume was unusable.
 *
 * Model resolution order:
 *   1. `globalThis[Name]` — @stacksjs/orm injects every registered model
 *      as a global, and that is the same object the rest of the dashboard
 *      queries, so scopes, casts and accessors all apply.
 *   2. `loadModelIfExists(Name)` — path-map lookup, covers models the ORM has not
 *      registered as a global.
 * A missing model is a 404. The generic browser never bypasses model scopes,
 * casts, observers, connection drivers, or the app override contract.
 */

interface ColumnMeta {
  name: string
  label: string
  /** Coarse kind used by the table to pick an alignment and a filter control. */
  type: 'number' | 'boolean' | 'date' | 'json' | 'text'
  /** How the model says the value is shown (`dashboard.fields`): money, a size, a link. */
  format?: ModelFieldDisplay
}

interface ResponseShape {
  modelName: string
  /** The model's name as a person reads it: "Social Post" for `SocialPost`. */
  modelLabel: string
  /** What the model calls its list (`dashboard.label`), when it says. */
  listLabel?: string
  tableName: string
  primaryKey: string
  rows: Array<Record<string, unknown>>
  columns: string[]
  displayColumns: string[]
  columnMeta: ColumnMeta[]
  searchable: string[]
  totalCount: number
  page: number
  perPage: number
  lastPage: number
  sort: string
  dir: 'asc' | 'desc'
  q: string
  filters: Record<string, ModelFilterValue>
  /** What the list can be narrowed by, derived from the model's fields: see `./model-filters`. */
  filterable: ModelFilter[]
  /** The columns the list can be ordered by. */
  sortable: string[]
  writable: boolean
  writeCapabilities: ModelWriteCapabilities
  createFields: ModelCreateField[]
  /** The fields an edit may change, described the way the create form's are. */
  updateFields: ModelCreateField[]
  /** The columns that hold another model's id, and whose: `team_id` is a Team. */
  relations: Record<string, { model: string, slug: string, label: string }>
  /** The columns the list draws, in order: the model's `dashboard.columns`, or all of them. */
  listColumns: string[]
  /** What the records these rows point at are called, by column and then id. */
  relationNames: Record<string, Record<string, string>>
  updateColumns: string[]
  /** Rows whose personal details erasure has replaced with placeholders (the subject model only). */
  anonymizedIds?: Array<number | string>
  /**
   * The columns erasure replaces, of the ones the page is sent: in an
   * anonymized row they hold placeholders (`[erased]`), not a name anyone
   * typed, and the page says so instead of showing them.
   */
  anonymizedColumns?: string[]
  /** What the model lets an operator do to a record beyond editing it: its `dashboard.actions`. */
  actions: ModelCustomAction[]
  /** Which of those each row on this page is offered, by row id. A row with none is left out. */
  rowActions: Record<string, string[]>
  /** False when the model's table does not exist yet: `./buddy migrate` creates it. */
  migrated: boolean
  error: string | null
}

const DEFAULT_PER_PAGE = 25
const MAX_PER_PAGE = 200

function pascalToSnake(str: string): string {
  return str.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
}

function pluralize(word: string): string {
  if (word.endsWith('y') && !/[aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`
  if (/(?:s|x|ch|sh)$/.test(word)) return `${word}es`

  return `${word}s`
}

// Hide credential / token columns + private fields by default. These are
// dropped from the response body AND from the sort/filter allowlist: a
// column you cannot see is still an enumeration oracle if you can sort or
// filter by it.
/**
 * Column identifiers reach the query builder as raw, unquoted SQL, so only
 * valid identifiers from the table's own column list may ever be used.
 */
function isSafeColumn(name: string, allowed: Set<string>): boolean {
  return /^[A-Za-z_]\w*$/.test(name) && allowed.has(name)
}

function inferType(values: unknown[]): ColumnMeta['type'] {
  const sample = values.find(v => v !== null && v !== undefined)
  if (sample === undefined) return 'text'
  if (typeof sample === 'boolean') return 'boolean'
  if (typeof sample === 'number') return 'number'
  if (typeof sample === 'object') return 'json'

  return 'text'
}

function isStringKeyedColumn(column: string, Model?: DashboardModelLike | null): boolean {
  if (!Model)
    return false
  if (column === modelRowKey(Model) && Model.autoIncrement === false)
    return true

  for (const [name, rawDef] of Object.entries((Model?.attributes ?? {}) as Record<string, any>)) {
    const col = name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase()
    if (col !== column)
      continue

    const ruleName = String(rawDef?.validation?.rule?.name ?? rawDef?.type ?? '').toLowerCase()
    if (SEARCHABLE_RULE_NAMES.has(ruleName) || typeof rawDef?.default === 'string')
      return true
  }

  return false
}

/** What a column holds, for its alignment, its words and its filter: by its name first, then by what is stored. */
export function typeForColumn(column: string, values: unknown[], Model?: DashboardModelLike | null): ColumnMeta['type'] {
  if (column === 'id' || column.endsWith('_id'))
    return isStringKeyedColumn(column, Model) ? 'text' : 'number'
  if (column.endsWith('_at') || column.endsWith('_date')) return 'date'
  // A yes-or-no by its name, whatever the database answers: SQLite and MySQL
  // store `two_factor_enabled` as 0 or 1, which would read as a count.
  if (column.startsWith('is_') || column.startsWith('has_') || column.endsWith('_enabled')) return 'boolean'

  return inferType(values)
}

/**
 * The columns a global search matches with LIKE: the ones the page is told
 * are text, by the same rule.
 *
 * It used to take every column whose sampled value was a string. PostgreSQL
 * answers BIGINT as a string, so `id` and every `*_id` qualified, and the
 * search failed with `operator does not exist: bigint ~~ unknown` on any
 * table with a row in it: `/models/team?q=PrimeSoft` answered 503.
 */
const SEARCHABLE_RULE_NAMES = new Set(['string', 'email', 'url', 'enum', 'uuid', 'text'])

export function modelTextColumns(Model: DashboardModelLike | null | undefined): Set<string> {
  const result = new Set<string>()

  for (const [name, rawDef] of Object.entries((Model?.attributes ?? {}) as Record<string, any>)) {
    const column = name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase()
    const ruleName = String(rawDef?.validation?.rule?.name ?? rawDef?.type ?? '').toLowerCase()
    const isStringDefault = typeof rawDef?.default === 'string'
    const isTextRule = SEARCHABLE_RULE_NAMES.has(ruleName)
    if ((isTextRule || isStringDefault) && typeForColumn(column, ['sample'], Model) === 'text')
      result.add(column)
  }

  return result
}

export function searchColumnsFor(columns: Iterable<string>, sample: unknown, Model?: DashboardModelLike | null): string[] {
  const schemaText = Model ? modelTextColumns(Model) : null
  return [...columns].filter((column) => {
    const value = safeGet(sample, column, null)
    if (typeof value === 'string')
      return typeForColumn(column, [value], Model) === 'text'
    if (value == null && schemaText?.has(column))
      return true

    return false
  })
}

function queryValue(request: RequestInstance, key: string, fallback = ''): string {
  const value = request.get<unknown>(key, fallback)
  if (Array.isArray(value))
    return value.length > 0 ? String(value[0]) : fallback

  return value == null ? fallback : String(value)
}

// Where it used to live, and where its callers still look for it.
export { parseFilters }

export default new Action({
  name: 'Dashboard Model Show',
  description: 'Queries a single model by URL slug with paging, sorting, search and column filters.',
  method: 'GET',
  apiResponse: true,
  async handle(request) {
    const slug = request.getParam('slug')
    if (!isValidModelSlug(slug))
      return routerResponse.json({ message: 'Model slug must be lowercase kebab-case.' }, 400)

    const modelName = slugToPascal(slug)
    const tableName = pluralize(pascalToSnake(modelName))

    const page = Math.max(1, Number.parseInt(queryValue(request, 'page', '1'), 10) || 1)
    const perPage = Math.min(MAX_PER_PAGE, Math.max(1, Number.parseInt(queryValue(request, 'per_page', String(DEFAULT_PER_PAGE)), 10) || DEFAULT_PER_PAGE))
    const requestedSort = queryValue(request, 'sort').trim()
    const dir: 'asc' | 'desc' = queryValue(request, 'dir') === 'asc' ? 'asc' : 'desc'
    const q = queryValue(request, 'q').trim()
    const record = queryValue(request, 'record')
    if (record.length > 512)
      return routerResponse.json({ message: 'The record key is too long.' }, 422)

    let filters: Record<string, ModelFilterValue>

    try {
      filters = parseFilters(queryValue(request, 'filters') || null)
    }
    catch (error) {
      return routerResponse.json({
        message: error instanceof Error ? error.message : 'Model filters are invalid.',
      }, 422)
    }

    const response: ResponseShape = {
      modelName,
      modelLabel: humanizeIdentifier(modelName),
      tableName,
      primaryKey: 'id',
      rows: [],
      columns: [],
      displayColumns: [],
      columnMeta: [],
      searchable: [],
      totalCount: 0,
      page,
      perPage,
      lastPage: 1,
      sort: '',
      dir,
      q,
      filters,
      filterable: [],
      sortable: [],
      writable: false,
      writeCapabilities: { create: false, update: false, destroy: false, invite: false, anonymize: false },
      createFields: [],
      updateFields: [],
      relations: {},
      listColumns: [],
      relationNames: {},
      updateColumns: [],
      actions: [],
      rowActions: {},
      migrated: true,
      error: null,
    }

    let Model: DashboardModelLike | null

    try {
      Model = await resolveDashboardModel(modelName) as DashboardModelLike | null
    }
    catch (error) {
      return dashboardOperationalError(error, `${modelName} could not be loaded.`, 'ModelShowAction.resolve')
    }

    if (!Model || typeof Model.where !== 'function')
      return routerResponse.json({ message: `No ORM model named ${modelName}.` }, 404)

    // The rows as the model returned them, hidden columns included: an
    // action's `when` may be about a column the page is never sent.
    let stored: unknown[] = []

    try {
      response.tableName = String(Model.table || tableName)
      response.modelLabel = modelSingular(Model, modelName)
      if (Model.dashboard?.label)
        response.listLabel = String(Model.dashboard.label)
      const schemaColumns = modelSchemaColumns(Model)
      const primaryKey = schemaColumns[0] || 'id'
      response.primaryKey = primaryKey
      const probe = await Model.orderByDesc!(primaryKey).take(1).get() as Array<Record<string, unknown>>
      const first = Array.isArray(probe) ? probe[0] : undefined
      const shape = first && typeof first === 'object'
        ? ((first as { attributes?: Record<string, unknown> }).attributes ?? first)
        : {}
      const hiddenColumns = hiddenModelColumns(Model)
      response.columns = Object.keys(shape).filter(k => typeof k === 'string' && !k.startsWith('_') && !hiddenColumns.has(k))
      if (response.columns.length === 0)
        response.columns = schemaColumns.filter(column => !hiddenColumns.has(column))

      const allowed = new Set(response.columns)
      const parsedRecordKey = record ? parseRowKey(Model, record) : null
      if (record && (!allowed.has(primaryKey) || parsedRecordKey === null))
        return routerResponse.json({ message: 'Record not found.' }, 404)

      const unknownFilter = Object.keys(filters).find(column => !isSafeColumn(column, allowed))
      if (unknownFilter)
        return routerResponse.json({ message: `Unknown model filter column "${unknownFilter}".` }, 422)

      const sortableColumns = modelSortableColumns(Model, response.columns)
      const sortableSet = new Set(sortableColumns)
      if (requestedSort && !isSafeColumn(requestedSort, allowed))
        return routerResponse.json({ message: `Unknown model sort column "${requestedSort}".` }, 422)
      if (requestedSort && !sortableSet.has(requestedSort))
        return routerResponse.json({ message: `Model column "${requestedSort}" cannot be sorted.` }, 422)

      const sort = requestedSort && sortableSet.has(requestedSort)
        ? requestedSort
        : listSortColumn(Model, sortableSet) ?? primaryKey
      response.sort = sort
      const searchColumns = searchColumnsFor(allowed, first, Model)

      // What the list offers to be narrowed and ordered by, from the model's
      // own fields. Read before the query: a comparison that does not suit a
      // field (a range of days on a name) is refused, not sent to the database.
      const offered = modelFilters(Model, response.columns)
      if (!record)
        offered.filters = await withStoredChoices(response.tableName, offered.filters, undefined, undefined, Model)
      response.filterable = offered.filters
      response.sortable = sortableColumns

      if (offered.problems.length > 0 && !warnedFilters.has(modelName)) {
        warnedFilters.add(modelName)
        for (const problem of offered.problems)
          console.warn(`[dashboard] ${modelName} dashboard.filters: ${problem}. It is left out.`)
      }

      const called = (column: string) => modelColumnLabel(Model, column)
      const narrowed = applyModelFilters(Model.query!(), filters, offered.filters, called)
      if (narrowed.error)
        return routerResponse.json({ message: narrowed.error }, 422)

      const dialect = getDatabaseDialect()
      const build = () => {
        let chain = applyModelFilters(Model.query!(), filters, offered.filters).query
        if (record && parsedRecordKey !== null)
          chain = chain.where(primaryKey, parsedRecordKey)

        if (q && searchColumns.length > 0) {
          // Lowercased on both sides, so the search ignores case on every
          // dialect. A model query's whereLike is a plain LIKE, which is
          // case-sensitive on PostgreSQL: "donald" did not find "Donald"
          // there (stacksjs/stacks#3202). Cast via asText so uuid/enum columns
          // do not fail on PostgreSQL.
          const pattern = containsPattern(q)
          chain = chain.whereGroup((group) => {
            for (const [index, column] of searchColumns.entries()) {
              const target = dialect === 'postgres' ? `CAST(${column} AS TEXT)` : column
              const match = `LOWER(${target}) LIKE ? ESCAPE '!'`
              group = index === 0
                ? group.whereRaw(match, pattern)
                : group.orWhereRaw(match, pattern)
            }

            return group
          })
        }

        return chain
      }

      response.totalCount = q && searchColumns.length === 0
        ? 0
        : await build().count()
      const rows = response.totalCount === 0
        ? []
        : await build()
            .orderBy(sort, dir)
            .skip((page - 1) * perPage)
            .take(perPage)
            .get() as Array<Record<string, unknown>>

      stored = Array.isArray(rows) ? rows : []
      response.rows = (Array.isArray(rows) ? rows : []).map((row) => {
        const flat: Record<string, unknown> = {}
        for (const col of response.columns)
          flat[col] = safeGet(row, col, null)
        return flat
      })

      // An account erased under the app's data-subject rules is stored as
      // placeholders ("[erased]", "erased-13"). The page says which rows those
      // are, so it can explain them and not show what looks like corrupt data.
      if (isErasureSubject(Model) && response.rows.length > 0) {
        const erased = await anonymizedRows(modelName, response.rows).catch((error) => {
          console.warn(`[dashboard/api] ModelShowAction: could not tell which ${modelName} rows are anonymized:`, error)
          return [] as boolean[]
        })
        response.anonymizedIds = response.rows.filter((_row, index) => erased[index] === true).map(row => row[primaryKey] as number | string)

        if (response.anonymizedIds.length > 0) {
          const personal = await personalColumns(modelName).catch(() => [] as string[])
          response.anonymizedColumns = personal.filter(column => response.columns.includes(column))
        }
      }

      // An account's second factor, which no column of the table says whole:
      // the authenticator app is a flag, a passkey a row of its own
      // (stacksjs/stacks#3601). Read for this page's rows only.
      if (hasSecondFactorColumn(Model) && response.rows.length > 0 && !response.columns.includes(SECOND_FACTOR_COLUMN)) {
        const { mfaStatuses } = await import('@stacksjs/auth')
        const statuses = await mfaStatuses(response.rows.map(row => row[primaryKey] as number | string))
        response.columns = addSecondFactorColumn(response.columns, response.rows, primaryKey, statuses, new Set((response.anonymizedIds ?? []).map(String)))
      }
    }
    catch (error) {
      // Not an error to report: the table simply has not been created yet, and
      // the page says so and names the command that creates it.
      if (await isUnmigratedTable(response.tableName))
        return { ...response, columns: [], rows: [], migrated: false }

      return dashboardOperationalError(error, `${modelName} records could not be loaded.`, 'ModelShowAction.query')
    }

    // Every dashboard route takes the model's own key (stacksjs/stacks#3350).
    response.writeCapabilities = modelWriteCapabilities(Model)
    response.writable = Object.values(response.writeCapabilities).some(Boolean)
    // A relation is only worth a picker when the dashboard can list the model
    // it points at. One whose feature is off, or that is kept out of the
    // dashboard, stays the plain id it was.
    const reachable = new Set<string>()

    for (const relation of await reachableRelations(Model)) {
      reachable.add(relation.model)
      response.relations[relation.column] = { model: relation.model, slug: relation.slug, label: humanizeIdentifier(relation.model) }
    }

    const formFields = (): ModelCreateField[] => modelFormFields(Model, reachable)
    response.createFields = response.writeCapabilities.create ? formFields() : []
    // An edit form also has the switches a trait keeps for itself: a
    // confirmed email, two-factor. Asked for, so no longer shown as read only.
    response.updateColumns = response.writeCapabilities.update ? [...modelWritableColumns(Model), ...modelSwitchColumns(Model)] : []
    response.updateFields = response.writeCapabilities.update ? [...formFields(), ...modelSwitchFields(Model)] : []
    response.displayColumns = response.columns.filter(col => !col.startsWith('_'))
    response.columnMeta = response.displayColumns.map((name) => {
      if (name === SECOND_FACTOR_COLUMN && hasSecondFactorColumn(Model))
        return { name, label: SECOND_FACTOR_LABEL, type: 'text' as const, format: SECOND_FACTOR_DISPLAY }

      const format = modelColumnDisplay(Model, name)
      return {
        name,
        // The model's own word for it, else "Team" and not "Team ID" (the
        // column shows which team), else the name in words.
        label: modelColumnLabel(Model, name, response.relations[name]?.label),
        type: typeForColumn(name, response.rows.map(r => r[name]), Model),
        ...(format ? { format } : {}),
      }
    })

    if (!warnedFields.has(modelName)) {
      warnedFields.add(modelName)
      for (const problem of modelFieldProblems(Model, response.columns))
        console.warn(`[dashboard] ${modelName} dashboard.fields: ${problem}. It is ignored.`)
    }

    const list = modelListColumns(Model, response.displayColumns)
    response.listColumns = list.columns

    // Only with a real row to judge by: an empty table's columns come from the
    // model alone, which does not know the ones its traits add.
    if (list.unknown.length > 0 && response.rows.length > 0 && !warnedColumns.has(modelName)) {
      warnedColumns.add(modelName)
      console.warn(`[dashboard] ${modelName} names ${list.unknown.map(name => `'${name}'`).join(', ')} in dashboard.columns, which its table does not have (or hides). ${list.unknown.length === 1 ? 'It is' : 'They are'} left out of the list.`)
    }

    // The records these rows point at, named: one lookup per related model,
    // for the rows on this page. A list then reads "PrimeSoft Ltd" where it
    // read "3", and a record's page has its names without asking again.
    for (const [column, relation] of Object.entries(response.relations)) {
      const ids = response.rows.map(row => row[column]).filter(id => id !== null && id !== undefined && id !== '') as Array<number | string>
      // And the records the list is narrowed by, which a list with no rows
      // has none of: "Team: PrimeSoft Ltd" in the filter's chip, not "#1".
      const narrowedBy = filters[column]
      if (typeof narrowedBy === 'string')
        ids.push(narrowedBy)
      else if (narrowedBy && 'in' in narrowedBy)
        ids.push(...narrowedBy.in)
      if (ids.length > 0)
        response.relationNames[column] = Object.fromEntries(await recordNames(relation.model, ids))
    }

    // The model's own actions, and the rows each is for. Decided here, where
    // the whole row is, so the page never has to be sent the rule. An erased
    // account is offered none: there is nobody left to act on.
    const actions = await modelActions(Model, modelName)
    response.actions = actions.map(publicModelAction)
    const erased = new Set((response.anonymizedIds ?? []).map(String))

    for (const [index, row] of stored.entries()) {
      const id = String(response.rows[index]?.[response.primaryKey] ?? '')
      const offered = id && !erased.has(id) ? actions.filter(action => modelActionApplies(action, row)).map(action => action.name) : []
      if (offered.length > 0)
        response.rowActions[id] = offered
    }

    // Not the two-factor column: it is worked out for the page, not stored.
    response.searchable = response.columnMeta.filter(c => c.type === 'text' && !(c.name === SECOND_FACTOR_COLUMN && hasSecondFactorColumn(Model))).map(c => c.name)
    response.lastPage = Math.max(1, Math.ceil(response.totalCount / perPage))

    if (auditsModelReads(Model)) {
      try {
        const result = routerResponse.json(response, { status: 200, headers: { 'Cache-Control': 'private, no-store' } })
        await recordModelRead(modelName, record ? 'show' : 'index', stored.map(row => safeGet(row, response.primaryKey, null)))
        return result
      }
      catch (error) {
        return dashboardOperationalError(error, `${modelName} records could not be loaded.`, 'ModelShowAction.readAudit')
      }
    }

    return response
  },
})
