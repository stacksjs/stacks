import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { $ } from 'bun'
import { log } from '@stacksjs/logging'
import { projectPath } from '@stacksjs/path'
import { onUnknownSubcommand } from '@stacksjs/cli'

export function outdated(buddy: CLI): void {
  const descriptions = {
    outdated: 'List all the outdated project dependencies',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('outdated', descriptions.outdated)
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async () => {
      log.debug('Running `buddy outdated` ...')

      const result = await $`bun outdated`.cwd(projectPath()).nothrow().quiet()
      const stdout = result.stdout.toString().trimEnd()
      const stderr = result.stderr.toString().trimEnd()

      if (stdout)
        console.log(stdout)

      if (result.exitCode !== 0) {
        if (stderr)
          await log.error(stderr)
        else if (!stdout)
          await log.error(`bun outdated exited with code ${result.exitCode}`)
        process.exitCode = result.exitCode
      }
    })

  onUnknownSubcommand(buddy, 'outdated')
}
