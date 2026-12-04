import type { CLI } from '@stacksjs/types'
import { release as osRelease } from 'node:os'
import process from 'node:process'
import { bold, dim, green, intro, log, onUnknownSubcommand } from '@stacksjs/cli'
import { storage } from '@stacksjs/storage'
import { stacksVersion } from '../version-info'

function isDebugEnabled(): boolean {
  const value = (process.env.DEBUG ?? process.env.APP_DEBUG ?? '').trim().toLowerCase()
  return value === 'true' || value === '1' || value === 'yes'
}

export function about(buddy: CLI): void {
  buddy
    .command('about', 'Display diagnostic information about Stacks')
    .action(async () => {
      log.debug('Running `buddy about` ...')
      await intro('buddy about')

      try {
        const pkg = await storage.readPackageJson('./package.json').catch(() => ({} as Record<string, string>))
        const appVersion = pkg.version || 'unknown'

        // Get Bun version
        const bunVersion = process.versions.bun || 'N/A'

        // Get OS information
        const os = process.platform
        const arch = process.arch
        const kernel = osRelease()

        // Get environment & drivers
        const env = process.env.APP_ENV || process.env.NODE_ENV || 'development'
        const cacheDriver = process.env.CACHE_DRIVER || 'memory'
        const dbConnection = process.env.DB_CONNECTION || 'sqlite'

        // Display information
        log.info('')
        log.info(green(bold('Stacks Framework')))
        log.info(dim('─'.repeat(50)))
        log.info('')

        log.info(bold('Version Information:'))
        log.info(`  Stacks:   ${dim(stacksVersion)}`)
        if (appVersion !== stacksVersion)
          log.info(`  App:      ${dim(appVersion)}`)
        log.info(`  Bun:      ${dim(bunVersion)}`)
        log.info('')

        log.info(bold('Environment:'))
        log.info(`  Mode:     ${dim(env)}`)
        log.info(`  OS:       ${dim(`${os} ${arch} (${kernel})`)}`)
        log.info('')

        log.info(bold('Configuration:'))
        log.info(`  Database: ${dim(dbConnection)}`)
        log.info(`  Cache:    ${dim(cacheDriver)}`)
        log.info(`  Debug:    ${dim(isDebugEnabled() ? 'enabled' : 'disabled')}`)
        log.info('')
        await log.flush()
      }
      catch (error) {
        await log.error('Failed to retrieve system information:', error)
        process.exit(1)
      }
    })

  onUnknownSubcommand(buddy, 'about')
}
