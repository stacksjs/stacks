import type { CLI } from '@stacksjs/types'
import { resolve } from 'node:path'
import process from 'node:process'
import { intro, log, onUnknownSubcommand, outro } from '@stacksjs/cli'
import { projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'

export const SEVERITY_NAMES = ['critical', 'high', 'medium', 'low', 'none'] as const
export type FailOnSeverity = typeof SEVERITY_NAMES[number]

export const AUDIT_FORMATS = ['pretty', 'markdown', 'json', 'sarif'] as const
export type AuditFormat = typeof AUDIT_FORMATS[number]

export const AUDIT_SEVERITIES = ['low', 'moderate', 'high', 'critical'] as const
export type AuditSeverity = typeof AUDIT_SEVERITIES[number]

export const AUDIT_FAIL_ON = ['low', 'moderate', 'high', 'critical', 'none'] as const
export type AuditFailOn = typeof AUDIT_FAIL_ON[number]

interface SecurityScanOptions {
  readonly only?: string
  readonly skip?: string
  readonly json?: boolean
  readonly failOn?: string
  readonly offline?: boolean
  readonly showIgnored?: boolean
  readonly path?: string
}

interface SecurityAuditOptions {
  readonly format?: string
  readonly severity?: string
  readonly failOn?: string
  readonly directOnly?: boolean
  readonly fix?: boolean
  readonly output?: string
  readonly githubSummary?: boolean
  readonly path?: string
}

export function isFailOnSeverity(value: string): value is FailOnSeverity {
  return (SEVERITY_NAMES as readonly string[]).includes(value)
}

export function isAuditFormat(value: string): value is AuditFormat {
  return (AUDIT_FORMATS as readonly string[]).includes(value)
}

export function isAuditSeverity(value: string): value is AuditSeverity {
  return (AUDIT_SEVERITIES as readonly string[]).includes(value)
}

export function isAuditFailOn(value: string): value is AuditFailOn {
  return (AUDIT_FAIL_ON as readonly string[]).includes(value)
}

/** `a,b` -> typed check names, each validated against the known readonly tuple. */
export function parseChecks<T extends string>(
  value: string | undefined,
  flag: string,
  known: readonly T[],
): T[] | undefined {
  if (!value)
    return undefined

  const names = value.split(',').map(name => name.trim().toLowerCase()).filter(Boolean)
  const valid: T[] = []
  const unknown: string[] = []

  for (const name of names) {
    if ((known as readonly string[]).includes(name))
      valid.push(name as T)
    else
      unknown.push(name)
  }

  if (unknown.length > 0)
    throw new Error(`${flag}: unknown check ${unknown.map(name => `"${name}"`).join(', ')}. Choose from ${known.join(', ')}.`)

  return valid
}

/** Build validated argv for `bunx @buddysh/buddy audit`. */
export function buildBuddyAuditArgs(options: SecurityAuditOptions, defaultCwd: string): readonly string[] {
  const format = String(options.format ?? 'pretty').toLowerCase()
  if (!isAuditFormat(format))
    throw new Error(`--format: unknown format "${format}". Choose from ${AUDIT_FORMATS.join(', ')}.`)

  const severity = String(options.severity ?? 'low').toLowerCase()
  if (!isAuditSeverity(severity))
    throw new Error(`--severity: unknown severity "${severity}". Choose from ${AUDIT_SEVERITIES.join(', ')}.`)

  const failOn = String(options.failOn ?? 'moderate').toLowerCase()
  if (!isAuditFailOn(failOn))
    throw new Error(`--fail-on: unknown severity "${failOn}". Choose from ${AUDIT_FAIL_ON.join(', ')}.`)

  const targetDir = options.path ? resolve(options.path) : defaultCwd
  const args: string[] = [
    'bunx',
    '@buddysh/buddy',
    'audit',
    targetDir,
    '--format',
    format,
    '--severity',
    severity,
    '--fail-on',
    failOn,
  ]
  if (options.directOnly)
    args.push('--direct-only')
  if (options.fix)
    args.push('--fix')
  if (options.output)
    args.push('--output', resolve(options.output))
  if (options.githubSummary)
    args.push('--github-summary')

  return args
}

export function security(buddy: CLI): void {
  const descriptions = {
    scan: 'Scan the project for security vulnerabilities: vulnerable dependencies, committed secrets, dangerous code, risky GitHub workflows and repository hygiene',
    audit: 'Audit direct and transitive lockfile dependencies against OSV security advisories via Buddy Bot (CVSS, CWE, dependency paths, SARIF)',
    only: 'Run only these checks, comma-separated: dependencies, secrets, code, workflows, hygiene',
    skip: 'Skip these checks, comma-separated',
    json: 'Print the report as JSON',
    failOn: 'Exit non-zero for findings at or above this severity: critical, high, medium, low or none',
    offline: 'Do not use the network (skips the dependency advisory check)',
    showIgnored: 'List the findings that .security-ignore.json or a security-ignore comment set aside',
    path: 'Scan this directory instead of the project',
  }

  buddy
    .command('security:scan', descriptions.scan)
    .option('--only <checks>', descriptions.only)
    .option('--skip <checks>', descriptions.skip)
    .option('--json', descriptions.json, { default: false })
    .option('--fail-on <severity>', descriptions.failOn, { default: 'high' })
    .option('--offline', descriptions.offline, { default: false })
    .option('--show-ignored', descriptions.showIgnored, { default: false })
    .option('--path <dir>', descriptions.path)
    .example('buddy security:scan')
    .example('buddy security:scan --only dependencies,secrets')
    .example('buddy security:scan --fail-on medium --json')
    .action(async (options: SecurityScanOptions) => {
      log.debug('Running `buddy security:scan` ...', options)
      const { failsScan, formatScan, runSecurityScan, SCAN_CHECKS } = await import('@stacksjs/security/scan')
      const rawFailOn = String(options.failOn ?? 'high').toLowerCase()

      if (!isFailOnSeverity(rawFailOn)) {
        await log.error(`--fail-on: unknown severity "${rawFailOn}". Choose from ${SEVERITY_NAMES.join(', ')}.`)
        process.exit(ExitCode.InvalidArgument)
      }

      let only: (typeof SCAN_CHECKS[number])[] | undefined
      let skip: (typeof SCAN_CHECKS[number])[] | undefined

      try {
        only = parseChecks(options.only, '--only', SCAN_CHECKS)
        skip = parseChecks(options.skip, '--skip', SCAN_CHECKS)
      }
      catch (error) {
        await log.error(error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.InvalidArgument)
      }

      const startTime = options.json ? 0 : await intro('buddy security:scan')
      const report = await runSecurityScan({
        cwd: options.path ? resolve(options.path) : projectPath(),
        only,
        skip,
        offline: Boolean(options.offline),
      })
      const failed = failsScan(report, rawFailOn)

      if (options.json) {
        process.stdout.write(`${JSON.stringify({ ...report, failOn: rawFailOn, passed: !failed }, null, 2)}\n`)
        process.exit(failed ? ExitCode.FatalError : ExitCode.Success)
      }

      // eslint-disable-next-line no-console
      console.log(formatScan(report, { color: process.stdout.isTTY, showIgnored: Boolean(options.showIgnored) }))

      if (failed) {
        await outro(`Security scan failed (${rawFailOn} or worse)`, { startTime, useSeconds: true, type: 'error' })
        process.exit(ExitCode.FatalError)
      }

      await outro('Security scan passed', { startTime, useSeconds: true })
    })

  buddy
    .command('security:audit', descriptions.audit)
    .alias('audit')
    .option('-f, --format <format>', 'Output format: pretty, markdown, json, or sarif', { default: 'pretty' })
    .option('--severity <level>', 'Minimum severity to report: low, moderate, high, or critical', { default: 'low' })
    .option('--fail-on <level>', 'Exit non-zero at or above severity: low, moderate, high, critical, or none', { default: 'moderate' })
    .option('--direct-only', 'Only audit direct dependencies declared in manifests', { default: false })
    .option('--fix', 'Apply minimal package.json overrides for fixable transitive npm vulnerabilities', { default: false })
    .option('-o, --output <file>', 'Write formatted audit output to a file')
    .option('--github-summary', 'Also append Markdown report to $GITHUB_STEP_SUMMARY', { default: false })
    .option('--path <dir>', descriptions.path)
    .example('buddy security:audit')
    .example('buddy security:audit --format sarif --output audit.sarif --fail-on high')
    .example('buddy security:audit --fix')
    .action(async (options: SecurityAuditOptions) => {
      let argv: readonly string[]

      try {
        argv = buildBuddyAuditArgs(options, projectPath())
      }
      catch (error) {
        await log.error(error instanceof Error ? error.message : String(error))
        process.exit(ExitCode.InvalidArgument)
      }

      const proc = Bun.spawnSync([...argv], {
        cwd: projectPath(),
        stdio: ['inherit', 'inherit', 'inherit'],
      })
      process.exit(proc.exitCode === 0 ? ExitCode.Success : ExitCode.FatalError)
    })

  onUnknownSubcommand(buddy, 'security')
}
