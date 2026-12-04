import { log } from '@stacksjs/logging'

/**
 * Apply every model's declared retention policy (stacksjs/stacks#365).
 *
 * A model opts in with `traits.gdpr.retention`:
 *
 * ```ts
 * traits: { gdpr: { retention: { days: 90, action: 'delete' } } }
 * ```
 *
 * The activity feed and the request log are kept for
 * `logging.activityRetentionDays` and `logging.requestRetentionDays`, which a
 * compliance profile fills in (stacksjs/stacks#3618). Nothing is pruned for a
 * model with no retention. `buddy gdpr:prune --dry-run` shows what a run would
 * do. Each run that changes something writes a `retention` row to
 * `gdpr_requests`.
 *
 * The framework already runs this daily at 03:30, as the `gdpr/prune` action,
 * so the job carries no schedule of its own: dispatch it for a run on a
 * queue. Scheduling it in app/Scheduler.ts replaces the framework's run.
 */
export default class PruneRetainedDataJob {
  public static config = {
    withoutOverlapping: true,
    timeout: 15 * 60,
    retries: 3,
    retryAfter: [60, 300, 900],
  }

  public static async handle(): Promise<{ changed: number, results: Array<{ model: string, action: string, changed: number }> }> {
    const { pruneRetainedData } = await import('@stacksjs/orm')

    try {
      const result = await pruneRetainedData({ actor: 'scheduler' })
      const changed = result.changes.reduce((sum, change) => sum + change.changed, 0)

      if (result.skipped.length)
        log.info(`Retention: declared tables not in this database: ${result.skipped.join(', ')}`)
      log.info(`Retention applied: ${changed} row(s) changed across ${result.changes.length} model(s)`)

      return {
        changed,
        results: result.changes.map(({ model, action, changed }) => ({ model, action, changed })),
      }
    }
    catch (error) {
      log.error('Failed to apply retention policies:', error)
      throw error
    }
  }
}
