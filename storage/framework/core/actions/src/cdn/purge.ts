import type { CdnPurgeRequest } from '@stacksjs/cloud'
import process from 'node:process'
import { purgeCdn } from '@stacksjs/cloud'
import { log } from '@stacksjs/logging'
import { parseCdnPurgeArgs } from './purge-options'

// `buddy cdn:purge` (stacksjs/stacks#3567): purge the configured CDN now.
let request: CdnPurgeRequest

try {
  request = parseCdnPurgeArgs(process.argv.slice(2))
}
catch (error) {
  await log.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

const result = await purgeCdn(request)

if (result.provider === 'none') {
  await log.error(result.results[0]?.error ?? 'No CDN is configured.')
  process.exit(1)
}

for (const batch of result.results) {
  const what = batch.kind === 'everything' ? 'everything' : `${batch.items.length} ${batch.kind}${batch.items.length === 1 ? '' : 's'}`
  if (batch.ok)
    log.success(`${result.provider}: purged ${what}${batch.id ? ` (invalidation ${batch.id})` : ''}`)
  else
    await log.error(`${result.provider}: could not purge ${what}: ${batch.error}`)
}

process.exit(result.ok ? 0 : 1)
