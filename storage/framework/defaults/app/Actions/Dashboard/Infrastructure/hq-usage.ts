import type { HqClient } from '@stacksjs/hq/client'
import type { HqServiceName, HqServiceOptions } from '@stacksjs/types'
import { HQ_SERVICE_NAMES, HQ_SERVICE_REGISTRY } from '@stacksjs/hq/registry'
import { hqUnavailableReason } from '../dashboard-provider'

/** One meter of a hosted service, counted against the plan's allowance. */
export interface HqUsageMeter {
  meter: string
  used: number
  /** `null` is an unlimited meter. */
  limit: number | null
  /** Percent of the allowance spent, or `null` when there is none to spend. */
  percent: number | null
  period: string
  state: 'ok' | 'warn' | 'over' | 'sampled'
  /** Set only when the meter is close to its limit and the service named a page. */
  upgradeUrl: string
}

export interface HqServiceUsage {
  service: HqServiceName
  label: string
  url: string
  meters: HqUsageMeter[]
  /** Why there are no numbers, or empty when there are. */
  unavailable: string
}

/** The share of an allowance after which the upgrade page is worth showing, as in `buddy hq:status`. */
const NEARLY_SPENT = 80

type HqServices = Partial<Record<HqServiceName, HqServiceOptions>>

/** The services that report usage and have what a read needs: an address and a read key. */
export function connectedHqServices(services: HqServices | null | undefined): HqServiceName[] {
  return HQ_SERVICE_NAMES.filter((name) => {
    const options = services?.[name]
    return Boolean(options?.url && options.readKey) && (HQ_SERVICE_REGISTRY[name].capabilities as readonly string[]).includes('usage')
  })
}

/** An address from another service becomes a link only if it is an ordinary web page. */
function webPage(url: string): string {
  try {
    return new URL(url).protocol === 'https:' ? url : ''
  }
  catch {
    return ''
  }
}

/**
 * Usage of every connected service, in the registry's order.
 *
 * The services are read side by side, and one that cannot be read keeps its
 * place with the reason, so the others still show.
 */
export async function readHqUsage(services: HqServices, client: Pick<HqClient, 'getUsage'>): Promise<HqServiceUsage[]> {
  return Promise.all(connectedHqServices(services).map(async (service) => {
    const base = { service, label: HQ_SERVICE_REGISTRY[service].label, url: webPage(services[service]!.url!) }
    const usage = await client.getUsage(service)
    if (!usage.ok)
      return { ...base, meters: [], unavailable: hqUnavailableReason(usage) }

    const meters = usage.data.map((report): HqUsageMeter => {
      const percent = report.limit === null || report.limit <= 0 ? null : Math.round(report.used / report.limit * 100)
      return {
        meter: report.meter,
        used: report.used,
        limit: report.limit,
        percent,
        period: report.period,
        state: report.state,
        upgradeUrl: percent !== null && percent >= NEARLY_SPENT ? webPage(report.upgradeUrl) : '',
      }
    })
    return { ...base, meters, unavailable: meters.length ? '' : `${base.label} has not counted anything yet.` }
  }))
}
