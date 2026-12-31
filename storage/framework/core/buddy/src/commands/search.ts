import type { CLI, SearchCommandOptions } from '@stacksjs/types'
import process from 'node:process'
import { lazyRunAction as runAction } from '../lazy-action'
import { intro, log, outro } from '@stacksjs/cli'
import { Action } from '@stacksjs/enums'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

export function search(buddy: CLI): void {
  const descriptions = {
    import: 'Indexes database data to search engine',
    flush: 'Flushes all data from search engine',
    settings: 'Update index settings',
    list: 'List index settings',
    model: 'Target a specific model',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('search-engine:update', descriptions.import)
    .option('-m, --model <model>', descriptions.model)
    .option('-f, --flush [flush]', descriptions.flush, { default: false })
    .option('-s, --settings [settings]', descriptions.settings, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .action(async (options: SearchCommandOptions) => {
      log.debug('Running `search-engine:update` ...', options)

      let actionString = Action.SearchEngineImport
      let introString = 'search-engine:update'

      if (options.model) {
        actionString = Action.SearchEngineImport
        introString = `search-engine:update --model ${options.model}`
      }

      if (options.settings) {
        actionString = Action.SearchEnginePushSettings
        introString = `search-engine:update --settings`
      }

      if (options.flush) {
        actionString = Action.SearchEngineFlush
        introString = `search-engine:update --flush`
      }

      const perf = await intro(introString)
      const result = await runAction(actionString, options)

      if (resultFailed(result)) {
        await outro(
          'While running the search-engine:update command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(`Successfully imported model data to search engine.`, {
        startTime: perf,
        useSeconds: true,
      })

      // process.exit(ExitCode.Success)
    })

  buddy
    .command('search-engine:settings', descriptions.list)
    .option('-m, --model <model>', descriptions.model)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: SearchCommandOptions) => {
      log.debug('Running `search-engine:settings` ...', options)

      const perf = await intro('search-engine:settings')
      const result = await runAction(Action.SearchEngineListSettings, options)

      if (resultFailed(result)) {
        await outro(
          'While running the search-engine:settings command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(`Successfully listed search engine index settings.`, {
        startTime: perf,
        useSeconds: true,
      })

      process.exit(ExitCode.Success)
    })

  // Scout-style short aliases (stacksjs/stacks#1891). Verb-first
  // names that read naturally next to the model: `buddy search:reindex
  // Post` and `buddy search:flush Post`. Both delegate to the
  // existing `SearchEngineImport` / `SearchEngineFlush` actions.
  buddy
    .command('search:reindex [model]', 'Re-index a model (Scout-style alias for search-engine:update)')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--swap', 'Build a new versioned index, verify it, then point the alias at it (zero downtime)', { default: false })
    .option('--keep-previous', 'With --swap: keep the previous index for rollback with search:alias', { default: false })
    .option('--replace-collection', 'With --swap: replace an index that is not yet an alias (brief gap while it is replaced)', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (model: string | undefined, options: SearchCommandOptions & { swap?: boolean, keepPrevious?: boolean, replaceCollection?: boolean }) => {
      const opts = { ...options, model: model ?? '' }
      log.debug('Running `search:reindex` ...', opts)

      if (!options.swap && (options.keepPrevious || options.replaceCollection)) {
        await log.error('--keep-previous and --replace-collection only apply with --swap')
        process.exit(ExitCode.InvalidArgument)
      }

      const perf = await intro(`search:reindex${model ? ` ${model}` : ''}${options.swap ? ' --swap' : ''}`)
      const result = await runAction(options.swap ? Action.SearchEngineReindexSwap : Action.SearchEngineImport, opts)

      if (resultFailed(result)) {
        await outro(
          'While running the search:reindex command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(model ? `Reindexed ${model}.` : 'Reindexed all searchable models.', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  buddy
    .command('search:flush [model]', 'Delete all documents from a model index (Scout-style alias)')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (model: string | undefined, options: SearchCommandOptions) => {
      const opts = { ...options, model: model ?? '', flush: true }
      log.debug('Running `search:flush` ...', opts)
      const perf = await intro(`search:flush${model ? ` ${model}` : ''}`)
      const result = await runAction(Action.SearchEngineFlush, opts)

      if (resultFailed(result)) {
        await outro(
          'While running the search:flush command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(model ? `Flushed ${model} from search.` : 'Flushed all model indices.', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  // A JSONL file (optionally .zst or .gz) streamed into an index with
  // bounded memory: the path for data that does not come from a model.
  buddy
    .command('search:import <index> <file>', 'Stream a .jsonl / .jsonl.zst file into a search index')
    .option('--batch-size <size>', 'Documents per request', { default: 1000 })
    .option('--concurrency <count>', 'Requests in flight at once', { default: 4 })
    .option('--action <action>', 'create, upsert, update or emplace', { default: 'upsert' })
    .option('--failures <path>', 'Append every refused document to this NDJSON file')
    .action(async (index: string, file: string, options: { batchSize?: number | string, concurrency?: number | string, action?: string, failures?: string }) => {
      const { importJsonlFile, searchEngineReady } = await import('@stacksjs/search-engine')
      const action = String(options.action ?? 'upsert')

      if (!['create', 'upsert', 'update', 'emplace'].includes(action)) {
        await log.error(`--action must be create, upsert, update or emplace, not ${action}`)
        process.exit(ExitCode.InvalidArgument)
      }

      const perf = await intro(`search:import ${index} ${file}`)
      let lastReport = 0

      try {
        const result = await importJsonlFile(await searchEngineReady(), index, file, {
          action: action as 'create' | 'upsert' | 'update' | 'emplace',
          batchSize: Number(options.batchSize ?? 1000),
          concurrency: Number(options.concurrency ?? 4),
          failureLogPath: options.failures,
          onProgress: ({ imported, failed }) => {
            if (imported + failed - lastReport >= 100_000) {
              lastReport = imported + failed
              log.info(`${imported} imported, ${failed} failed`)
            }
          },
        })
        for (const failure of result.failureSample.slice(0, 10))
          log.warn(`line ${failure.line ?? '?'}${failure.id !== undefined ? ` (id ${String(failure.id)})` : ''}: ${failure.error}`)
        await outro(`${result.imported} imported, ${result.failed} failed${result.failureLogPath && result.failed ? `; every failure is in ${result.failureLogPath}` : ''}`, { startTime: perf, useSeconds: true })
        process.exit(result.failed > 0 ? ExitCode.FatalError : ExitCode.Success)
      }
      catch (error) {
        await outro('search:import failed', { startTime: perf, useSeconds: true }, error as Error)
        process.exit(ExitCode.FatalError)
      }
    })

  // Aliases, for inspecting a --swap and rolling one back: list them all,
  // show one, point one at another index, or delete one.
  buddy
    .command('search:alias [alias] [index]', 'List search aliases, show one, or point one at an index (rollback)')
    .option('--delete', 'Delete the alias (the index behind it is kept)', { default: false })
    .action(async (alias: string | undefined, index: string | undefined, options: { delete?: boolean }) => {
      const { manageSearchAlias } = await import('@stacksjs/search-engine')
      const result = await manageSearchAlias(alias, index, { delete: options.delete })

      if (result.isErr) {
        await log.error(result.error)
        process.exit(ExitCode.FatalError)
      }

      if (options.delete)
        console.log(`Deleted alias "${alias}"`)
      else if (result.value.length === 0)
        console.log('No aliases')
      else
        for (const entry of result.value) console.log(`${entry.alias} -> ${entry.index}`)
      process.exit(ExitCode.Success)
    })

  // Health, memory and documents per index for the configured engine. Exits
  // non-zero when the engine is not ready, so a deploy script can wait on it.
  buddy
    .command('search:status', 'Show the search engine\'s health, memory and documents per index')
    .option('--json', 'Print the status as JSON', { default: false })
    .action(async (options: { json?: boolean }) => {
      const { config, overridesReady } = await import('@stacksjs/config')
      await overridesReady.catch(() => {})
      const { formatSearchEngineStatus, readSearchEngineStatus, searchEngineReady } = await import('@stacksjs/search-engine')
      const driver = await searchEngineReady()
      const status = await readSearchEngineStatus(String(config.searchEngine?.driver ?? 'meilisearch'), driver)
      if (options.json)
        console.log(JSON.stringify({ ...status, metrics: status.metrics ? { ...status.metrics, raw: undefined } : undefined }, null, 2))
      else
        console.log(formatSearchEngineStatus(status))
      process.exit(status.health.ok ? ExitCode.Success : ExitCode.FatalError)
    })
}
