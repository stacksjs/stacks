import type { RequestInstance } from '@stacksjs/types'
import type { ModelOption } from './model-relations'
import type { DashboardModelLike } from './model-types'
import { Action } from '@stacksjs/actions/runtime'
import { getDatabaseDialect } from '@stacksjs/database/runtime'
import { auditsModelReads, recordModelRead } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { safeGet } from '../../../../resources/functions/dashboard/data'
import { resolveDashboardModel } from '../../../../resources/functions/dashboard/model-access'
import { containsPattern } from '../Content/content-list'
import { dashboardOperationalError } from '../dashboard-response'
import { optionsFromRows } from './model-options'
import { modelHintColumn, modelLabelColumn } from './model-relations'
import { isValidModelSlug, modelRowKey, modelSingular, slugToPascal } from './model-write'

/** How many records a search offers. A picker is for finding one, not browsing. */
const OPTION_LIMIT = 20
/** How many ids one request may ask the names of. */
const ID_LIMIT = 50

interface OptionsInput {
  q?: unknown
  ids?: unknown
}

/** The ids asked about: numbers, or for a model keyed by a string it declares, those strings. */
function parseIds(raw: unknown, keyedByString = false): Array<number | string> {
  const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(',')
  if (keyedByString)
    return [...new Set(parts.map(part => String(part).trim()).filter(id => id.length > 0 && id.length <= 512))].slice(0, ID_LIMIT)

  const parsed: number[] = []

  for (const part of parts) {
    const text = String(part).trim()
    if (!/^[1-9]\d*$/.test(text))
      continue

    const id = Number(text)
    if (Number.isSafeInteger(id) && id > 0)
      parsed.push(id)
  }

  return [...new Set(parsed)].slice(0, ID_LIMIT)
}

/**
 * `GET /api/dashboard/models/{slug}/options`.
 *
 * The records of a model as a picker lists them: an id and what the record
 * is called. `?q=` searches by that name (and by a person's email, and by id
 * when the term is a number); `?ids=3,7` answers for exactly those, which is
 * how a form shows the name of the record a field already points at.
 *
 * Its own endpoint, not the model browser's: that one returns every column of
 * every row it matches, and a picker asks on every keystroke.
 */
export default new Action({
  name: 'Dashboard Model Options',
  description: 'Lists a model\'s records by name, for choosing one in a form.',
  method: 'GET',
  apiResponse: true,
  async handle(request: RequestInstance<OptionsInput>) {
    const slug = String(request.getParam('slug') ?? '')
    if (!isValidModelSlug(slug))
      return response.json({ message: 'Model slug must be lowercase kebab-case.' }, 400)

    const modelName = slugToPascal(slug)
    let Model: DashboardModelLike | null

    try {
      Model = await resolveDashboardModel(modelName) as DashboardModelLike | null
    }
    catch (error) {
      return dashboardOperationalError(error, `${modelName} could not be loaded.`, 'ModelOptionsAction.resolve')
    }

    if (!Model || typeof Model.where !== 'function')
      return response.json({ message: `No ORM model named ${modelName}.` }, 404)

    const input = request.all()
    const q = String(input.q ?? '').trim().slice(0, 100)
    const keyedByString = Model.autoIncrement === false
    const key = modelRowKey(Model)
    const hasIdsParam = input.ids !== undefined && input.ids !== null && (Array.isArray(input.ids) ? input.ids.length > 0 : String(input.ids).trim() !== '')
    const ids = parseIds(input.ids, keyedByString)
    const labelColumn = modelLabelColumn(Model)
    const hintColumn = modelHintColumn(Model)
    const modelLabel = modelSingular(Model, modelName)

    if (hasIdsParam && ids.length === 0)
      return { options: [], modelLabel, labelColumn }

    try {
      // Built the way the model browser builds its search: from the model's
      // own query, with raw conditions inside the group.
      const dialect = getDatabaseDialect()
      let query = Model.query!()

      if (ids.length > 0) {
        query = query.whereIn(key, ids)
      }
      else if (q) {
        const numericCandidate = /^[1-9]\d{0,15}$/.test(q) ? Number(q) : null
        const numeric = numericCandidate !== null && Number.isSafeInteger(numericCandidate) ? numericCandidate : null
        const pattern = containsPattern(q)
        const conditions: Array<[string, string | number]> = [labelColumn, hintColumn]
          .filter((column): column is string => Boolean(column))
          // Lowercased on both sides with escaped wildcards so `_` and `%`
          // match literally on every SQL dialect (stacksjs/stacks#3202).
          .map(column => [`LOWER(${dialect === 'postgres' ? `CAST(${column} AS TEXT)` : column}) LIKE ? ESCAPE '!'`, pattern])
        // The record's own key, typed in: an id, or a declared key's value.
        if (keyedByString)
          conditions.push([`${key} = ?`, q])
        else if (numeric !== null)
          conditions.push([`${key} = ?`, numeric])
        // Nothing to search by name and the term is not an id: no match, not everything.
        if (conditions.length === 0)
          return { options: [], modelLabel, labelColumn }

        query = query.whereGroup((group) => {
          for (const [index, [condition, value]] of conditions.entries())
            group = index === 0 ? group.whereRaw(condition, value) : group.orWhereRaw(condition, value)
          return group
        })
      }

      const rows = await query.orderBy(labelColumn ?? key, 'asc').take(ids.length > 0 ? ID_LIMIT : OPTION_LIMIT).get()
      const list = Array.isArray(rows) ? rows : []

      const options: ModelOption[] = await optionsFromRows(Model, modelName, list)

      if (auditsModelReads(Model)) {
        try {
          const result = response.json({ options, modelLabel, labelColumn }, { status: 200, headers: { 'Cache-Control': 'private, no-store' } })
          await recordModelRead(modelName, 'index', list.map(row => safeGet(row, key, null)))
          return result
        }
        catch (error) {
          return dashboardOperationalError(error, `${modelLabel} records could not be audited.`, 'ModelOptionsAction.readAudit', 503)
        }
      }

      return { options, modelLabel, labelColumn }
    }
    catch (error) {
      return dashboardOperationalError(error, `${modelLabel} records could not be listed.`, 'ModelOptionsAction.query')
    }
  },
})
