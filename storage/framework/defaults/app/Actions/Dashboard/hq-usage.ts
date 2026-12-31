import type { HqClientOptions, HqUnavailable, UsageReport, UsageState } from '@stacksjs/hq/client'
import type { HqServiceName } from '@stacksjs/types'
import { createHqClient } from '@stacksjs/hq/client'
import { HQ_SERVICE_LABELS, HQ_SERVICE_NAMES } from '@stacksjs/hq/registry'

/**
 * Threshold at which a meter gains a "Raise limit" link, matching
 * `buddy hq:status` (`report.used / report.limit >= 0.8`).
 */
export const HQ_UPGRADE_THRESHOLD = 0.8

/** Timeout per HQ usage request on the dashboard Health page. */
const HQ_USAGE_TIMEOUT_MS = 3_000

export interface DashboardHqUsageMeter {
  meter: string
  used: number
  limit: number | null
  percent: number | null
  period: string
  state: UsageState
  /** Set only when usage reaches 80% of the allowance and the URL is safe to link. */
  upgradeUrl?: string
}

export interface DashboardHqServiceUsage {
  service: HqServiceName
  label: string
  meters: DashboardHqUsageMeter[]
  /** Set when the service could not be read or reported no meters. */
  unavailable?: string
}

export interface HqServiceConnectionEntry {
  url?: string
  readKey?: string
  project?: string
}

export interface ReadConnectedHqUsageOptions {
  /** Explicit service connections (tests). Defaults to `config.services`. */
  services?: Partial<Record<HqServiceName, HqServiceConnectionEntry | null | undefined>>
  timeoutMs?: number
  allowPrivateHosts?: boolean
  fetch?: HqClientOptions['fetch']
}

/**
 * Only link to HTTPS upgrade URLs (or loopback HTTP during local development).
 * Rejects `javascript:`, `data:`, non-loopback HTTP, and malformed strings.
 */
export function safeUpgradeUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string')
    return undefined

  const trimmed = raw.trim()
  if (!trimmed)
    return undefined

  let parsed: URL

  try {
    parsed = new URL(trimmed)
  }
  catch {
    return undefined
  }

  const isLoopback = parsed.hostname === 'localhost'
    || parsed.hostname === '127.0.0.1'
    || parsed.hostname === '[::1]'

  if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopback))
    return parsed.toString()

  return undefined
}

/** Operator-facing, secret-free reason when a connected service's usage could not be read. */
export function describeHqUsageUnavailable(result: HqUnavailable): string {
  switch (result.reason) {
    case 'not_configured':
      return 'Not connected.'
    case 'unauthorized':
      return `The read key was refused. Run \`buddy hq:connect ${result.service}\` to get a new one.`
    case 'timeout':
      return 'The service did not answer in time.'
    case 'network':
      return 'The service could not be reached.'
    case 'http':
      return result.status === 404
        ? 'Usage reporting is not available from this service yet.'
        : `The service answered HTTP ${result.status}.`
    case 'bad_response':
      return 'The service answered with an unexpected usage payload.'
  }
}

function formatMeter(report: UsageReport): DashboardHqUsageMeter {
  const hasLimit = report.limit !== null && report.limit > 0
  const ratio = hasLimit ? report.used / report.limit! : 0
  const percent = hasLimit ? Math.round(ratio * 100) : null
  const upgradeUrl = hasLimit && ratio >= HQ_UPGRADE_THRESHOLD
    ? safeUpgradeUrl(report.upgradeUrl)
    : undefined

  return {
    meter: report.meter,
    used: report.used,
    limit: report.limit,
    percent,
    period: report.period,
    state: report.state,
    ...(upgradeUrl ? { upgradeUrl } : {}),
  }
}

async function loadConfiguredServices(): Promise<Partial<Record<HqServiceName, HqServiceConnectionEntry | null | undefined>>> {
  try {
    const { config, overridesReady } = await import('@stacksjs/config')
    await overridesReady.catch(() => {})
    return (config.services ?? {}) as Partial<Record<HqServiceName, HqServiceConnectionEntry | null | undefined>>
  }
  catch (error) {
    console.warn('[dashboard/api] config.services could not be read for HQ usage:', error)
    return {}
  }
}

/**
 * Reads usage against allowances for every connected HQ service (services with
 * both a URL and a server-side readKey). Returns `[]` with zero network calls
 * when no HQ service is connected, and never throws.
 */
export async function readConnectedHqUsage(options: ReadConnectedHqUsageOptions = {}): Promise<DashboardHqServiceUsage[]> {
  const source = options.services ?? await loadConfiguredServices()

  const connected = HQ_SERVICE_NAMES.filter((service) => {
    const entry = source?.[service]
    return Boolean(entry?.url?.trim() && entry?.readKey?.trim())
  })

  if (connected.length === 0)
    return []

  const clientServices: HqClientOptions['services'] = Object.fromEntries(
    connected.map((service) => {
      const entry = source[service]!
      return [service, {
        url: entry.url!.trim(),
        readKey: entry.readKey!.trim(),
        ...(entry.project?.trim() ? { project: entry.project.trim() } : {}),
      }]
    }),
  )

  const client = createHqClient({
    services: clientServices,
    timeoutMs: options.timeoutMs ?? HQ_USAGE_TIMEOUT_MS,
    allowPrivateHosts: options.allowPrivateHosts,
    fetch: options.fetch,
  })

  const results = await Promise.all(connected.map(service => client.getUsage(service)))

  return connected.map((service, index): DashboardHqServiceUsage => {
    const label = HQ_SERVICE_LABELS[service]
    const result = results[index]!

    if (!result.ok) {
      return {
        service,
        label,
        meters: [],
        unavailable: describeHqUsageUnavailable(result),
      }
    }

    if (result.data.length === 0) {
      return {
        service,
        label,
        meters: [],
        unavailable: 'No usage meters reported yet.',
      }
    }

    return {
      service,
      label,
      meters: result.data.map(formatMeter),
    }
  })
}
