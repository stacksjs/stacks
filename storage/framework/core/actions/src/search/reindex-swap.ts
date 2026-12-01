import process from 'node:process'
import { parseOptions } from '@stacksjs/cli'
import { log } from '@stacksjs/logging'
import { reindexModelsWithSwap } from '@stacksjs/search-engine'
import { prepareSearchModels } from './bootstrap'

await prepareSearchModels()

const options = parseOptions()

const result = await reindexModelsWithSwap((options.model as string) || undefined, {
  keepPrevious: options.keepPrevious === true,
  replaceCollection: options.replaceCollection === true,
})

if (result?.isErr) {
  console.error(result.error)
  await log.error('Reindexing with swap failed', result.error)
  await log.flush()
  process.exit(1)
}

await log.flush()
process.exit(0)
