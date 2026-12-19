import { log } from '@stacksjs/logging'
import { pruneQuarantine } from '@stacksjs/malware'
import { jobDate } from './Support'

/**
 * Daily retention pruner for quarantined malware files.
 *
 * Uses `config/malware.ts` `quarantine.retentionDays` (default 30 days) to
 * remove expired objects from the private quarantine disk and their matching
 * `quarantined_files` rows. See Guardian P8.08 (stacksjs/stacks#3330).
 */
export default class PruneQuarantinedFilesJob {
  public static config = {
    schedule: '0 0 * * *',
    withoutOverlapping: true,
    timeout: 5 * 60,
    retries: 3,
    retryAfter: [60, 120, 300],
  }

  public static async handle(options: { retentionDays?: number, now?: Date } = {}) {
    try {
      log.info('Running quarantined files pruning job')
      const result = await pruneQuarantine({ ...options, now: jobDate(options.now) })
      log.info(`Pruned ${result.pruned} quarantined file(s) older than ${result.retentionDays} days`)
      return result
    }
    catch (error) {
      log.error('Failed to prune quarantined files:', error)
      throw error
    }
  }
}
