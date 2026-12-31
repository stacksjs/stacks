import type { ComplianceProfile } from '@stacksjs/types'
import type { ComplianceFinding, ComplianceInputs, ComplianceReport, ComplianceStandard, ComplianceStatus } from './types'
import { COMPLIANCE_CHECKS, STANDARD_NAMES } from './checks'
import { CLOUD_COMPLIANCE_CHECKS } from './cloud'

export interface RunComplianceOptions {
  /** The standard to hold the app to. */
  profile: ComplianceStandard
  /** What `config/compliance.ts` sets. Defaults to `profile`. */
  configured?: ComplianceProfile
  /** Defaults to now. */
  generatedAt?: string
}

/** Run every check against `inputs` (including cloud checks when `inputs.cloud` is supplied). */
export function runComplianceChecks(inputs: ComplianceInputs, options: RunComplianceOptions): ComplianceReport {
  const configured = options.configured === undefined ? options.profile : options.configured
  if (typeof options.profile !== 'string' || !Object.hasOwn(STANDARD_NAMES, options.profile))
    throw new Error('Unknown compliance profile.')
  if (configured !== false && (typeof configured !== 'string' || !Object.hasOwn(STANDARD_NAMES, configured)))
    throw new Error('Invalid configured compliance profile.')

  const activeChecks = inputs.cloud
    ? [...COMPLIANCE_CHECKS, ...CLOUD_COMPLIANCE_CHECKS]
    : COMPLIANCE_CHECKS
  const checks = activeChecks.map((check) => {
    let finding: ComplianceFinding

    try {
      finding = check.run(inputs, options.profile)
    }
    catch {
      // Keep other findings and avoid writing raw exceptions into evidence.
      finding = {
        status: 'fail',
        detail: `The ${check.id} check could not be completed.`,
        fix: 'Verify the inputs for this check and rerun `buddy compliance:check`.',
      }
    }

    if (finding.status === 'pass') {
      return {
        id: check.id,
        title: check.title,
        status: 'pass' as const,
        soc2: [...check.soc2],
        hipaa: [...check.hipaa],
        gdpr: [...check.gdpr],
        detail: finding.detail,
        fix: null,
      }
    }

    return {
      id: check.id,
      title: check.title,
      status: finding.status,
      soc2: [...check.soc2],
      hipaa: [...check.hipaa],
      gdpr: [...check.gdpr],
      detail: finding.detail,
      fix: finding.fix,
    }
  })

  const summary: Record<ComplianceStatus, number> = { pass: 0, fail: 0, manual: 0 }
  for (const check of checks) summary[check.status]++

  return {
    version: 1,
    profile: options.profile,
    configured,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    summary,
    checks,
  }
}

export type ComplianceExitCode = 0 | 1

/** 1 when any check failed, so a deploy can gate on the command. */
export function complianceExitCode(report: Pick<ComplianceReport, 'summary'>): ComplianceExitCode {
  return report.summary.fail > 0 ? 1 : 0
}

const LABELS: Record<ComplianceStatus, string> = { pass: 'pass', fail: 'FAIL', manual: 'manual' }

/** The report as `buddy compliance:check` prints it. */
export function formatComplianceReport(report: ComplianceReport): string {
  const why = report.configured === false
    ? report.profile === 'soc2'
      ? 'config/compliance.ts sets no profile, so this is the SOC 2 baseline'
      : `config/compliance.ts sets no profile, checking ${STANDARD_NAMES[report.profile]} explicitly`
    : report.configured === report.profile
      ? `the profile in config/compliance.ts`
      : `config/compliance.ts sets ${STANDARD_NAMES[report.configured]}`
  const width = Math.max(0, ...report.checks.map(check => check.id.length))
  const lines = [`Checked against ${STANDARD_NAMES[report.profile]} (${why}).`, '']

  for (const check of report.checks) {
    const criteria = check[report.profile]
    lines.push(`  ${LABELS[check.status].padEnd(6)}  ${check.id.padEnd(width)}  ${check.title}${criteria.length ? ` [${criteria.join(', ')}]` : ''}`)

    if (check.status !== 'pass' || check.id === 'sensitive-fields') {
      const indent = ' '.repeat(12 + width)
      lines.push(`${indent}${check.detail}`)
      if (check.fix) lines.push(`${indent}Fix: ${check.fix}`)
    }
  }

  const { pass, fail, manual } = report.summary
  lines.push('', `${pass} passed, ${fail} failed, ${manual} to check by hand`)
  return lines.join('\n')
}
