import type { CLI } from '@stacksjs/types'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { bold, cyan, dim, green, intro, log, onUnknownSubcommand, outro, yellow } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

export interface OptimizeOptions {
  configPath?: string
  routePath?: string
  strictRoutes?: boolean
  configSnapshot?: Record<string, unknown>
  router?: import('@stacksjs/router').StacksRouterInstance
}

export interface OptimizeResult {
  config: {
    cached: boolean
    path: string
    sections: number
    bytes: number
  }
  routes: {
    cached: boolean
    path?: string
    routeCount: number
    skippedReason?: string
  }
}

export interface OptimizeClearOptions {
  configPath?: string
  routePath?: string
  viewCacheDir?: string
}

export interface OptimizeClearResult {
  config: boolean
  routes: boolean
  views: {
    cleared: boolean
    path: string
    entriesRemoved: number
  }
}

/**
 * Compile and persist configuration and route caches for production startup.
 * Route caching is best-effort when a project has no loadable routes or uses
 * inline closures, so config caching still succeeds cleanly.
 */
export async function runOptimize(options: OptimizeOptions = {}): Promise<OptimizeResult> {
  const { awaitConfig, writeConfigCache } = await import('@stacksjs/config')
  if (!options.configSnapshot)
    await awaitConfig().catch(() => {})

  const configResult = writeConfigCache(options.configSnapshot, options.configPath)

  let routeResult: OptimizeResult['routes'] = {
    cached: false,
    routeCount: 0,
  }

  try {
    const { route: appRouter, writeRouteCache } = await import('@stacksjs/router')
    const targetRouter = options.router ?? appRouter
    if (!options.router)
      await targetRouter.importRoutes()
    const written = await writeRouteCache(targetRouter, options.routePath, {
      strict: Boolean(options.strictRoutes),
    })
    routeResult = {
      cached: true,
      path: written.path,
      routeCount: written.manifest.routeCount,
    }
  }
  catch (error) {
    routeResult = {
      cached: false,
      routeCount: 0,
      skippedReason: error instanceof Error ? error.message : String(error),
    }
  }

  return {
    config: {
      cached: true,
      path: configResult.path,
      sections: configResult.sections,
      bytes: configResult.bytes,
    },
    routes: routeResult,
  }
}

/**
 * Remove compiled configuration, route, and STX view caches from disk.
 */
export async function runOptimizeClear(options: OptimizeClearOptions = {}): Promise<OptimizeClearResult> {
  const { clearConfigCache } = await import('@stacksjs/config')
  const { clearRouteCache } = await import('@stacksjs/router')

  const configCleared = clearConfigCache(options.configPath)
  const routesCleared = await clearRouteCache(options.routePath)

  const viewCacheDir = options.viewCacheDir ?? join(process.cwd(), 'storage', 'framework', 'stx')
  let entriesRemoved = 0
  let viewsCleared = false

  if (existsSync(viewCacheDir)) {
    const entries = readdirSync(viewCacheDir)

    for (const entry of entries) {
      rmSync(join(viewCacheDir, entry), { recursive: true, force: true })
      entriesRemoved++
    }

    viewsCleared = entriesRemoved > 0
  }

  return {
    config: configCleared,
    routes: routesCleared,
    views: {
      cleared: viewsCleared,
      path: viewCacheDir,
      entriesRemoved,
    },
  }
}

export function optimize(buddy: CLI): void {
  buddy
    .command('optimize', 'Cache configuration and routes for faster production boot')
    .option('--json', 'Output optimization results as JSON', { default: false })
    .example('buddy optimize')
    .example('buddy optimize --json')
    .action(async (options: { json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy optimize')

      try {
        const result = await runOptimize()

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        process.stdout.write(`${bold('Cached framework artifacts:')}\n`)
        process.stdout.write(`  ${green('✓')} Config  ${dim(`${result.config.sections} section(s), ${result.config.bytes} bytes`)}  ${cyan(result.config.path)}\n`)

        if (result.routes.cached) {
          process.stdout.write(`  ${green('✓')} Routes  ${dim(`${result.routes.routeCount} route(s)`)}  ${cyan(result.routes.path ?? '')}\n`)
        }
        else {
          process.stdout.write(`  ${yellow('!')} Routes  ${dim(`skipped (${result.routes.skippedReason ?? 'no routes available'})`)}\n`)
        }

        await outro('Application optimized', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to optimize application:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('optimize:clear', 'Remove cached configuration, route, and compiled view files')
    .option('--json', 'Output cache-clear results as JSON', { default: false })
    .example('buddy optimize:clear')
    .example('buddy optimize:clear --json')
    .action(async (options: { json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy optimize:clear')

      try {
        const result = await runOptimizeClear()

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        process.stdout.write(`${bold('Cleared cached artifacts:')}\n`)
        process.stdout.write(`  ${result.config ? green('✓') : dim('•')} Config cache  ${result.config ? 'cleared' : dim('not present')}\n`)
        process.stdout.write(`  ${result.routes ? green('✓') : dim('•')} Route cache   ${result.routes ? 'cleared' : dim('not present')}\n`)
        process.stdout.write(`  ${result.views.cleared ? green('✓') : dim('•')} View cache    ${result.views.cleared ? `cleared (${result.views.entriesRemoved} item(s))` : dim('already empty')}\n`)

        await outro('Cached bootstrap files cleared', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to clear optimization caches:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'optimize')
}
