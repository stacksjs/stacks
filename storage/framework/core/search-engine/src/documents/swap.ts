import type { Result } from '@stacksjs/error-handling'
import type { SearchAlias, SearchCollectionSchema, SearchEngineDriver } from '@stacksjs/types'
import type { Settings } from 'meilisearch'
import { err, ok } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { getModelName, getTableName } from '@stacksjs/orm'
import { searchEngine } from '@stacksjs/config'
import { searchEngineReady } from '@stacksjs/search-engine'
import { unsupportedFeature } from '../errors'
import { selectedSearchModels } from './models'
import { searchIndexName, settingsFromSearchTrait } from './trait-settings'

export interface SwapReindexOptions {
  /** The alias searches go through: the model's index name. */
  alias: string
  /** The declared schema the new collection is created from. */
  schema?: SearchCollectionSchema
  settings?: Settings
  /** Fill the new collection; resolves to the number of documents written. */
  importInto: (index: string) => Promise<number>
  /** Keep the collection the alias pointed at before, for rollback with `search:alias`. */
  keepPrevious?: boolean
  /**
   * The alias name is still a real collection (from before aliases were
   * used): drop it and put the alias in its place. Searches fail for the
   * moment between the drop and the alias, so this is opt-in.
   */
  replaceCollection?: boolean
  now?: () => Date
}

export interface SwapReindexResult {
  alias: string
  index: string
  previous?: string
  documents: number
  previousKept: boolean
}

/** `streets_20261201T101500123Z`: sortable, unique per millisecond, a valid collection name. */
export function versionedIndexName(alias: string, at: Date): string {
  return `${alias}_${at.toISOString().replace(/[-:.]/g, '')}`
}

async function documentCount(driver: SearchEngineDriver, index: string): Promise<number | undefined> {
  const metrics = await driver.metrics()
  return metrics.indexes?.find(entry => entry.name === index)?.documents
}

/**
 * Build a new collection, fill it, check it, and only then point the alias at
 * it - so searches through the alias see the old collection, complete, until
 * the instant they see the new one, complete.
 *
 * If the import or the count check fails the alias is not touched and the new
 * collection is dropped. The previous collection is dropped after the switch
 * unless `keepPrevious` is set. Both exist during the build, so the engine
 * needs memory for two copies of the index.
 */
export async function swapReindex(driver: SearchEngineDriver, options: SwapReindexOptions): Promise<SwapReindexResult> {
  if (!driver.capabilities.aliases)
    unsupportedFeature(String(searchEngine.driver ?? 'search'), 'A zero-downtime reindex (`--swap`) through aliases', 'The engine has no aliases.')

  const { alias } = options
  const current = await driver.getAlias(alias)

  if (!current) {
    const collections = await driver.metrics()
    const isCollection = collections.indexes?.some(entry => entry.name === alias)
    if (isCollection && !options.replaceCollection) {
      throw new Error(
        `[search] "${alias}" is a collection, not an alias, so it cannot be swapped atomically. `
        + 'Run once with --replace-collection to put an alias in its place (searches fail for the moment between dropping it and creating the alias); every later --swap is atomic.',
      )
    }
  }

  const index = versionedIndexName(alias, (options.now ?? (() => new Date()))())
  await driver.createIndex(index, { ...(options.schema ? { schema: options.schema } : {}), ...(options.settings ? { settings: options.settings } : {}) })

  let documents: number

  try {
    documents = await options.importInto(index)
    const counted = await documentCount(driver, index)
    if (counted !== undefined && counted !== documents)
      throw new Error(`[search] "${index}" holds ${counted} document(s) after importing ${documents}; the alias was not moved`)
  }
  catch (error) {
    await Promise.resolve(driver.deleteIndex(index)).catch((cleanup: unknown) => log.warn(`[search] could not drop the unfinished "${index}": ${(cleanup as Error).message}`))
    throw error
  }

  if (!current && options.replaceCollection)
    await driver.deleteIndex(alias)
  await driver.upsertAlias(alias, index)

  const previous = current?.index
  if (previous && !options.keepPrevious)
    await driver.deleteIndex(previous)

  return { alias, index, previous, documents, previousKept: Boolean(previous && options.keepPrevious) }
}

/** `search:reindex --swap`, for each selected model. */
export async function reindexModelsWithSwap(
  modelOption: string | undefined,
  options: { keepPrevious?: boolean, replaceCollection?: boolean } = {},
): Promise<Result<SwapReindexResult[], string>> {
  try {
    const driver = await searchEngineReady()
    const results: SwapReindexResult[] = []

    for (const { file, model } of await selectedSearchModels(modelOption)) {
      const trait = model.traits?.useSearch
      const alias = searchIndexName(trait, getTableName(model, file))
      const name = getModelName(model, file)
      const bulk = (model as { makeAllSearchable?: (chunkSize?: number, options?: { index?: string }) => Promise<number> }).makeAllSearchable
      if (typeof bulk !== 'function')
        throw new Error(`[search] ${name} has no makeAllSearchable(); define it with defineModel and useSearch`)

      const result = await swapReindex(driver, {
        alias,
        schema: typeof trait === 'object' ? trait.schema : undefined,
        settings: typeof trait === 'object' ? settingsFromSearchTrait(trait) : undefined,
        importInto: index => bulk.call(model, undefined, { index }),
        keepPrevious: options.keepPrevious,
        replaceCollection: options.replaceCollection,
      })
      log.info(`[search] ${name}: ${result.documents} document(s) in ${result.index}; "${alias}" now points at it${result.previous ? ` (was ${result.previous}${result.previousKept ? ', kept' : ', dropped'})` : ''}`)
      results.push(result)
    }

    return ok(results)
  }
  catch (error) {
    log.error(error)
    return err(error instanceof Error ? error.message : String(error))
  }
}

/** `search:alias`: list every alias, show one, repoint one, or delete one. */
export async function manageSearchAlias(
  alias: string | undefined,
  index: string | undefined,
  options: { delete?: boolean } = {},
): Promise<Result<SearchAlias[], string>> {
  try {
    const driver = await searchEngineReady()
    if (!alias)
      return ok(await driver.listAliases())

    if (options.delete) {
      await driver.deleteAlias(alias)
      return ok([] as SearchAlias[])
    }

    if (!index) {
      const found = await driver.getAlias(alias)
      if (!found) return err(`No alias named "${alias}"`)

      return ok([found])
    }

    return ok([await driver.upsertAlias(alias, index)])
  }
  catch (error) {
    return err(error instanceof Error ? error.message : String(error))
  }
}
