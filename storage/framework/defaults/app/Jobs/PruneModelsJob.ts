import type { PrunableOptions } from '@stacksjs/orm'
import { log } from '@stacksjs/logging'

interface PrunableModelConfig {
  table: string
  olderThanDays?: number
  column?: string
  query?: PrunableOptions['query']
}

export default class PruneModelsJob {
  public static config = {
    schedule: '0 0 * * *', // Daily at midnight
    withoutOverlapping: true,
    timeout: 5 * 60,
    retries: 3,
    retryAfter: [60, 120, 300],
  }

  /**
   * The models to prune and their configurations.
   * Add entries here to register prunable models.
   */
  private static prunableModels: PrunableModelConfig[] = []

  /**
   * Register a model for pruning.
   */
  public static register(table: string, options: Omit<PrunableModelConfig, 'table'> = {}): void {
    const { olderThanDays } = options
    if (olderThanDays !== undefined && (!Number.isFinite(olderThanDays) || olderThanDays < 0))
      throw new RangeError('[PruneModels] olderThanDays must be a finite, non-negative number')

    PruneModelsJob.prunableModels.push({ ...options, table })
  }

  public static async handle(): Promise<{ total: number, results: Array<{ table: string, pruned: number }> }> {
    try {
      log.info('Running model pruning job')

      const { prunable } = await import('@stacksjs/orm')

      const results: Array<{ table: string, pruned: number }> = []
      let total = 0

      for (const model of PruneModelsJob.prunableModels) {
        const pruned = await prunable(model.table, {
          olderThanDays: model.olderThanDays,
          column: model.column,
          query: model.query,
        })

        results.push({ table: model.table, pruned })
        total += pruned
      }

      log.info(`Model pruning complete: ${total} records pruned across ${results.length} models`)

      return { total, results }
    }
    catch (error) {
      log.error('Failed to prune models:', error)
      throw error
    }
  }
}
