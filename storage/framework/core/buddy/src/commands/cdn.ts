import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { lazyRunAction as runAction } from '../lazy-action'
import { intro, log, onUnknownSubcommand, outro } from '@stacksjs/cli'
import { Action } from '@stacksjs/enums'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

export function cdn(buddy: CLI): void {
  const descriptions = {
    url: 'Full URLs to purge (comma-separated, repeatable)',
    tag: 'Cache tags to purge, as `.cache({ tags })` set them (Cloudflare, Fastly surrogate keys)',
    prefix: 'Path prefixes to purge, e.g. /v1/suggest (CloudFront)',
    all: 'Purge everything the CDN has cached for the app',
    verbose: 'Enable verbose output',
  }

  // cdn:purge - Purge the configured CDN at runtime (stacksjs/stacks#3567)
  buddy
    .command('cdn:purge', 'Purge cached responses from the CDN by URL, tag, prefix or everything')
    .option('--url [url]', descriptions.url)
    .option('--tag [tag]', descriptions.tag)
    .option('--prefix [prefix]', descriptions.prefix)
    .option('--all', descriptions.all, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options) => {
      log.debug('Running `buddy cdn:purge` ...', options)

      const perf = await intro('buddy cdn:purge')
      const result = await runAction(Action.CdnPurge, options)

      if (resultFailed(result)) {
        await outro('While purging the CDN, there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }

      await outro('CDN purged.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  onUnknownSubcommand(buddy, 'cdn')
}
