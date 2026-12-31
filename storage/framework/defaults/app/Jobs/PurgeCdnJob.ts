import type { CdnPurgeRequest } from '@stacksjs/cloud'
import { purgeCdn } from '@stacksjs/cloud'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'

/**
 * Purge the CDN from a queue (stacksjs/stacks#3567), so a model event or a job
 * can drop cached responses without waiting on the provider:
 *
 * ```ts
 * import { job } from '@stacksjs/queue'
 * await job('PurgeCdn', { tags: ['suggest'] }).dispatch()
 * ```
 *
 * Purges are idempotent, so a batch the provider refused is retried with
 * backoff. With no CDN configured the job fails at once: retrying cannot help.
 */
export default new Job({
  name: 'PurgeCdn',
  description: 'Purge cached responses from the configured CDN',
  queue: 'default',
  tries: 3,
  backoff: [10, 60, 300],

  async handle(request: CdnPurgeRequest) {
    const result = await purgeCdn(request)
    const failed = result.results.filter(batch => !batch.ok)
    if (result.provider === 'none')
      throw Object.assign(new Error(failed[0]?.error ?? 'No CDN is configured.'), { status: 400 })
    if (failed.length > 0)
      throw new Error(`[PurgeCdn] ${result.provider} refused ${failed.length} of ${result.results.length} purge call(s): ${failed.map(batch => batch.error).join('; ')}`)

    log.info(`[PurgeCdn] Purged through ${result.provider}: ${result.results.map(batch => batch.kind === 'everything' ? 'everything' : `${batch.items.length} ${batch.kind}(s)`).join(', ')}`)
  },
})
