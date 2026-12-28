import type {Result} from '@stacksjs/error-handling'
import { err, ok } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { getTableName } from '@stacksjs/orm'
import { useSearchEngine } from '@stacksjs/search-engine'
import { selectedSearchModels } from './models'
import { searchIndexName, settingsFromSearchTrait } from './trait-settings'

export async function updateIndexSettings(modelOption?: string): Promise<Result<string, string>> {
  try {
    const models = await selectedSearchModels(modelOption)
    const { createIndex, updateSettings } = useSearchEngine()

    for (const { file: model, model: modelInstance } of models) {
      const searchable = modelInstance.traits?.useSearch

      const tableName = searchIndexName(searchable, getTableName(modelInstance, model))

      if (searchable && typeof searchable === 'object') {
        // Displayed attributes are left to the import, as they always were here.
        const settings = settingsFromSearchTrait(searchable, { displayed: false })
        // A declared schema is created first and is never reshaped by settings.
        if (searchable.schema)
          await createIndex(tableName, { schema: searchable.schema, settings })
        await updateSettings(tableName, settings)
      }
    }

    return ok('Successfully update index settings!')
  }
  catch (error) {
    log.error(error)

    return err(error instanceof Error ? error.message : String(error))
  }
}
