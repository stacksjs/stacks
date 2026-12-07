/**
 * What `buddy compliance:sync secureframe` does (stacksjs/stacks#3627): send
 * Secureframe the accounts that can sign in and the evidence bundle's files,
 * so the access review, the terminated-personnel check and the tests it keeps
 * manual are fed by the app rather than by hand.
 *
 * Nothing is sent until something is mapped: with no custom connection and no
 * test in `compliance.secureframe`, a run is a dry run that says what it would
 * send. `--dry-run` asks for one at any time. A dry run makes no request.
 */
import type { ComplianceStandard, SecureframeClient, SecureframeSettings } from '@stacksjs/compliance'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export type SyncStatus = 'sent' | 'would-send' | 'skipped' | 'failed'

export interface SyncStep {
  /** `accounts`, `removed accounts`, or an evidence file. */
  name: string
  status: SyncStatus
  detail: string
}

export interface SyncReport {
  platform: 'secureframe'
  /** Why nothing was sent, or null when it was a real run. */
  dryRun: string | null
  /** Where the evidence bundle that was sent is kept, or null when none was collected. */
  bundle: string | null
  steps: SyncStep[]
}

export interface SecureframeSyncOptions {
  settings: SecureframeSettings
  /** `--dry-run`: say what would be sent, and send nothing. */
  dryRun: boolean
  profile: ComplianceStandard
  configured: ComplianceStandard | false
  /** The address the transport probe asks. Defaults to the app's URL. */
  url?: string
  now?: Date
  /** For tests: the client to send with. */
  client?: SecureframeClient
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

/** The app's administrator role, as `auth.adminRole` names it. */
async function adminRole(): Promise<{ name: string, guard: string } | null> {
  const { config } = await import('@stacksjs/config')
  const configured = (config as { auth?: { adminRole?: { name: string, guard?: string } | false } }).auth?.adminRole
  if (configured === false) return null
  return { name: configured?.name ?? 'admin', guard: configured?.guard ?? 'web' }
}

/** Why a run sends nothing, or null when it sends. */
export function dryRunReason(settings: SecureframeSettings, asked: boolean): string | null {
  if (asked) return '--dry-run'
  if (!settings.mapped) return 'nothing is mapped yet: set compliance.secureframe.connectionId or compliance.secureframe.tests'
  return null
}

export async function syncSecureframe(root: string, options: SecureframeSyncOptions): Promise<SyncReport> {
  const { settings } = options
  const dryRun = dryRunReason(settings, options.dryRun)
  if (dryRun === null && !settings.credentials)
    throw new Error('Set SECUREFRAME_API_KEY and SECUREFRAME_API_SECRET to sync with Secureframe: compliance.secureframe reads them for its apiKey and apiSecret.')

  const { EVIDENCE_ITEMS, secureframeAccounts, secureframeClient, secureframeRemovedAccounts, lucenePhrase } = await import('@stacksjs/compliance')
  const client = options.client ?? (dryRun === null ? secureframeClient({ apiKey: settings.apiKey!, apiSecret: settings.apiSecret!, baseUrl: settings.baseUrl }) : null)
  const now = options.now ?? new Date()
  const steps: SyncStep[] = []
  const step = (name: string, status: SyncStatus, detail: string): void => {
    steps.push({ name, status, detail })
  }

  // Accounts: every account that can sign in, pushed whole each time.
  let accounts: ReturnType<typeof secureframeAccounts> | null = null
  try {
    const { accessReview } = await import('@stacksjs/auth')
    accounts = secureframeAccounts(await accessReview({ now }), await adminRole())
  }
  catch (error) {
    step('accounts', 'failed', `Could not read the accounts: ${message(error)}`)
  }

  if (accounts) {
    const connection = settings.connectionId
    const counted = plural(accounts.length, 'account', 'accounts')
    if (connection === null) {
      step('accounts', 'skipped', `${counted} to send; set compliance.secureframe.connectionId (SECUREFRAME_CONNECTION_ID) to the custom connection that takes them.`)
    }
    else if (dryRun !== null) {
      step('accounts', 'would-send', `${counted} to custom connection ${connection}, schema ${settings.schemaSlug}.`)
    }
    else {
      try {
        await client!.publish(connection, settings.schemaSlug, accounts)
        step('accounts', 'sent', `${counted} to custom connection ${connection}, schema ${settings.schemaSlug}.`)
      }
      catch (error) {
        step('accounts', 'failed', message(error))
      }
    }

    // Accounts the app no longer has: Secureframe keeps the last state it
    // was sent, so each one is deactivated there, never left active.
    if (connection !== null) {
      const vendor = settings.vendorName
      if (vendor === null) {
        step('removed accounts', 'skipped', 'Set compliance.secureframe.vendorName to the connection\'s vendor name, so an account removed from the app is deactivated in Secureframe too.')
      }
      else if (dryRun !== null) {
        step('removed accounts', 'would-send', `Accounts Secureframe holds as active for ${vendor} that the app no longer has would be deactivated.`)
      }
      else if (steps.some(entry => entry.name === 'accounts' && entry.status === 'failed')) {
        step('removed accounts', 'skipped', 'Not compared, since the accounts were not sent.')
      }
      else {
        try {
          const held = await client!.list<{ third_party_id?: unknown, active?: unknown }>('/user_accounts', { q: `vendor_name:${lucenePhrase(vendor)} AND active:true` }, `list the accounts it holds for ${vendor}`)
          const removed = secureframeRemovedAccounts(held.records.map(record => record.attributes), accounts)
          const cut = held.truncated ? ` Secureframe holds ${held.total} active accounts for ${vendor}, and only the first ${held.records.length} could be compared.` : ''
          if (accounts.length === 0 && removed.length > 0) {
            // An empty review beside accounts Secureframe holds is far more
            // likely the wrong database than everyone leaving at once.
            step('removed accounts', 'failed', `The app has no accounts, but Secureframe holds ${held.records.length} for ${vendor}; nothing was deactivated. Check the app is reading the right database.${cut}`)
          }
          else if (removed.length === 0) {
            step('removed accounts', held.truncated ? 'failed' : 'sent', `None to deactivate.${cut}`)
          }
          else {
            await client!.publish(connection, settings.schemaSlug, removed, { partial: true })
            step('removed accounts', held.truncated ? 'failed' : 'sent', `${plural(removed.length, 'account', 'accounts')} deactivated: ${removed.map(account => account.id).join(', ')}.${cut}`)
          }
        }
        catch (error) {
          step('removed accounts', 'failed', message(error))
        }
      }
    }
  }

  // Evidence: a fresh bundle, kept where compliance:evidence keeps one, and
  // each mapped file attached to its test.
  let bundleDirectory: string | null = null
  if (settings.tests.length === 0) {
    step('evidence', 'skipped', 'No evidence file is mapped to a test; set compliance.secureframe.tests.')
  }
  else if (dryRun !== null) {
    for (const mapping of settings.tests)
      step(EVIDENCE_ITEMS.find(item => item.id === mapping.evidence)!.file, 'would-send', `to test ${mapping.test}.`)
  }
  else {
    const { collectEvidence, defaultEvidenceDirectory, writeEvidenceBundle } = await import('./compliance-evidence')
    const bundle = await collectEvidence(root, { profile: options.profile, configured: options.configured, url: options.url, now, collectedBy: 'buddy compliance:sync secureframe' })
    bundleDirectory = defaultEvidenceDirectory(root, now)
    await writeEvidenceBundle(bundleDirectory, bundle)
    const date = bundle.context.collectedAt.slice(0, 10)

    for (const mapping of settings.tests) {
      const item = EVIDENCE_ITEMS.find(candidate => candidate.id === mapping.evidence)!
      const file = bundle.files.find(candidate => candidate.evidence.id === mapping.evidence)!
      if (file.status !== 'collected') {
        step(item.file, 'failed', `Not attached to ${mapping.test}, since it could not be collected: ${file.reason}`)
        continue
      }
      try {
        const test = await client!.findTest(mapping.test)
        const filename = item.file.replace(/\.json$/, `-${date}.json`)
        await client!.attachEvidence(test.id, { filename, bytes: readFileSync(join(bundleDirectory, item.file)), contentType: 'application/json' }, date)
        step(item.file, 'sent', `as ${filename} to test ${test.title ? `"${test.title}"` : test.key ?? test.id}.`)
      }
      catch (error) {
        step(item.file, 'failed', message(error))
      }
    }
  }

  return { platform: 'secureframe', dryRun, bundle: bundleDirectory, steps }
}

/** The report as the command prints it. */
export function formatSyncReport(report: SyncReport, shown: (directory: string) => string): string {
  const labels: Record<SyncStatus, string> = { 'sent': 'SENT', 'would-send': 'WOULD SEND', 'skipped': 'SKIPPED', 'failed': 'FAILED' }
  const nameWidth = Math.max(...report.steps.map(entry => entry.name.length))
  const labelWidth = Math.max(...report.steps.map(entry => labels[entry.status].length))
  const failed = report.steps.filter(entry => entry.status === 'failed').length
  return [
    report.dryRun === null ? 'Secureframe sync' : `Secureframe sync, dry run (${report.dryRun})`,
    '',
    ...report.steps.map(entry => `  ${labels[entry.status].padEnd(labelWidth)}  ${entry.name.padEnd(nameWidth)}  ${entry.detail}`),
    '',
    ...(report.bundle ? [`The evidence bundle this run collected is kept in ${shown(report.bundle)}.`] : []),
    failed ? `${plural(failed, 'step', 'steps')} failed; each says why.` : report.dryRun === null ? 'Done.' : 'Nothing was sent.',
  ].join('\n')
}
