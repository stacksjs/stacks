/**
 * The evidence bundle `buddy compliance:evidence` writes (stacksjs/stacks#3626).
 *
 * Several tests in a compliance platform stay manual
 * because no cloud API can show them: session timeout, logging, encryption
 * in transit, audit log retention, backup restores. Each wants a fresh
 * upload on an interval. The bundle is that upload, one file per test.
 *
 * Every file names the criteria it supports, and takes them from the checks
 * it is evidence for, so a file and the check that reports on the same
 * setting cannot disagree about what it supports.
 */
import type { ComplianceStandard } from './types'
import { COMPLIANCE_CHECKS, STANDARD_NAMES } from './checks'

export type EvidenceId = 'compliance-check' | 'authentication' | 'transport' | 'access-review' | 'backups' | 'audit-log' | 'retention' | 'processing-register'

export interface EvidenceItem {
  id: EvidenceId
  /** The file's name in the bundle. */
  file: `${string}.json`
  title: string
  /** What the file shows, for the bundle's README. */
  shows: string
  /** The checks this file is evidence for: the file supports their criteria. */
  checks: readonly string[] | 'all'
  /** Criteria the file supports that no check reports on yet. */
  also?: Readonly<Partial<Record<ComplianceStandard, readonly string[]>>>
}

/** Every file in a bundle, in the order the README lists them. */
export const EVIDENCE_ITEMS: readonly EvidenceItem[] = Object.freeze([
  {
    id: 'compliance-check',
    file: 'compliance-check.json',
    title: 'The compliance:check report',
    shows: 'Every check `buddy compliance:check` runs, what it found and the fix for each gap.',
    checks: 'all',
  },
  {
    id: 'authentication',
    file: 'authentication.json',
    title: 'Session, sign-in and password settings',
    shows: 'The idle timeout, session and token lifetimes, the session cookie\'s flags, the sign-in methods, the password policy a new password must meet (its length, the breach check and the history), the longest an API key may live and the keys in use, each identity model\'s password rule and how passwords are hashed.',
    checks: ['idle-timeout', 'session-lifetime', 'mfa', 'password-policy', 'api-key-lifetime'],
  },
  {
    id: 'transport',
    file: 'transport.json',
    title: 'TLS and security headers on the live URL',
    shows: 'What the app\'s URL answers: its TLS version and certificate, the security headers it sends, and whether plain HTTP redirects to HTTPS.',
    checks: ['security-headers', 'hsts'],
  },
  {
    id: 'access-review',
    file: 'access-review.json',
    title: 'The access review export',
    shows: 'Every account that can sign in, with its roles, direct permissions, second factors and last sign-in.',
    checks: ['access-review', 'mfa'],
  },
  {
    id: 'backups',
    file: 'backups.json',
    title: 'The newest backup and restore test',
    shows: 'Where backups go, the key that encrypts them, the newest dump\'s manifest and the newest restore-test receipt.',
    checks: ['backups', 'backup-encryption', 'backup-recent', 'restore-test'],
  },
  {
    id: 'audit-log',
    file: 'audit-log.json',
    title: 'The audit log\'s hash chains',
    shows: 'What `buddy audit-log:verify` reports: each audit table\'s chain, how many rows it checked and its head hash.',
    checks: ['audit-trail'],
  },
  {
    id: 'retention',
    file: 'retention.json',
    title: 'How long logs and records are kept',
    shows: 'The days log files, audit rows, the activity feed and the request log are kept, and where each value comes from.',
    checks: ['log-retention', 'audit-retention'],
  },
  {
    id: 'processing-register',
    file: 'processing-register.json',
    title: 'The GDPR Article 30 processing register',
    shows: 'Every model that holds personal data, its lawful basis, purpose, erasure rule, retention window and personal fields.',
    checks: ['gdpr-declarations', 'processing-register'],
  },
] satisfies EvidenceItem[])

/** The criteria a file supports: its checks' criteria, then any it adds, each once. */
export function evidenceCriteria(item: EvidenceItem): Record<ComplianceStandard, string[]> {
  const checks = item.checks === 'all'
    ? COMPLIANCE_CHECKS
    : item.checks.map((id) => {
        const check = COMPLIANCE_CHECKS.find(candidate => candidate.id === id)
        if (!check) throw new Error(`Evidence ${item.id} names a check that does not exist: ${id}.`)

        return check
      })
  const collect = (standard: ComplianceStandard): string[] => [...new Set([
    ...checks.flatMap(check => check[standard]),
    ...(item.also?.[standard] ?? []),
  ])]
  return { soc2: collect('soc2'), hipaa: collect('hipaa'), gdpr: collect('gdpr') }
}

/** Who the bundle is about and when it was collected. Every file repeats it. */
export interface EvidenceContext {
  collectedAt: string
  app: { name: string, url: string, env: string }
  /** The standard the bundle was collected against. */
  profile: ComplianceStandard
}

export type EvidenceStatus = 'collected' | 'unavailable'

export interface EvidenceFileMetadata {
  id: EvidenceId
  title: string
  supports: Record<ComplianceStandard, string[]>
  collectedAt: string
  collectedBy: 'buddy compliance:evidence'
  app: EvidenceContext['app']
}

/** One file in the bundle, discriminated by collection `status`. */
export type EvidenceFile<T = unknown> =
  | {
    evidence: EvidenceFileMetadata
    status: 'collected'
    reason?: undefined
    data: T
  }
  | {
    evidence: EvidenceFileMetadata
    /** `unavailable` when it could not be collected; `reason` says why. */
    status: 'unavailable'
    reason: string
    data: null
  }

// eslint-disable-next-line pickier/no-unused-vars
export function evidenceFile(item: EvidenceItem, context: EvidenceContext, result: { reason: string }): Extract<EvidenceFile<never>, { status: 'unavailable' }>
export function evidenceFile<T>(item: EvidenceItem, context: EvidenceContext, result: { data: T } | { reason: string }): EvidenceFile<T>

export function evidenceFile<T>(item: EvidenceItem, context: EvidenceContext, result: { data: T } | { reason: string }): EvidenceFile<T> {
  const evidence: EvidenceFileMetadata = {
    id: item.id,
    title: item.title,
    supports: evidenceCriteria(item),
    collectedAt: context.collectedAt,
    collectedBy: 'buddy compliance:evidence',
    app: { ...context.app },
  }
  if ('reason' in result)
    return { evidence, status: 'unavailable', reason: result.reason.trim() || 'No reason given.', data: null }

  // Snapshot the collector's output and catch encoding failures before any files are written.
  try {
    const data = structuredClone(result.data)
    if (JSON.stringify(data) !== undefined)
      return { evidence, status: 'collected', data }
  }
  catch {
    // A failed snapshot must not prevent the remaining files from being collected.
  }

  return { evidence, status: 'unavailable', reason: 'The collected data could not be saved as JSON.', data: null }
}

/** A table cell: one line, and no `|` to end the cell early. */
function cell(text: string): string {
  return text.replace(/\s+/g, ' ').replaceAll('|', '\\|').trim()
}

/** The bundle's README: what each file shows and the criteria it supports. */
export function evidenceReadme(context: EvidenceContext, files: ReadonlyArray<EvidenceFile>): string {
  // A retry replaces the earlier file at the same path. List that path once.
  const byId = new Map(files.map(file => [file.evidence.id, file]))
  const items = EVIDENCE_ITEMS.flatMap((item) => {
    const file = byId.get(item.id)
    return file ? [{ file, item }] : []
  })
  const omitted = EVIDENCE_ITEMS.filter(item => !byId.has(item.id))
  const missing = items.filter(({ file }) => file.status === 'unavailable')
  const lines = [
    `# Compliance evidence, ${context.collectedAt}`,
    '',
    `Collected by \`buddy compliance:evidence\` from ${context.app.name || 'the app'} (${context.app.url || 'no APP_URL'}, APP_ENV=${context.app.env || 'unset'}), against ${STANDARD_NAMES[context.profile]}.`,
    '',
    `${items.length - missing.length} collected, ${missing.length} unavailable, ${omitted.length} omitted.`,
    '',
    '| File | What it shows | SOC 2 | HIPAA | GDPR |',
    '| --- | --- | --- | --- | --- |',
    ...items.map(({ file, item }) => `| \`${item.file}\`${file.status === 'unavailable' ? ' (not collected)' : ''} | ${cell(item.shows)} | ${file.evidence.supports.soc2.join(', ')} | ${file.evidence.supports.hipaa.join(', ')} | ${file.evidence.supports.gdpr.join(', ')} |`),
    '',
  ]

  if (missing.length) {
    lines.push('## Not collected', '')
    for (const { file, item } of missing) lines.push(`- \`${item.file}\`: ${cell(file.reason ?? 'no reason given')}`)
    lines.push('')
  }

  if (omitted.length)
    lines.push('## Omitted files', '', ...omitted.map(item => `- \`${item.file}\``), '')

  lines.push(
    'Each file starts with an `evidence` block naming the criteria it supports. Upload a file to the test or control it supports in your compliance platform, and collect a new bundle each time the platform asks for fresh evidence.',
    '',
    byId.get('access-review')?.status === 'collected'
      ? '`access-review.json` lists every account\'s email address. Keep this folder where you keep other personal data, and out of git.'
      : 'Keep this folder where you keep other personal data, and out of git.',
    '',
  )
  return lines.join('\n')
}
