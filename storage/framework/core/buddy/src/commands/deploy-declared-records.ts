import type { CloudConfig } from '@stacksjs/ts-cloud'

interface RecordsLogger {
  info: (message: string) => void
  success: (message: string) => void
  warn: (message: string) => void
}

type ZoneProvider = Parameters<typeof import('@stacksjs/ts-cloud')['reconcileDeclaredRecords']>[0]['provider']

/**
 * Publish `infrastructure.dns.records` from config/cloud.ts into
 * `infrastructure.dns.domain`: the records no site address implies, a hostname
 * another app serves included. Unlike config/dns.ts they may be `proxied`, and
 * a changed value updates the record.
 *
 * Runs after the release is live, so nothing here fails a deploy. A project
 * that declares records hears about every one that did not land.
 */
export async function reconcileCloudDnsRecords(
  cloud: Pick<CloudConfig, 'infrastructure'>,
  resolveProvider: (zone: string) => Promise<ZoneProvider | undefined>,
  logger: RecordsLogger,
): Promise<void> {
  const declared = cloud.infrastructure?.dns?.records ?? []
  if (declared.length === 0)
    return

  const zone = cloud.infrastructure?.dns?.domain

  if (!zone) {
    logger.warn('DNS records (config/cloud.ts): infrastructure.dns.domain is not set, so its records have no zone.')
    return
  }

  try {
    const provider = await resolveProvider(zone)

    if (!provider) {
      logger.warn(`DNS records (config/cloud.ts): no configured DNS provider manages ${zone}.`)
      return
    }

    const { reconcileDeclaredRecords, resolveDeclaredRecords } = await import('@stacksjs/ts-cloud')
    const report = await reconcileDeclaredRecords({ provider, zone, records: resolveDeclaredRecords(declared, zone) })

    for (const { record, action, message } of report.outcomes) {
      const label = `  DNS: ${record.type} ${record.name} → ${record.content.slice(0, 60)}`
      if (action === 'failed')
        logger.warn(`${label} failed: ${message || 'unknown provider error'}`)
      else if (action === 'unchanged')
        logger.info(`${label} (unchanged)`)
      else
        logger.success(`${label} (${action})`)
    }

    for (const warning of report.warnings)
      logger.warn(`  DNS: ${warning}`)
  }
  catch (error) {
    logger.warn(`DNS records (config/cloud.ts) for ${zone} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}
