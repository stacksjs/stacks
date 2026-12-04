import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { runAction } from '@stacksjs/actions'
import { intro, onUnknownSubcommand, outro } from "@stacksjs/cli"
import { Action } from '@stacksjs/enums'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

export function route(buddy: CLI): void {
  const descriptions = {
    route: 'List registered application routes',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('route:list', descriptions.route)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: { verbose?: boolean }) => {
      const perf = await intro('buddy route:list')
      const result = await runAction(Action.RouteList, options)

      if (resultFailed(result)) {
        await outro(
          'While running the route:list command, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro(`Successfully listed routes`)

      process.exit(ExitCode.Success)
    })

  onUnknownSubcommand(buddy, "route")
}
