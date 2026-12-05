import type { CLI, DeployOptions } from '@stacksjs/types'
import type { DeployRollbackOptions } from './deploy'
import process from 'node:process'
import { onUnknownSubcommand } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

/**
 * Lightweight CLI registrar for `deploy`, `deploy:rollback`, and `deploy:preview`.
 *
 * Defers importing the full 7k-line `./deploy.ts` module (and its `@stacksjs/dns`,
 * `@stacksjs/ts-cloud`, `@stacksjs/config`, and `@stacksjs/actions` dependencies)
 * until a deployment action actually runs, keeping `buddy --help` and `buddy list` fast.
 */
export function deploy(buddy: CLI): void {
  const descriptions = {
    deploy: 'Deploy your project',
    project: 'Target a specific project',
    production: 'Deploy to production',
    development: 'Deploy to development',
    staging: 'Deploy to staging',
    yes: 'Confirm all prompts by default',
    domain: 'Specify a domain to deploy to',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('deploy [env]', descriptions.deploy)
    .option('--domain <domain>', descriptions.domain, { default: undefined })
    .option('--env-file <file>', 'Deploy with only this runtime environment file', { default: undefined })
    .option('--retire-domains <domains>', 'Explicitly retire omitted gateway hostnames (comma-separated)', { default: undefined })
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('--prod', descriptions.production, { default: false })
    .option('--dev', descriptions.development, { default: false })
    .option('--yes', descriptions.yes, { default: false })
    .option('--site <name>', 'Deploy only this one site to the existing server (multi-tenant surgical add)', { default: undefined })
    .option('--staging', descriptions.staging, { default: false })
    .option('--dry-run', 'Preview the deployment and change nothing', { default: false })
    .option('--plan', 'List the sites, services and infrastructure the deployment would provision and ship, and change nothing', { default: false })
    .option('--hold-dns', 'Ship and start the release without publishing DNS, TLS, CDN or mail records (bring a new server up before a cutover)', { default: false })
    .option('--docker', 'Also build an OCI image with pantry (native, no Docker daemon) and push it to the pantry registry', { default: false })
    .option('-J, --json', 'Emit a machine-readable deployment preview', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (envArg: string | undefined, options: DeployOptions) => {
      const { runDeployAction } = await import('./deploy.ts')
      return runDeployAction(envArg, options)
    })

  buddy
    .command('deploy:rollback [site]', 'Roll back a deployment to a preserved release')
    .option('--env <environment>', 'Environment to roll back', { default: 'production' })
    .option('--to <release>', 'Preserved release id to activate', { default: undefined })
    .option('--dry-run', 'Preview the rollback without changing the active release', { default: false })
    .option('--all', 'Every configured site, instead of one', { default: false })
    .option('--only-if-live <release>', 'Only roll back a site whose live release is this commit (what a failed deploy switched)', { default: undefined })
    .option('--verbose', descriptions.verbose, { default: false })
    .action(async (site: string | undefined, options: DeployRollbackOptions) => {
      const { runDeployRollback } = await import('./deploy.ts')
      const exitCode = await runDeployRollback(site, options)
      if (exitCode !== ExitCode.Success)
        process.exit(exitCode)
    })

  buddy
    .command('deploy:preview <name>', 'Deploy or remove a preview (e.g. pr-123) as its own tenant on the app\'s box, at <name>.<preview domain>')
    .option('--base <environment>', 'The environment whose box the preview runs on', { default: 'production' })
    .option('--remove', 'Remove the preview from the app\'s box: its services, gateway route, certificate, files, and DNS records', { default: false })
    .option('--verbose', descriptions.verbose, { default: false })
    .example('buddy deploy:preview pr-123')
    .example('buddy deploy:preview pr-123 --remove')
    .action(async (name: string, options: { base?: string, remove?: boolean, verbose?: boolean }) => {
      const { runPreviewCommand } = await import('./deploy.ts')
      await runPreviewCommand(name, options, options.remove ? 'remove' : 'deploy')
    })

  onUnknownSubcommand(buddy, 'deploy')
}
