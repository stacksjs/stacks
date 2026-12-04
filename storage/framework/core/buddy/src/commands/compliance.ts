import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log, onUnknownSubcommand } from '@stacksjs/cli'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'

export interface ComplianceCheckOptions {
  readonly profile?: string
  readonly json?: boolean
}

export function compliance(buddy: CLI): void {
  const descriptions = {
    check: 'Check the app against SOC 2 or HIPAA: each control it can show, mapped to the criteria it supports, failing on a gap',
    profile: 'Hold the app to this standard instead of the profile in config/compliance.ts: soc2 or hipaa',
    json: 'Print the report as JSON',
  }

  buddy
    .command('compliance:check', descriptions.check)
    .option('--profile <profile>', descriptions.profile)
    .option('--json', descriptions.json, { default: false })
    .example('buddy compliance:check')
    .example('buddy compliance:check --profile hipaa')
    .example('NODE_ENV=production buddy compliance:check --json')
    .action(async (options: ComplianceCheckOptions) => {
      log.debug('Running `buddy compliance:check` ...', options)
      const requested = options.profile === undefined ? undefined : String(options.profile).toLowerCase()
      if (requested !== undefined && requested !== 'soc2' && requested !== 'hipaa') {
        await log.error(`--profile must be soc2 or hipaa, got "${options.profile}".`)
        process.exit(ExitCode.InvalidArgument)
      }

      const { complianceProfile } = await import('@stacksjs/config')
      let configured: ReturnType<typeof complianceProfile>
      try {
        configured = complianceProfile()
      }
      catch (error) {
        await log.error(error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.InvalidArgument)
      }

      const { complianceExitCode, formatComplianceReport, runComplianceChecks } = await import('@stacksjs/compliance')
      const { gatherComplianceInputs } = await import('../compliance-inputs')
      const report = runComplianceChecks(await gatherComplianceInputs(projectPath()), {
        // No profile in config is not "no standard": SOC 2 is the baseline.
        profile: (requested as 'soc2' | 'hipaa' | undefined) ?? (configured || 'soc2'),
        configured,
      })

      // eslint-disable-next-line no-console
      console.log(options.json ? JSON.stringify(report, null, 2) : formatComplianceReport(report))
      process.exit(complianceExitCode(report) ? ExitCode.FatalError : ExitCode.Success)
    })

  onUnknownSubcommand(buddy, 'compliance')
}
