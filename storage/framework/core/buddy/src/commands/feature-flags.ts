import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { intro, log, onUnknownSubcommand, outro } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

export interface FeatureFlagKillTarget {
  forceOff: (name: string) => unknown
  clearOverride: (name: string) => unknown
  getOverride?: (name: string) => unknown
}

export interface FeatureKillResult {
  feature: string
  killed: boolean
  override: unknown
}

/**
 * Activate a non-destructive kill-switch for `name` via `Feature.forceOff()`.
 */
export async function runFeatureKill(
  name: string,
  options: { target?: FeatureFlagKillTarget } = {},
): Promise<FeatureKillResult> {
  const trimmed = name.trim()
  if (!trimmed)
    throw new Error('Feature flag name must be a non-empty string.')

  const target = options.target ?? (await import('@stacksjs/feature-flags')).Feature
  await target.forceOff(trimmed)

  return {
    feature: trimmed,
    killed: true,
    override: typeof target.getOverride === 'function' ? target.getOverride(trimmed) : false,
  }
}

/**
 * Remove a kill-switch override for `name` via `Feature.clearOverride()`.
 */
export async function runFeatureUnkill(
  name: string,
  options: { target?: FeatureFlagKillTarget } = {},
): Promise<FeatureKillResult> {
  const trimmed = name.trim()
  if (!trimmed)
    throw new Error('Feature flag name must be a non-empty string.')

  const target = options.target ?? (await import('@stacksjs/feature-flags')).Feature
  await target.clearOverride(trimmed)

  return {
    feature: trimmed,
    killed: false,
    override: typeof target.getOverride === 'function' ? target.getOverride(trimmed) : undefined,
  }
}

export function featureFlagCommands(buddy: CLI): void {
  buddy
    .command('feature:kill <name>', 'Force a feature flag off globally without mutating stored per-scope cohorts')
    .option('--json', 'Output result as JSON', { default: false })
    .example('buddy feature:kill checkout-v2')
    .example('buddy feature:kill checkout-v2 --json')
    .action(async (name: string, options: { json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy feature:kill')

      try {
        const result = await runFeatureKill(name)

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(`Kill-switch enabled for feature "${result.feature}" (forced off globally).`)
        await outro('Feature kill-switch applied', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error(`Failed to kill feature "${name}":`, error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('feature:unkill <name>', 'Clear a global kill-switch override so normal feature flag evaluation resumes')
    .option('--json', 'Output result as JSON', { default: false })
    .example('buddy feature:unkill checkout-v2')
    .example('buddy feature:unkill checkout-v2 --json')
    .action(async (name: string, options: { json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy feature:unkill')

      try {
        const result = await runFeatureUnkill(name)

        if (options.json) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(`Cleared global override for feature "${result.feature}".`)
        await outro('Feature override cleared', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error(`Failed to clear override for feature "${name}":`, error)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'feature')
}
