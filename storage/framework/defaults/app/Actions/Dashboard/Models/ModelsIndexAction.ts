import type { DashboardModelLike } from './model-types'
import { Action } from '@stacksjs/actions/runtime'
import { overridesReady } from '@stacksjs/config'
import { countRows } from '../../../../resources/functions/dashboard/data'
import { dashboardOperationalError, dashboardOperationalIssue } from '../dashboard-response'
import { dashboardModelSources, resolveDashboardModel } from '../../../../resources/functions/dashboard/model-access'
import { resolveDashboardIcon } from '../../../../resources/functions/dashboard/sidebar'
import { isUnmigratedTable } from './model-migration'
import { modelApiConfiguration } from './model-api'

/**
 * `GET /api/dashboard/models` (stacksjs/stacks#1838).
 *
 * Walks the userland (`app/Models/`) and framework default
 * (`storage/framework/defaults/app/Models/`) trees, loads each model,
 * counts its rows, and returns a grouped JSON shape for the
 * `views/dashboard/models/index.stx` page to render.
 *
 * Previously this work happened inline in the page's `<script server>`
 * block — converting the page to `<script client>` for the #1838 sweep
 * required moving the file-walk + count work to a real endpoint since
 * neither `node:fs` nor `loadModel` work in the browser.
 *
 * Userland wins on name collision: a project that overrides a default
 * `User` in `app/Models/` sees its own row, not both.
 */
interface ModelRow {
  name: string
  icon: string
  table: string
  href: string
  count: number | null
  attributeCount: number
  category: string
  source: 'userland' | 'framework'
  apiUri: string
  apiRoutes: string[]
  /** False when the model's table does not exist yet. Its count is `null`, and it is not an error. */
  migrated: boolean
  error: string | null
}

interface ModelGroup {
  key: string
  label: string
  models: ModelRow[]
  countLabel: string
}

interface DiscoveredModel {
  name: string
  file: string
  source: 'userland' | 'framework'
}

function pascalToSnake(s: string): string {
  return s
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .toLowerCase()
}

function pascalToKebab(s: string): string {
  return s
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z\d])([A-Z])/g, '$1-$2')
    .toLowerCase()
}

function pluralize(word: string): string {
  if (word.endsWith('y') && !/[aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`
  if (/(?:s|x|ch|sh)$/.test(word)) return `${word}es`

  return `${word}s`
}

function categorize(model: { source: 'userland' | 'framework', file: string }): string {
  if (model.source === 'userland') return 'userland'

  const segs = model.file.split('/Models/')[1]?.split('/') ?? []
  if (segs.length > 1 && segs[0]) return segs[0].toLowerCase()

  return 'framework'
}

const orderedCategories = ['userland', 'framework', 'commerce', 'content', 'marketing', 'realtime']

function categoryOrder(k: string): number {
  const idx = orderedCategories.indexOf(k)
  return idx === -1 ? orderedCategories.length : idx
}

function categoryLabel(k: string): string {
  return k === 'userland' ? 'Your Models' : k.charAt(0).toUpperCase() + k.slice(1)
}

function unavailableModelRow(model: DiscoveredModel, error: string): ModelRow {
  return {
    name: model.name,
    icon: resolveDashboardIcon('table'),
    table: pluralize(pascalToSnake(model.name)),
    href: `/models/${pascalToKebab(model.name)}`,
    count: null,
    attributeCount: 0,
    category: categorize(model),
    source: model.source,
    apiUri: '',
    apiRoutes: [],
    migrated: true,
    error,
  }
}

export default new Action({
  name: 'Dashboard Models Index',
  description: 'List every model + live record count for the dashboard models overview.',
  method: 'GET',
  apiResponse: true,
  async handle() {
    await overridesReady
    let merged: DiscoveredModel[]
    // Listed once, and handed to every resolve below.
    let sources: ReturnType<typeof dashboardModelSources>

    try {
      sources = dashboardModelSources()
      merged = sources.map(model => ({
        name: model.name,
        file: model.file,
        source: model.origin === 'framework' ? 'framework' : 'userland',
      }))
    }
    catch (error) {
      return dashboardOperationalError(error, 'Model catalog could not be loaded.', 'ModelsIndexAction.catalog')
    }

    const candidates: Array<ModelRow | null> = []
    const CONCURRENCY = 8

    for (let i = 0; i < merged.length; i += CONCURRENCY) {
      const batch = await Promise.all(merged.slice(i, i + CONCURRENCY).map(async (m): Promise<ModelRow | null> => {
        let Model: DashboardModelLike | null

        try {
          const module = await import(m.file)
          Model = await resolveDashboardModel(m.name, module.default ?? module, sources) as DashboardModelLike | null
          if (!Model) return null
        }
        catch (error) {
          return unavailableModelRow(
            m,
            dashboardOperationalIssue(error, 'Model definition could not be loaded.', `ModelsIndexAction.import.${m.name}`),
          )
        }

        let api: ReturnType<typeof modelApiConfiguration>

        try {
          api = modelApiConfiguration(Model)
        }
        catch (error) {
          return unavailableModelRow(
            m,
            dashboardOperationalIssue(error, 'Model metadata could not be loaded.', `ModelsIndexAction.metadata.${m.name}`),
          )
        }

        const table = String(Model.table || pluralize(pascalToSnake(m.name)))
        let count: number | null = null
        let error: string | null = null
        let migrated = true

        try {
          count = await countRows(Model)
        }
        catch (cause) {
          // A table that was never migrated is reported as that, without logging
          // a driver error for it on every visit to this page.
          if (await isUnmigratedTable(table))
            migrated = false
          else
            error = dashboardOperationalIssue(cause, 'Model count could not be loaded.', `ModelsIndexAction.count.${m.name}`)
        }

        return {
          name: m.name,
          icon: resolveDashboardIcon(Model.dashboard?.icon ?? 'table'),
          table,
          href: `/models/${pascalToKebab(m.name)}`,
          count,
          attributeCount: Object.keys(Model.attributes || {}).length,
          category: categorize(m),
          source: m.source,
          apiUri: api.uri ? `/api/${api.uri}` : '',
          apiRoutes: api.routes,
          migrated,
          error,
        }
      }))
      candidates.push(...batch)
    }

    const enriched = candidates.filter((model): model is ModelRow => model !== null)
    enriched.sort((a, b) => a.name.localeCompare(b.name))

    const totalModels = enriched.length
    const totalRecords = enriched.reduce((sum, m) => sum + (m.count ?? 0), 0)
    const userlandCount = enriched.filter(m => m.source === 'userland').length
    const unavailableModels = enriched.filter(m => m.error !== null).length
    const unmigratedModels = enriched.filter(m => !m.migrated).length

    const groupMap = new Map<string, ModelRow[]>()

    for (const m of enriched) {
      const bucket = groupMap.get(m.category) ?? []
      bucket.push(m)
      groupMap.set(m.category, bucket)
    }

    // A Map rather than a plain object: every read here is by a key that was
    // just written, and an index signature makes the compiler doubt all four.
    const categoryGroups: ModelGroup[] = [...groupMap.entries()]
      .sort(([a], [b]) => categoryOrder(a) - categoryOrder(b))
      .map(([key, models]) => ({
        key,
        label: categoryLabel(key),
        models,
        countLabel: `${models.length} model${models.length === 1 ? '' : 's'}`,
      }))

    return {
      totalModels,
      totalRecords,
      userlandCount,
      unavailableModels,
      unmigratedModels,
      categoryGroups,
    }
  },
})
