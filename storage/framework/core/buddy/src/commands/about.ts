import type { CLI } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { release as osRelease } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { bold, cyan, dim, formatTable, green, intro, log, onUnknownSubcommand, yellow } from '@stacksjs/cli'
import { loadAppRelease } from '@stacksjs/env/app-release'
import { ExitCode } from '@stacksjs/types'
import { stacksVersion } from '../version-info'

export type AboutSectionName = 'environment' | 'drivers' | 'cache'

export interface AboutInfo {
  environment: {
    appName: string
    /** The installed Stacks framework version. */
    stacksVersion: string
    /** The application's own package.json version. */
    appVersion: string
    /** Deployed Git commit SHA (`APP_RELEASE` or `.stacks-release`), when set. */
    release?: string
    /** Deployed release identifier (`APP_RELEASE_ID` or `.stacks-release`), when set. */
    releaseId?: string
    bunVersion: string
    nodeVersion: string
    environment: string
    debugMode: boolean
    url: string
    maintenanceMode: boolean
    os: string
  }
  drivers: {
    database: string
    cache: string
    queue: string
    mail: string
    storage: string
    searchEngine: string
    realtime: string
    session: string
  }
  cache: {
    routes: boolean
    config: boolean
    views: boolean
  }
}

function pickConfigValue(cfg: Record<string, unknown>, paths: string[]): string | undefined {
  for (const path of paths) {
    let cur: unknown = cfg

    for (const part of path.split('.')) {
      if (cur && typeof cur === 'object' && part in cur)
        cur = (cur as Record<string, unknown>)[part]
      else {
        cur = undefined
        break
      }
    }

    if (typeof cur === 'string' && cur.trim())
      return cur.trim()
    if (typeof cur === 'boolean')
      return String(cur)
  }

  return undefined
}

function readSetting(
  cfg: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  configPaths: string[],
  envKeys: string[],
  fallback: string,
): string {
  for (const key of envKeys) {
    const val = env[key]
    if (typeof val === 'string' && val.trim())
      return val.trim()
  }

  const fromConfig = pickConfigValue(cfg, configPaths)
  if (fromConfig !== undefined)
    return fromConfig

  return fallback
}

function readBoolSetting(
  cfg: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  configPaths: string[],
  envKeys: string[],
  fallback: boolean,
): boolean {
  for (const key of envKeys) {
    const val = env[key]

    if (typeof val === 'string' && val.trim()) {
      const lower = val.trim().toLowerCase()
      return lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on'
    }
  }

  const fromConfig = pickConfigValue(cfg, configPaths)
  if (fromConfig !== undefined)
    return fromConfig.toLowerCase() === 'true' || fromConfig === '1'

  return fallback
}

/**
 * Inspect live runtime, config, driver, and cache state for `buddy about`.
 */
export async function gatherAboutInfo(options: {
  cwd?: string
  env?: NodeJS.ProcessEnv
  config?: Record<string, unknown>
  routeCachePath?: string
} = {}): Promise<AboutInfo> {
  const cwd = options.cwd ?? process.cwd()
  const resolvedEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) }
  loadAppRelease(cwd, resolvedEnv)
  const env = resolvedEnv
  const release = env.APP_RELEASE?.trim() || undefined
  const releaseId = env.APP_RELEASE_ID?.trim() || undefined

  let cfg: Record<string, unknown> = options.config ?? {}
  if (!options.config) {
    try {
      const { config, overridesReady } = await import('@stacksjs/config')
      await overridesReady.catch(() => {})
      cfg = (config as unknown as Record<string, unknown>) ?? {}
    }
    catch {
      cfg = {}
    }
  }

  // The framework version comes from buddy's own metadata; the project's
  // package.json describes the app, which is reported separately.
  let appVersion = 'unknown'
  try {
    const { storage } = await import('@stacksjs/storage')
    const pkg = await storage.readPackageJson(join(cwd, 'package.json'))
    appVersion = pkg.version || 'unknown'
  }
  catch {
    appVersion = 'unknown'
  }

  const maintenanceFileExists = existsSync(join(cwd, 'storage/framework/down'))
    || existsSync(join(cwd, 'storage/framework/maintenance.json'))
  const maintenanceMode = maintenanceFileExists
    || readBoolSetting(cfg, env, ['app.maintenance'], ['APP_MAINTENANCE'], false)

  const { hasRouteCache } = await import('@stacksjs/router')
  const routeCached = options.routeCachePath
    ? hasRouteCache(options.routeCachePath)
    : hasRouteCache()

  return {
    environment: {
      appName: readSetting(cfg, env, ['app.name'], ['APP_NAME'], 'Stacks'),
      stacksVersion,
      appVersion,
      ...(release ? { release } : {}),
      ...(releaseId ? { releaseId } : {}),
      bunVersion: typeof Bun !== 'undefined' ? Bun.version : (process.versions.bun || 'N/A'),
      nodeVersion: process.versions.node || 'N/A',
      environment: readSetting(cfg, env, ['app.env'], ['APP_ENV', 'NODE_ENV'], 'development'),
      debugMode: readBoolSetting(cfg, env, ['app.debug'], ['APP_DEBUG', 'DEBUG'], false),
      url: readSetting(cfg, env, ['app.url'], ['APP_URL'], 'http://localhost:3000'),
      maintenanceMode,
      os: `${process.platform} ${process.arch} (${osRelease()})`,
    },
    drivers: {
      database: readSetting(cfg, env, ['database.default'], ['DB_CONNECTION'], 'sqlite'),
      cache: readSetting(cfg, env, ['cache.driver', 'cache.default'], ['CACHE_DRIVER'], 'memory'),
      queue: readSetting(cfg, env, ['queue.default', 'queue.driver'], ['QUEUE_DRIVER', 'QUEUE_CONNECTION'], 'sync'),
      mail: readSetting(cfg, env, ['email.default', 'email.driver', 'mail.driver'], ['MAIL_MAILER', 'MAIL_DRIVER'], 'log'),
      storage: readSetting(cfg, env, ['filesystems.driver', 'storage.driver', 'filesystems.default'], ['STORAGE_DRIVER', 'FILESYSTEM_DISK', 'FILESYSTEM_DRIVER'], 'local'),
      searchEngine: readSetting(cfg, env, ['searchEngine.driver', 'search.driver'], ['SEARCH_ENGINE_DRIVER', 'SEARCH_DRIVER'], 'meilisearch'),
      realtime: readSetting(cfg, env, ['realtime.driver'], ['REALTIME_DRIVER', 'BROADCAST_DRIVER'], 'socket'),
      session: readSetting(cfg, env, ['session.driver', 'auth.session.driver'], ['SESSION_DRIVER'], 'cookie'),
    },
    cache: {
      routes: routeCached,
      config: existsSync(join(cwd, 'storage/framework/cache/config.json')),
      views: existsSync(join(cwd, 'storage/framework/stx')),
    },
  }
}

export function filterAboutSections(info: AboutInfo, only?: string): Partial<AboutInfo> {
  if (!only || !only.trim())
    return info

  const requested = new Set(only.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
  const out: Partial<AboutInfo> = {}
  if (requested.has('environment') || requested.has('env'))
    out.environment = info.environment
  if (requested.has('drivers') || requested.has('driver'))
    out.drivers = info.drivers
  if (requested.has('cache') || requested.has('caches'))
    out.cache = info.cache
  return out
}

export function formatAboutInfo(data: Partial<AboutInfo>): string {
  const blocks: string[] = []

  if (data.environment) {
    const e = data.environment
    blocks.push(bold(green('Environment')))
    blocks.push(formatTable(
      ['Setting', 'Value'],
      [
        ['App Name', cyan(e.appName)],
        ['Stacks Version', e.stacksVersion],
        ...(e.appVersion !== e.stacksVersion ? [['App Version', e.appVersion]] : []),
        ...(e.release ? [['Release', e.release]] : []),
        ...(e.releaseId ? [['Release ID', e.releaseId]] : []),
        ['Bun Version', e.bunVersion],
        ['Node Compat', e.nodeVersion],
        ['Environment', e.environment === 'production' ? green(e.environment) : yellow(e.environment)],
        ['Debug Mode', e.debugMode ? yellow('ENABLED') : green('OFF')],
        ['URL', e.url],
        ['Maintenance Mode', e.maintenanceMode ? yellow('ENABLED') : green('OFF')],
        ['OS / Arch', dim(e.os)],
      ],
    ))
  }

  if (data.drivers) {
    const d = data.drivers
    blocks.push(bold(green('Drivers')))
    blocks.push(formatTable(
      ['Subsystem', 'Driver'],
      [
        ['Database', cyan(d.database)],
        ['Cache', cyan(d.cache)],
        ['Queue', cyan(d.queue)],
        ['Mail', cyan(d.mail)],
        ['Storage', cyan(d.storage)],
        ['Search Engine', cyan(d.searchEngine)],
        ['Realtime', cyan(d.realtime)],
        ['Session', cyan(d.session)],
      ],
    ))
  }

  if (data.cache) {
    const c = data.cache
    blocks.push(bold(green('Cache')))
    blocks.push(formatTable(
      ['Artifact', 'Status'],
      [
        ['Routes', c.routes ? green('CACHED') : dim('NOT CACHED')],
        ['Config', c.config ? green('CACHED') : dim('NOT CACHED')],
        ['Views', c.views ? green('CACHED') : dim('NOT CACHED')],
      ],
    ))
  }

  return blocks.join('\n\n')
}

export function about(buddy: CLI): void {
  buddy
    .command('about', 'Display diagnostic information about your Stacks application')
    .option('--only [sections]', 'Filter displayed sections (comma-separated: environment,drivers,cache)')
    .option('--json', 'Output diagnostic information as JSON', { default: false })
    .example('buddy about')
    .example('buddy about --only environment,drivers')
    .example('buddy about --json')
    .action(async (options: { only?: string, json?: boolean }) => {
      log.debug('Running `buddy about` ...')
      if (!options.json)
        await intro('buddy about')

      try {
        const info = await gatherAboutInfo()
        const filtered = filterAboutSections(info, options.only)

        if (Object.keys(filtered).length === 0) {
          await log.error(`No matching sections for --only="${options.only}". Valid sections: environment, drivers, cache.`)
          process.exit(ExitCode.InvalidArgument)
        }

        if (options.json) {
          process.stdout.write(`${JSON.stringify(filtered, null, 2)}\n`)
        }
        else {
          process.stdout.write(`\n${formatAboutInfo(filtered)}\n\n`)
        }

        await log.flush()
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to retrieve system information:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'about')
}
