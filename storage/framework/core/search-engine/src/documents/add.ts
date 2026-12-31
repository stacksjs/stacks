import type {Result} from '@stacksjs/error-handling'
import { err, ok } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { getModelName, getTableName } from '@stacksjs/orm'
import { useSearchEngine } from '@stacksjs/search-engine'
import { selectedSearchModels } from './models'
import { searchIndexName, settingsFromSearchTrait } from './trait-settings'

export async function importModelDocuments(modelOption?: string): Promise<Result<string, string>> {
  try {
    const models = await selectedSearchModels(modelOption)
    const { addDocument, addDocuments, createIndex, updateSettings } = useSearchEngine()
    const IMPORT_BATCH_SIZE = 500

    for (const { file: model, model: modelInstance } of models) {
      const searchable = modelInstance.traits?.useSearch

      const tableName = searchIndexName(searchable, getTableName(modelInstance, model))
      const modelName = getModelName(modelInstance, model)

      if (modelOption && modelName !== modelOption) continue

      if (searchable && (typeof searchable === 'boolean' || typeof searchable === 'object')) {
        if (typeof searchable === 'object') {
          // A declared schema creates the index first, so the settings below
          // cannot reshape it (on Typesense they would turn every filterable
          // field into a facet).
          if (searchable.schema)
            await createIndex(tableName, { schema: searchable.schema, settings: settingsFromSearchTrait(searchable) })
          await updateSettings(tableName, settingsFromSearchTrait(searchable))
        }

        type SearchableRow = { toSearchableObject?: () => Record<string, unknown> | null, id?: unknown }
        type QueryBuilder = {
          with: (...names: string[]) => QueryBuilder
          limit?: (count: number) => QueryBuilder
          offset?: (count: number) => QueryBuilder
          get: () => Promise<SearchableRow[]>
        }
        const ModelClass = modelInstance as typeof modelInstance & {
          all: () => Promise<SearchableRow[]>
          query?: () => QueryBuilder
        }

        if (typeof ModelClass.all !== 'function') {
          log.warn(`[search] ${modelName}: model has no .all() - define it with defineModel`)
          continue
        }

        /*
         * The trait's own bulk path, when the model has one.
         *
         * Below this, rows are projected with `toSearchableObject()` - the
         * legacy hook - and any row that does not have one is counted as
         * skipped. A model that describes its index through `useSearch`'s
         * `shape` or `shapeMany` has no such method, so every row was skipped
         * and the command reported `imported 0, skipped 134` while doing
         * exactly nothing. It looked like a working reindex with an odd
         * number in it.
         *
         * `makeAllSearchable` is installed by the same trait, chunks the table,
         * and runs the projection the model actually declared - including the
         * batch form, which is the only way a document carrying relations gets
         * built without a query per row. So when it exists, it is the answer.
         */
        const bulk = (ModelClass as { makeAllSearchable?: (chunkSize?: number) => Promise<number> }).makeAllSearchable

        if (typeof bulk === 'function') {
          const indexed = await bulk.call(ModelClass)
          log.info(`[search] ${modelName}: imported ${indexed}, skipped 0`)
          continue
        }

        // stacksjs/stacks#1918 — if the model declared `denormalize`
        // paths, eager-load the head segment of every path so the
        // synchronous `toSearchableObject()` can resolve them out of
        // `_relations` without a per-row round-trip. Falls back to
        // `.all()` when no denormalize map is set, when the model lacks
        // a `.query()` entry point, or when `.with(...).get()` fails
        // (the search index is best-effort; we'd rather index the rows
        // without the cross-table fields than skip the whole model).
        const denormalize = typeof searchable === 'object' ? searchable.denormalize : undefined
        const eagerRelations = denormalize
          ? Array.from(new Set(Object.values(denormalize).map(path => path.split('.')[0]).filter((path): path is string => Boolean(path))))
          : []

        let imported = 0
        let skipped = 0

        const flushBatch = async (batch: Array<{ rowId: unknown, doc: Record<string, unknown> }>): Promise<void> => {
          if (batch.length === 0) return

          if (typeof addDocuments === 'function') {
            try {
              await addDocuments(tableName, batch.map(item => item.doc))
              imported += batch.length
              return
            }
            catch (batchErr) {
              log.warn(`[search] ${modelName}: batch indexing failed (${(batchErr as Error).message}); retrying rows individually`)
            }
          }

          for (const item of batch) {
            try {
              await addDocument(tableName, item.doc)
              imported++
            }
            catch (err) {
              skipped++
              log.warn(`[search] Skipped ${modelName}#${item.rowId ?? '?'}: ${(err as Error).message}`)
            }
          }
        }

        const indexRows = async (rows: SearchableRow[]): Promise<void> => {
          let batch: Array<{ rowId: unknown, doc: Record<string, unknown> }> = []

          for (const document of rows) {
            try {
              const projected = document.toSearchableObject?.()
              if (projected == null) { skipped++; continue }
              batch.push({ rowId: document.id, doc: projected })

              if (batch.length >= IMPORT_BATCH_SIZE) {
                await flushBatch(batch)
                batch = []
              }
            }
            catch (err) {
              skipped++
              log.warn(`[search] Skipped ${modelName}#${document.id ?? '?'}: ${(err as Error).message}`)
            }
          }

          if (batch.length > 0)
            await flushBatch(batch)
        }

        // Paginate when the model's query builder supports limit+offset so large
        // tables are never buffered wholesale into RAM.
        const probeQuery = typeof ModelClass.query === 'function' ? ModelClass.query() : undefined
        const canPaginate = Boolean(probeQuery && typeof probeQuery.limit === 'function' && typeof probeQuery.offset === 'function')

        if (canPaginate && typeof ModelClass.query === 'function') {
          let useEager = eagerRelations.length > 0
          let offset = 0

          while (true) {
            let chunk: SearchableRow[]

            try {
              let qb = ModelClass.query()
              if (useEager) qb = qb.with(...eagerRelations)
              chunk = await qb.limit!(IMPORT_BATCH_SIZE).offset!(offset).get()
            }
            catch (err) {
              if (useEager) {
                log.warn(`[search] ${modelName}: eager-load of [${eagerRelations.join(', ')}] failed - falling back without eager relations; denormalized fields will be null. (${(err as Error).message})`)
                useEager = false
                continue
              }

              throw err
            }

            if (chunk.length === 0) break

            await indexRows(chunk)
            if (chunk.length < IMPORT_BATCH_SIZE) break

            offset += chunk.length
          }
        }
        else {
          let documents: SearchableRow[]

          if (eagerRelations.length > 0 && typeof ModelClass.query === 'function') {
            try {
              documents = await ModelClass.query().with(...eagerRelations).get()
            }
            catch (err) {
              log.warn(`[search] ${modelName}: eager-load of [${eagerRelations.join(', ')}] failed - falling back to .all(); denormalized fields will be null. (${(err as Error).message})`)
              documents = await ModelClass.all()
            }
          }
          else {
            documents = await ModelClass.all()
          }

          await indexRows(documents)
        }

        log.info(`[search] ${modelName}: imported ${imported}, skipped ${skipped}`)
      }
    }

    log.info(modelOption)
    return ok('Successfully imported models to search engine!')
  }
  catch (error) {
    log.error(error)

    return err(error instanceof Error ? error.message : String(error))
  }
}
