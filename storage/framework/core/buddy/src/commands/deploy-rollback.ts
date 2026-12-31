/**
 * Deployment rollback and `@stacksjs/ts-cloud` resolution helpers.
 *
 * Extracted from `buddy/src/commands/deploy.ts`.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { path as p } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { getErrorMessage } from '@stacksjs/utils'
import { loadDeploymentEnvironment } from '../deploy-environment'
import { deploymentIdentityEnv, withDeploymentIdentity } from '../deploy-identity'
import { resolveDeploymentEnvironment } from './deploy-preview'

const log = {
  info: (...args: unknown[]) => console.log('ℹ', ...args),
  warn: (...args: unknown[]) => console.log('⚠', ...args),
  error: (...args: unknown[]) => console.error('✗', ...args),
}

export interface DeployRollbackOptions {
  env?: string
  to?: string
  dryRun?: boolean
  verbose?: boolean
  /** Every configured site, instead of one. */
  all?: boolean
  /** Only roll back a site whose live release is this commit. */
  onlyIfLive?: string
}

/**
 * The ts-cloud that first understood `--dry-run`, `--all` and `--only-if-live`.
 */
export const ROLLBACK_FLAGS_SINCE = '0.16.34'

/**
 * Resolve the app's direct ts-cloud dependency before Buddy's own dependency.
 */
export function resolveProjectTsCloudModule(projectRoot: string = process.cwd()): string | undefined {
  const manifestPath = join(projectRoot, 'node_modules', '@stacksjs', 'ts-cloud', 'package.json')
  if (!existsSync(manifestPath))
    return undefined

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    module?: string
    exports?: { '.'?: string | { import?: string } }
  }
  const rootExport = manifest.exports?.['.']
  const entry = manifest.module
    ?? (typeof rootExport === 'string' ? rootExport : rootExport?.import)

  if (!entry)
    return undefined

  const modulePath = resolve(dirname(manifestPath), entry)
  return existsSync(modulePath) ? modulePath : undefined
}

/** The installed @stacksjs/ts-cloud version, or null when it cannot be read. */
export function installedTsCloudVersion(cliPath: string = resolveTsCloudCliPath()): string | null {
  try {
    const pkg = JSON.parse(readFileSync(resolve(dirname(cliPath), '..', '..', 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : null
  }
  catch {
    return null
  }
}

/** a >= b, for plain x.y.z versions. */
export function versionAtLeast(a: string, b: string): boolean {
  const pa = a.split('.').map(n => Number.parseInt(n, 10) || 0)
  const pb = b.split('.').map(n => Number.parseInt(n, 10) || 0)

  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0))
      return (pa[i] ?? 0) > (pb[i] ?? 0)
  }

  return true
}

export function resolveTsCloudCliPath(tsCloudEntry?: string, projectRoot: string = p.projectPath()): string {
  const projectModule = tsCloudEntry ? undefined : resolveProjectTsCloudModule(projectRoot)

  if (projectModule) {
    const projectCli = resolve(dirname(projectModule), 'bin/cli.js')
    if (existsSync(projectCli))
      return projectCli
  }

  const bundledModule = fileURLToPath(tsCloudEntry ?? import.meta.resolve('@stacksjs/ts-cloud'))
  return resolve(dirname(bundledModule), 'bin/cli.js')
}

/**
 * Roll a deployed environment back through ts-cloud.
 */
export async function runDeployRollback(
  site: string | undefined,
  options: DeployRollbackOptions,
  execute: (command: string[], env: Record<string, string | undefined>) => Promise<number> = async (command, env) => {
    const child = Bun.spawn(command, {
      cwd: p.projectPath(),
      env,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    })

    return await child.exited
  },
  tsCloudVersion: string | null = installedTsCloudVersion(),
  projectRoot: string = p.projectPath(),
): Promise<number> {
  const environment = resolveDeploymentEnvironment({ option: options.env })
  const command = [process.execPath, resolveTsCloudCliPath(), 'deploy:rollback']

  const newFlags = [options.dryRun && '--dry-run', options.all && '--all', options.onlyIfLive && '--only-if-live'].filter(Boolean)

  if (newFlags.length > 0 && !(tsCloudVersion && versionAtLeast(tsCloudVersion, ROLLBACK_FLAGS_SINCE))) {
    log.error(`${newFlags.join(', ')} needs @stacksjs/ts-cloud ${ROLLBACK_FLAGS_SINCE} or newer (installed: ${tsCloudVersion ?? 'unknown'}). An older one ignores it and rolls back for real.`)
    log.info(`   ➡️  bun add @stacksjs/ts-cloud@^${ROLLBACK_FLAGS_SINCE}`)
    return ExitCode.InvalidArgument
  }

  if (site) command.push(site)
  command.push('--env', environment)
  if (options.to) command.push('--to', options.to)
  if (options.dryRun) command.push('--dry-run')
  if (options.all) command.push('--all')
  if (options.onlyIfLive) command.push('--only-if-live', options.onlyIfLive)
  if (options.verbose) command.push('--verbose')

  try {
    await loadDeploymentEnvironment(environment, { projectRoot })
  }
  catch (error) {
    log.warn(`Could not load the ${environment} environment file: ${getErrorMessage(error)}`)
  }

  return await withDeploymentIdentity(process.env.DEPLOY_SSH_KEY, identity => execute(command, deploymentIdentityEnv(process.env, identity)))
}
