import type { CLI, KeyOptions } from '@stacksjs/types'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { acquireMigrationLock } from '@stacksjs/database/migration-lock'
import { resolveEnvFile, rotateAppKeyFile } from '@stacksjs/env'
import { generateAppKey } from '@stacksjs/security/key'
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
    .option('--show', 'Display a newly generated key instead of modifying .env', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy key:generate')
    .example('buddy key:generate --show')
    .action(async (options: KeyOptions & { show?: boolean }) => {
      log.debug('Running `buddy key:generate` ...', options)

      if (options.show) {
        process.stdout.write(`${generateAppKey()}\n`)
        return
      }

      await intro('buddy key:generate')
      const result = await runAction(Action.KeyGenerate, options)

      if (resultFailed(result)) {
        await log.error('Failed to set random application key.', result.error)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      await outro('Random application key set.')
    })

  buddy
    .command('key:rotate', 'Generate an app key and retain the current key for decryption')
    .option('-f, --file <file>', 'Select an env file')
    .action(async (options: { file?: string, env?: string }) => {
      const file = resolveEnvFile(options.file, options.env ?? process.env.APP_ENV) || '.env'
      const target = realpathSync(resolve(file))
      const lock = await acquireMigrationLock('sqlite', null, { sqliteLockPath: `${target}.app-key.lock` })

      try {
        const { config, overridesReady } = await import('@stacksjs/config')
        await overridesReady.catch(() => {})
        const configured = (config.app as { previousKeys?: string | string[] } | undefined)?.previousKeys
        const previous = rotateAppKeyFile(generateAppKey(), { file }, typeof configured === 'string' ? configured.split(',') : configured)
        console.log(`Rotated APP_KEY and retained ${previous} previous key(s). Restart processes with the new keyring before re-encrypting stored data.`)
      }
      finally {
        await lock.release()
      }
    })

  buddy
    .command('key:reencrypt', 'Rewrite stored app-key ciphertext with the active key')
    .option('--dry-run', 'Count values without changing them')
    .action(async (options: { dryRun?: boolean, env?: string }) => {
      const active = process.env.APP_ENV ?? process.env.NODE_ENV
      if (options.env && options.env !== active)
        throw new Error('Start Buddy with the desired app environment and database configured before re-encrypting.')

      const { reencryptAppData } = await import('../reencrypt-app-data')
      const result = await reencryptAppData(options.dryRun === true)

      for (const { target, rewritten, remaining } of result) {
        console.log(`${target}: ${rewritten} ${options.dryRun ? 'would be rewritten' : 'rewritten'}, ${remaining} remaining.`)
      }

      const remaining = result.reduce((sum, entry) => sum + entry.remaining, 0)
      console.log(`${remaining} value(s) remain. Keep previous keys until re-encryption and verification are complete.`)
      if (remaining > 0 && !options.dryRun)
        process.exitCode = ExitCode.FatalError
    })

  onUnknownSubcommand(buddy, "key")
}
