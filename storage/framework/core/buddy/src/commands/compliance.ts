import type { CLI } from '@stacksjs/types'
import { isAbsolute, relative, resolve } from 'node:path'
import process from 'node:process'
import { log, onUnknownSubcommand } from '@stacksjs/cli'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'

export interface ComplianceCheckOptions {
  readonly profile?: string
  readonly json?: boolean
}

export interface ComplianceEvidenceOptions extends ComplianceCheckOptions {
  readonly out?: string
  readonly url?: string
}

export interface ComplianceSyncOptions extends ComplianceCheckOptions {
  readonly url?: string
  readonly dryRun?: boolean
}

type Standard = 'soc2' | 'hipaa'

/**
 * The standard to hold the app to, and the profile its config names. Exits
 * on a `--profile` it does not know, and on a misspelled configured one,
 * which is never read as "no profile".
 */
async function resolveProfiles(option: string | undefined): Promise<{ profile: Standard, configured: Standard | false }> {
  const requested = option === undefined ? undefined : String(option).toLowerCase()
  if (requested !== undefined && requested !== 'soc2' && requested !== 'hipaa') {
    await log.error(`--profile must be soc2 or hipaa, got "${option}".`)
    process.exit(ExitCode.InvalidArgument)
  }

  const { complianceProfile } = await import('@stacksjs/config')
  let configured: Standard | false
  try {
    configured = complianceProfile()
  }
  catch (error) {
    await log.error(error instanceof Error ? error.message : String(error))
    process.exit(ExitCode.InvalidArgument)
  }

  // No profile in config is not "no standard": SOC 2 is the baseline.
  return { profile: (requested as Standard | undefined) ?? (configured || 'soc2'), configured }
}

export function compliance(buddy: CLI): void {
  const descriptions = {
    check: 'Check the app against SOC 2 or HIPAA: each control it can show, mapped to the criteria it supports, failing on a gap',
    evidence: 'Write a dated evidence bundle for a compliance platform: one file per control, each naming the criteria it supports',
    profile: 'Hold the app to this standard instead of the profile in config/compliance.ts: soc2 or hipaa',
    json: 'Print the report as JSON',
    evidenceJson: 'Print where the bundle went and what each file holds, as JSON',
    out: 'Write the bundle to this new or empty directory instead of storage/compliance/evidence/<time>',
    url: 'Probe this address for TLS and security headers instead of APP_URL',
    sync: 'Send a compliance platform the accounts that can sign in and the evidence bundle: secureframe',
    dryRun: 'Say what would be sent, and send nothing',
    syncJson: 'Print what was sent, step by step, as JSON',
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
      const { profile, configured } = await resolveProfiles(options.profile)

      const { complianceExitCode, formatComplianceReport, runComplianceChecks } = await import('@stacksjs/compliance')
      const { gatherComplianceInputs } = await import('../compliance-inputs')
      const report = runComplianceChecks(await gatherComplianceInputs(projectPath()), { profile, configured })

      // eslint-disable-next-line no-console
      console.log(options.json ? JSON.stringify(report, null, 2) : formatComplianceReport(report))
      process.exit(complianceExitCode(report) ? ExitCode.FatalError : ExitCode.Success)
    })

  buddy
    .command('compliance:evidence', descriptions.evidence)
    .option('--out <directory>', descriptions.out)
    .option('--url <url>', descriptions.url)
    .option('--profile <profile>', descriptions.profile)
    .option('--json', descriptions.evidenceJson, { default: false })
    .example('buddy compliance:evidence')
    .example('buddy compliance:evidence --url https://app.example.com --out evidence-2030-q1')
    .action(async (options: ComplianceEvidenceOptions) => {
      log.debug('Running `buddy compliance:evidence` ...', options)
      const { profile, configured } = await resolveProfiles(options.profile)
      const { collectEvidence, defaultEvidenceDirectory, writeEvidenceBundle } = await import('../compliance-evidence')

      const root = projectPath()
      const now = new Date()
      const bundle = await collectEvidence(root, { profile, configured, url: options.url ? String(options.url) : undefined, now })
      const directory = options.out ? resolve(process.cwd(), String(options.out)) : defaultEvidenceDirectory(root, now)
      try {
        await writeEvidenceBundle(directory, bundle)
      }
      catch (error) {
        await log.error(error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.InvalidArgument)
      }

      const { EVIDENCE_ITEMS } = await import('@stacksjs/compliance')
      const files = bundle.files.map(file => ({
        file: EVIDENCE_ITEMS.find(item => item.id === file.evidence.id)!.file,
        status: file.status,
        ...(file.reason ? { reason: file.reason } : {}),
      }))
      const missing = files.filter(file => file.status === 'unavailable')

      if (options.json) {
        // eslint-disable-next-line no-console
        console.log(JSON.stringify({ directory, profile, collectedAt: bundle.context.collectedAt, files }, null, 2))
      }
      else {
        const shown = isAbsolute(directory) && !relative(root, directory).startsWith('..') ? relative(root, directory) : directory
        const width = Math.max(...files.map(file => file.file.length))
        const lines = [
          `Evidence for ${profile === 'hipaa' ? 'HIPAA' : 'SOC 2'} written to ${shown}`,
          '',
          ...files.map(file => `  ${file.status === 'collected' ? 'OK     ' : 'MISSING'}  ${file.file.padEnd(width)}${file.reason ? `  ${file.reason}` : ''}`),
          '',
          missing.length
            ? `${missing.length} of ${files.length} files could not be collected; each says why. The README lists what each file supports.`
            : `All ${files.length} files collected. The README lists what each one supports. The bundle names every account's email address, so keep it out of git.`,
        ]
        // eslint-disable-next-line no-console
        console.log(lines.join('\n'))
      }
      process.exit(missing.length ? ExitCode.FatalError : ExitCode.Success)
    })

  buddy
    .command('compliance:sync <platform>', descriptions.sync)
    .option('--dry-run', descriptions.dryRun, { default: false })
    .option('--url <url>', descriptions.url)
    .option('--profile <profile>', descriptions.profile)
    .option('--json', descriptions.syncJson, { default: false })
    .example('buddy compliance:sync secureframe --dry-run')
    .example('buddy compliance:sync secureframe')
    .action(async (platform: string, options: ComplianceSyncOptions) => {
      log.debug('Running `buddy compliance:sync` ...', platform, options)
      if (String(platform).toLowerCase() !== 'secureframe') {
        await log.error(`buddy compliance:sync sends to secureframe, the one platform it knows; got "${platform}".`)
        process.exit(ExitCode.InvalidArgument)
      }
      const { profile, configured } = await resolveProfiles(options.profile)

      const { config } = await import('@stacksjs/config')
      const { secureframeSettings } = await import('@stacksjs/compliance')
      const { formatSyncReport, syncSecureframe } = await import('../compliance-sync')
      const root = projectPath()
      let report: Awaited<ReturnType<typeof syncSecureframe>>
      try {
        const settings = secureframeSettings((config as { compliance?: { secureframe?: unknown } }).compliance?.secureframe)
        report = await syncSecureframe(root, { settings, dryRun: options.dryRun === true, profile, configured, url: options.url ? String(options.url) : undefined })
      }
      catch (error) {
        await log.error(error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.InvalidArgument)
      }

      const shown = (directory: string): string => isAbsolute(directory) && !relative(root, directory).startsWith('..') ? relative(root, directory) : directory
      // eslint-disable-next-line no-console
      console.log(options.json ? JSON.stringify(report, null, 2) : formatSyncReport(report, shown))
      process.exit(report.steps.some(step => step.status === 'failed') ? ExitCode.FatalError : ExitCode.Success)
    })

  onUnknownSubcommand(buddy, 'compliance')
}
