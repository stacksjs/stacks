import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { lazyRunAction as runAction } from '../lazy-action'
import { intro, log, onUnknownSubcommand, outro } from '@stacksjs/cli'
import { Action } from '@stacksjs/enums'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

export function webhooks(buddy: CLI): void {
  const descriptions = {
    days: 'Keep attempts finished within this many days (default: notification.webhooks.retentionDays, 30)',
    verbose: 'Enable verbose output',
  }

  // webhooks:prune - Delete old outbound webhook delivery attempts (stacksjs/stacks#3573).
  // The scheduler runs it daily; this is for running it now.
  buddy
    .command('webhooks:prune', 'Delete finished webhook delivery attempts older than the retention window')
    .option('--days [days]', descriptions.days)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options) => {
      log.debug('Running `buddy webhooks:prune` ...', options)

      const perf = await intro('buddy webhooks:prune')
      const result = await runAction(Action.WebhooksPrune, options)

      if (resultFailed(result)) {
        await outro('While pruning webhook deliveries, there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }

      await outro('Webhook deliveries pruned.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  onUnknownSubcommand(buddy, 'webhooks')
}
