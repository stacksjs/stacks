import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { lazyRunAction as runAction } from '../lazy-action'
import { intro, log, onUnknownSubcommand, outro } from "@stacksjs/cli"
import { Action } from '@stacksjs/enums'
import { ExitCode } from '@stacksjs/types'
import { resultFailed } from '../result'
import { authPruneActionOptions } from './auth-prune-options'

export function auth(buddy: CLI): void {
  const descriptions = {
    setup: 'Set up authentication (migrations + personal access client)',
    token: 'Create a personal access client token',
    client: 'Create a new OAuth client',
    prune: 'Prune expired and revoked tokens',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  // auth:setup - Main setup command (like Laravel Passport's passport:install)
  buddy
    .command('auth:setup', descriptions.setup)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options) => {
      log.debug('Running `buddy auth:setup` ...', options)

      const perf = await intro('buddy auth:setup')
      const result = await runAction(Action.AuthSetup, options)

      if (resultFailed(result)) {
        await outro(
          'While setting up authentication, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('Authentication setup completed successfully.', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  // auth:token - Create personal access client (for backwards compatibility)
  buddy
    .command('auth:token', descriptions.token)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options) => {
      log.debug('Running `buddy auth:token` ...', options)

      const perf = await intro('buddy auth:token')
      const result = await runAction(Action.CreatePersonalAccessClient, options)

      if (resultFailed(result)) {
        await outro(
          'While creating the personal access client token, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('Personal access client token created successfully.', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  // auth:client - Create a new OAuth client
  buddy
    .command('auth:client', descriptions.client)
    .option('-n, --name [name]', 'Client name', { default: 'OAuth Client' })
    .option('-r, --redirect [redirect]', 'Redirect URI, or comma-separated provider URIs', { default: 'http://localhost' })
    .option('--personal', 'Create a personal access client', { default: false })
    .option('--password', 'Create a password grant client', { default: false })
    .option('--provider', 'Create an authorization-server client', { default: false })
    .option('--owner [id]', 'Owner user id for a provider client')
    .option('--public', 'Create a public PKCE client without a secret', { default: false })
    .option('--scopes [scopes]', 'Comma-separated provider scopes')
    .option('--resources [resources]', 'Comma-separated provider resources')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options) => {
      log.debug('Running `buddy auth:client` ...', options)

      const perf = await intro('buddy auth:client')
      const result = await runAction(Action.AuthClient, options)

      if (resultFailed(result)) {
        await outro(
          'While creating the OAuth client, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('OAuth client created successfully.', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  // auth:prune - Prune expired and revoked tokens
  buddy
    .command('auth:prune', descriptions.prune)
    .option('--no-expired', 'Skip pruning expired tokens')
    .option('--no-revoked', 'Skip pruning revoked tokens')
    .option('-d, --days [days]', 'Prune revoked tokens older than N days', { default: 7 })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options) => {
      log.debug('Running `buddy auth:prune` ...', options)

      const perf = await intro('buddy auth:prune')
      const result = await runAction(Action.AuthPrune, authPruneActionOptions(options))

      if (resultFailed(result)) {
        await outro(
          'While pruning tokens, there was an issue',
          { startTime: perf, useSeconds: true },
          result.error,
        )
        process.exit(ExitCode.FatalError)
      }

      await outro('Token pruning completed successfully.', {
        startTime: perf,
        useSeconds: true,
      })
      process.exit(ExitCode.Success)
    })

  // make:api-key - Mint a first-party API key (stacksjs/stacks#3555)
  buddy
    .command('make:api-key', 'Create an API key and print it once')
    .option('-o, --owner <owner>', 'What the key belongs to, as Type:id (e.g. Team:7)')
    .option('-n, --name <name>', 'A name to tell the key apart from its owner\'s others')
    .option('-k, --kind [kind]', 'secret (server to server) or publishable (browsers)', { default: 'secret' })
    .option('-s, --scopes [scopes]', 'Comma-separated scopes', { default: '*' })
    .option('--origins [origins]', 'Comma-separated origins a publishable key works from')
    .option('--ips [ips]', 'Comma-separated IP addresses or CIDR ranges the key works from')
    .option('-e, --expires [expires]', 'Days until it expires, or a date')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (options) => {
      log.debug('Running `buddy make:api-key` ...', options)

      const perf = await intro('buddy make:api-key')
      const result = await runAction(Action.ApiKeyCreate, options)

      if (resultFailed(result)) {
        await outro('While creating the API key, there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }

      await outro('API key created.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  // api-key:revoke - Revoke a first-party API key by id
  buddy
    .command('api-key:revoke [id]', 'Revoke an API key by its id')
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (id: string | undefined, options) => {
      log.debug('Running `buddy api-key:revoke` ...', id, options)

      const perf = await intro('buddy api-key:revoke')
      const result = await runAction(Action.ApiKeyRevoke, { ...options, id })

      if (resultFailed(result)) {
        await outro('While revoking the API key, there was an issue', { startTime: perf, useSeconds: true }, result.error)
        process.exit(ExitCode.FatalError)
      }

      await outro('API key revoked.', { startTime: perf, useSeconds: true })
      process.exit(ExitCode.Success)
    })

  onUnknownSubcommand(buddy, "auth")
}
