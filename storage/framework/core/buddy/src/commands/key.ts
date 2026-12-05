import type { CLI, KeyOptions } from '@stacksjs/types'
import process from 'node:process'
import { lazyRunAction as runAction } from '../lazy-action'
import { intro, log, onUnknownSubcommand, outro } from "@stacksjs/cli"
import { Action } from '@stacksjs/enums'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

export function key(buddy: CLI): void {
  const descriptions = {
    command: 'Generate and set the application key',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('key:generate', descriptions.command)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options: KeyOptions) => {
      log.debug('Running `buddy key:generate` ...', options)

      await intro('buddy key:generate')
      const result = await runAction(Action.KeyGenerate, options)

      if (resultFailed(result)) {
        await log.error('Failed to set random application key.', result.error)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      await outro('Random application key set.')
    })

  onUnknownSubcommand(buddy, "key")
}
