import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { lazyRunAction as runAction } from '../lazy-action'
import { intro, log, onUnknownSubcommand, outro } from '@stacksjs/cli'
import { Action } from '@stacksjs/enums'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'

export function route(buddy: CLI): void {
  const descriptions = {
    route: 'List registered application routes',
    cache: 'Compile and write the route manifest cache to disk',
    clear: 'Remove the compiled route cache file',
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

      await outro('Successfully listed routes')

      process.exit(ExitCode.Success)
    })

  buddy
    .command('route:cache', descriptions.cache)
    .option('--strict', 'Fail if any route uses an unserializable inline closure handler', { default: false })
    .option('--output [path]', 'Custom path to write the compiled route manifest')
    .example('buddy route:cache')
    .example('buddy route:cache --strict')
    .action(async (options: { strict?: boolean, output?: string }) => {
      const perf = await intro('buddy route:cache')

      try {
        const { route: appRouter, writeRouteCache } = await import('@stacksjs/router')
        await appRouter.importRoutes()
        const { path, manifest } = await writeRouteCache(
          appRouter,
          options.output || undefined,
          { strict: Boolean(options.strict) },
        )

        log.success(`Cached ${manifest.routeCount} route(s) to ${path}`)
        await outro('Routes cached successfully', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to cache routes:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('route:clear', descriptions.clear)
    .option('--path [path]', 'Custom path of the route cache file to clear')
    .example('buddy route:clear')
    .action(async (options: { path?: string }) => {
      const perf = await intro('buddy route:clear')

      try {
        const { clearRouteCache } = await import('@stacksjs/router')
        const removed = await clearRouteCache(options.path || undefined)

        if (removed)
          log.success('Route cache cleared.')
        else
          log.info('No route cache file was present.')

        await outro('Route cache clear complete', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to clear route cache:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'route')
}
