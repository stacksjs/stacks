import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { intro, log, onUnknownSubcommand, outro } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

const VALID_CACHE_STORES = new Set(['memory', 'redis', 'singlestore', 'sqlite', 'lru', 'failover'])

export interface CacheStoreLike {
  clear: () => Promise<void>
  forget?: (key: string) => Promise<boolean>
  delete?: (key: string) => Promise<boolean>
  del?: (keys: string | string[]) => Promise<number>
}

export interface CacheClearResult {
  cleared: boolean
  store: string
}

export interface CacheForgetResult {
  key: string
  forgotten: boolean
  store: string
}

/**
 * Resolve the target cache store: either the application's default configured
 * `cache` singleton or an explicit named driver via `cacheFromConfig`.
 */
export async function resolveCacheTarget(storeName?: string): Promise<{ store: CacheStoreLike, name: string }> {
  const { cache, cacheFromConfig } = await import('@stacksjs/cache')
  const { awaitConfig, config } = await import('@stacksjs/config')
  await awaitConfig().catch(() => {})

  const cacheCfg = (config as { cache?: Record<string, unknown> }).cache
  const normalized = storeName?.trim().toLowerCase()

  if (!normalized) {
    const activeDriver = typeof cacheCfg?.driver === 'string' ? cacheCfg.driver : 'default'
    return { store: cache, name: activeDriver }
  }

  if (!VALID_CACHE_STORES.has(normalized)) {
    throw new Error(
      `Unknown cache store "${storeName}". Expected one of: ${[...VALID_CACHE_STORES].join(', ')}.`,
    )
  }

  const instance = cacheFromConfig({
    ...(cacheCfg as Record<string, unknown> | undefined),
    driver: normalized as 'memory' | 'redis' | 'singlestore' | 'sqlite' | 'lru' | 'failover',
  })
  return { store: instance, name: normalized }
}

/**
 * Flush all entries in the selected cache store.
 */
export async function runCacheClear(options: { store?: string, target?: CacheStoreLike } = {}): Promise<CacheClearResult> {
  const resolved = options.target
    ? { store: options.target, name: options.store?.trim() || 'custom' }
    : await resolveCacheTarget(options.store)

  await resolved.store.clear()
  return {
    cleared: true,
    store: resolved.name,
  }
}

/**
 * Remove a single key from the selected cache store.
 */
export async function runCacheForget(
  key: string,
  options: { store?: string, target?: CacheStoreLike } = {},
): Promise<CacheForgetResult> {
  const trimmedKey = key.trim()
  if (!trimmedKey)
    throw new Error('Cache key must be a non-empty string.')

  const resolved = options.target
    ? { store: options.target, name: options.store?.trim() || 'custom' }
    : await resolveCacheTarget(options.store)

  let forgotten = false
  if (typeof resolved.store.delete === 'function') {
    forgotten = Boolean(await resolved.store.delete(trimmedKey))
  }
  else if (typeof resolved.store.forget === 'function') {
    forgotten = await resolved.store.forget(trimmedKey)
  }
  else if (typeof resolved.store.del === 'function') {
    forgotten = (await resolved.store.del(trimmedKey)) > 0
  }

  return {
    key: trimmedKey,
    forgotten,
    store: resolved.name,
  }
}

export function cacheCommands(buddy: CLI): void {
  buddy
    .command('cache:clear', 'Flush the application cache')
    .option('--store <name>', 'Target a specific cache store driver (memory, sqlite, lru, redis, singlestore, failover)')
    .option('--json', 'Output clear result as JSON', { default: false })
    .example('buddy cache:clear')
    .example('buddy cache:clear --store sqlite')
    .action(async (options: { store?: string, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy cache:clear')

      try {
        const result = await runCacheClear({ store: options.store })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(`Application cache cleared (store: ${result.store}).`)
        await outro('Cache cleared successfully', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to clear cache:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('cache:forget <key>', 'Remove a specific item from the application cache')
    .option('--store <name>', 'Target a specific cache store driver (memory, sqlite, lru, redis, singlestore, failover)')
    .option('--json', 'Output forget result as JSON', { default: false })
    .example('buddy cache:forget homepage:hero')
    .example('buddy cache:forget user:42 --store redis')
    .action(async (key: string, options: { store?: string, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy cache:forget')

      try {
        const result = await runCacheForget(key, { store: options.store })

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        if (result.forgotten)
          log.success(`Removed "${result.key}" from cache (store: ${result.store}).`)
        else
          log.info(`Cache key "${result.key}" was not present (store: ${result.store}).`)

        await outro('Cache forget complete', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error(`Failed to forget cache key "${key}":`, error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'cache')
}
