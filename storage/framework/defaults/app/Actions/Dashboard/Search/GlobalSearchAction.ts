import { Action } from '@stacksjs/actions/runtime'
import { getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { config, overridesReady } from '@stacksjs/config'
import { hiddenModelColumns } from '../../../../resources/functions/dashboard/model-columns'
import { canAccessDashboardModel, dashboardModelSources, resolveDashboardModelDefinition } from '../../../../resources/functions/dashboard/model-access'
import { dashboardModelSlug, dashboardPageModel, resolveDashboardPages } from '../../../../resources/functions/dashboard/pages'
import { containsPattern } from '../Content/content-list'
import { dashboardOperationalError, dashboardOperationalIssue } from '../dashboard-response'
import { modelTextColumns } from '../Models/ModelShowAction'

interface SearchQueryGroup {
  whereRaw: (sql: string, ...bindings: unknown[]) => SearchQueryGroup
  orWhereRaw: (sql: string, ...bindings: unknown[]) => SearchQueryGroup
}

interface SearchRowLike {
  toJSON?: () => Record<string, unknown>
  attributes?: Record<string, unknown>
}

interface SearchModelQuery {
  select: (...cols: string[]) => SearchModelQuery
  whereGroup: (fn: (group: SearchQueryGroup) => SearchQueryGroup) => SearchModelQuery
  orderBy: (col: string, dir: 'asc' | 'desc') => SearchModelQuery
  limit: (n: number) => SearchModelQuery
  get: () => Promise<Array<SearchRowLike | Record<string, unknown>>>
}

type SearchableModelDefinition = NonNullable<Awaited<ReturnType<typeof resolveDashboardModelDefinition>>> & {
  query: () => SearchModelQuery
}

interface SearchableModel {
  name: string
  /** What its group of results is called. */
  label: string
  /** The page that lists its records. */
  href: string
  table: string
  slug: string
  fields: string[]
  primaryKey: string
  model: SearchableModelDefinition
  icon: string
}

interface SearchResult {
  id: string | number
  title: string
  subtitle?: string
  href: string
  icon: string
}

interface SearchUnavailable {
  model: string
  reason: string
}

const HIDDEN_FIELDS = new Set([
  'password',
  'remember_token',
  'api_token',
  'access_token',
  'refresh_token',
  'secret',
  'two_factor_secret',
])
const MAX_QUERY_LENGTH = 120
const MAX_GROUPS = 8
const RESULTS_PER_MODEL = 5

const modelCatalog: { promise: Promise<SearchableModel[]> | null } = { promise: null }

function snakeCase(value: string): string {
  return value
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}

function kebabCase(value: string): string {
  return value
    .replace(/([a-z\d])([A-Z])/g, '$1-$2')
    .replace(/[_\s]+/g, '-')
    .toLowerCase()
}

function pluralize(word: string): string {
  if (word.endsWith('y') && !/[aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`
  if (/(?:s|x|ch|sh)$/.test(word)) return `${word}es`

  return `${word}s`
}

function isSafeIdentifier(value: string): boolean {
  return /^[A-Z_][A-Z0-9_]*$/i.test(value) && value.length <= 64
}

function iconForModel(name: string): string {
  const icons: Record<string, string> = {
    User: 'i-hugeicons-user-group',
    Team: 'i-hugeicons-user-multiple',
    Product: 'i-hugeicons-shopping-bag-02',
    Customer: 'i-hugeicons-user-02',
    Order: 'i-hugeicons-shopping-cart-01',
    Post: 'i-hugeicons-note-edit',
    Page: 'i-hugeicons-file-02',
    Release: 'i-hugeicons-package-delivered',
    Deployment: 'i-hugeicons-cloud-upload',
    Log: 'i-hugeicons-document-validation',
  }
  return icons[name] || 'i-hugeicons-database-02'
}

/**
 * What a listed model is searched by when it has no `useSearch` trait: the
 * text its list shows. In a panel made of listed pages (`dashboard.pages`) the
 * search box stands above every list, and found none of their records.
 */
export function listedSearchFields(definition: Pick<SearchableModelDefinition, 'attributes' | 'dashboard'>): string[] {
  const text = modelTextColumns(definition)
  const columns = definition.dashboard?.columns
  return Array.isArray(columns) ? columns.map(column => snakeCase(String(column))).filter(column => text.has(column)) : []
}

async function loadSearchableModels(): Promise<SearchableModel[]> {
  await overridesReady
  // An unlisted model of such a panel has no definition below.
  const pages = resolveDashboardPages(config.dashboard)
  const sources = dashboardModelSources()

  const models: SearchableModel[] = []

  for (const { name: fallbackName, file } of sources) {
    try {
      const module = await import(file)
      const definition = await resolveDashboardModelDefinition(fallbackName, module.default ?? module, sources)
      if (!definition) continue

      const name = String(definition.name || fallbackName)
      const search = definition.traits?.useSearch
      const declared: unknown[] | null = search && typeof search === 'object' && Array.isArray(search.searchable) ? search.searchable : null
      if (!declared && !pages) continue

      const hidden = hiddenModelColumns(definition)
      const stored = new Set(Object.keys(definition.attributes ?? {}).map(snakeCase))
      const fields: string[] = (declared ?? listedSearchFields(definition as SearchableModelDefinition))
        .map((field: unknown) => snakeCase(String(field)))
        .filter((field: string) => isSafeIdentifier(field) && !HIDDEN_FIELDS.has(field) && !hidden.has(field) && stored.has(field))
      const table = String(definition.table || pluralize(snakeCase(name)))
      if (fields.length === 0 || !isSafeIdentifier(table)) continue

      // A listed panel serves the address it lists, `/data/subscribers`, and not `/models/subscriber`.
      const page = pages?.find(({ href }) => dashboardPageModel(href) === dashboardModelSlug(name))

      models.push({
        name,
        label: page?.label || String(definition.dashboard?.label || name),
        href: page?.href ?? `/models/${kebabCase(name)}`,
        table,
        slug: kebabCase(name),
        fields: [...new Set(fields)],
        primaryKey: String(definition.primaryKey || 'id'),
        model: definition as SearchableModelDefinition,
        icon: iconForModel(name),
      })
    }
    catch (error) {
      throw new Error(`Could not load searchable model ${fallbackName}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return models.sort((a, b) => a.name.localeCompare(b.name))
}

function catalog(): Promise<SearchableModel[]> {
  if (modelCatalog.promise)
    return modelCatalog.promise

  const loading = loadSearchableModels().catch((error) => {
    modelCatalog.promise = null
    throw error
  })

  modelCatalog.promise = loading
  return loading
}

function rowValue(row: Record<string, unknown>, field: string): string {
  const value = row[field]
  if (value === null || value === undefined) return ''

  return typeof value === 'string' ? value : String(value)
}

function resultTitle(model: SearchableModel, row: Record<string, unknown>): string {
  const person = [rowValue(row, 'first_name'), rowValue(row, 'last_name')].map(part => part.trim()).filter(Boolean).join(' ')
  if (person) return person

  for (const field of ['name', 'title', 'subject', 'version', 'code', 'email', ...model.fields]) {
    const value = rowValue(row, field).trim()
    if (value) return value
  }

  return `${model.name} #${rowValue(row, 'id') || 'record'}`
}

function resultSubtitle(model: SearchableModel, row: Record<string, unknown>, title: string): string | undefined {
  for (const field of model.fields) {
    const value = rowValue(row, field).trim()
    if (value && value !== title) return value
  }

  return undefined
}

/** Use the configured ORM connection, including PostgreSQL, and select only approved fields. */
export async function searchModelRows(Model: { query: () => SearchModelQuery }, fields: string[], primaryKey: string, term: string, limit = RESULTS_PER_MODEL): Promise<Array<Record<string, unknown>>> {
  if (!isSafeIdentifier(primaryKey) || fields.some(field => !isSafeIdentifier(field)))
    throw new TypeError('Search columns must be model identifiers.')
  if (fields.length === 0) return []

  const dialect = sqlHelpers(getDatabaseDialect())
  const quote = (column: string) => dialect.isMysql ? `\`${column}\`` : `"${column}"`
  const pattern = containsPattern(term)
  const rows = await Model.query()
    .select(...new Set([primaryKey, ...fields]))
    .whereGroup((group) => {
      for (const [index, column] of fields.entries()) {
        const match = `LOWER(CAST(${quote(column)} AS ${dialect.isMysql ? 'CHAR' : 'TEXT'})) LIKE ? ESCAPE '!'`
        group = index === 0 ? group.whereRaw(match, pattern) : group.orWhereRaw(match, pattern)
      }

      return group
    })
    .orderBy(primaryKey, 'asc')
    .limit(limit)
    .get()
  return rows.map((row) => {
    const candidate = row as SearchRowLike
    if (typeof candidate.toJSON === 'function')
      return candidate.toJSON()

    return candidate.attributes ?? (row as Record<string, unknown>)
  })
}

export default new Action({
  name: 'GlobalSearchAction',
  description: 'Searches the fields models declare with useSearch, or the listed ones of a panel made of listed pages, and groups matching records by model.',
  method: 'GET',
  apiResponse: true,
  async handle(request) {
    const q = String(request.get('q') || '').trim().slice(0, MAX_QUERY_LENGTH)
    if (q.length < 2)
      return { results: {}, unavailable: [] }

    try {
      const models = await catalog()
      if (models.length === 0) return { results: {}, unavailable: [] }

      const results: Record<string, SearchResult[]> = {}
      const unavailable: SearchUnavailable[] = []
      const deadline = Date.now() + 5_000
      const BATCH_SIZE = 4

      for (let i = 0; i < models.length; i += BATCH_SIZE) {
        if (Object.keys(results).length >= MAX_GROUPS || Date.now() > deadline)
          break

        const batch = models.slice(i, i + BATCH_SIZE)
        const allowed = await Promise.all(batch.map(model => canAccessDashboardModel(model.model)))
        const settled = await Promise.all(batch.filter((_, index) => allowed[index]).map(async (model) => {
          try {
            const rows = await searchModelRows(model.model, model.fields, model.primaryKey, q, RESULTS_PER_MODEL)
            return { model, rows, error: null as unknown }
          }
          catch (error) {
            return { model, rows: [] as Record<string, unknown>[], error }
          }
        }))

        for (const { model, rows, error } of settled) {
          if (error) {
            unavailable.push({ model: model.name, reason: 'Could not search model. Check its migrated schema and declared useSearch fields.' })
            dashboardOperationalIssue(error, 'Could not search model.', `GlobalSearchAction.${model.name}`)
            continue
          }

          if (rows.length === 0 || Object.keys(results).length >= MAX_GROUPS)
            continue

          results[model.label] = rows.map((row) => {
            const title = resultTitle(model, row)
            return {
              id: `${model.slug}-${String(row[model.primaryKey] ?? '')}`,
              title,
              subtitle: resultSubtitle(model, row, title),
              href: `${model.href}?q=${encodeURIComponent(q)}`,
              icon: model.icon,
            }
          })
        }
      }

      return { results, unavailable }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Search results could not be loaded.', 'GlobalSearchAction')
    }
  },
})
