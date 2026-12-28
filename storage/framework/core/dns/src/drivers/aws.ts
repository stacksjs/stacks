/**
 * AWS DNS Driver - Uses ts-cloud for Route53 operations (no AWS SDK)
 */

import type { Result } from '@stacksjs/error-handling'
import type { CommandError, DeployOptions, Subprocess } from '@stacksjs/types'
import type {
  CreateHostedZoneResult,
  HostedZone,
} from '@stacksjs/ts-cloud/aws'
import { runNamedAction } from '@stacksjs/action-runner'
import { config } from '@stacksjs/config'
import { Action } from '@stacksjs/enums'
import { err, handleError, ok } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging'
import { path as p } from '@stacksjs/path'
import { fs } from '@stacksjs/storage'
import { Route53Client, Route53DomainsClient } from '@stacksjs/ts-cloud'

export const ROUTE53_MAX_CHANGE_BATCH = 1000

/**
 * Normalize a domain by stripping protocol, trailing slashes, and trailing dots
 * e.g., "https://stacksjs.com./" -> "stacksjs.com"
 */
export function normalizeDomain(url: string | undefined): string | undefined {
  if (!url) return undefined
  return url
    .trim()
    .replace(/^https?:\/\//i, '') // Remove http:// or https://
    .replace(/\/+$/, '') // Remove trailing slashes
    .replace(/\.+$/, '') // Remove trailing dots
    .toLowerCase()
}

function normalizeNameserverName(ns: string): string {
  return ns.trim().replace(/\.+$/, '').toLowerCase()
}

/**
 * Look up a hosted zone by domain name and delete all non-NS/SOA records.
 * Chunks Route53 ChangeResourceRecordSets requests into batches of at most 1000 changes.
 * Returns the hosted zone object on success, or an error Result.
 */
export async function deleteRecordsForZone(
  route53: Pick<InstanceType<typeof Route53Client>, 'listHostedZonesByName' | 'listResourceRecordSets' | 'changeResourceRecordSets'>,
  domainName: string,
): Promise<Result<{ Id: string }, Error>> {
  const normalizedDomain = normalizeDomain(domainName)
  if (!normalizedDomain)
    return err(handleError(`Invalid domain name: ${domainName}`))

  // Look up the hosted zone by domain name
  const hostedZones = await route53.listHostedZonesByName({
    DNSName: normalizedDomain,
  })

  if (!hostedZones || !hostedZones.HostedZones || hostedZones.HostedZones.length === 0)
    return err(handleError(`No hosted zones found for domain: ${normalizedDomain}`))

  const exactZones = hostedZones.HostedZones.filter(zone => normalizeDomain(zone.Name) === normalizedDomain)
  // Prefer public hosted zones when both public and private zones exist for the same domain.
  const hostedZone = exactZones.find(zone => !zone.Config?.PrivateZone) ?? exactZones[0]
  if (!hostedZone)
    return err(handleError(`Hosted Zone not found for domain: ${normalizedDomain}`))

  // Fetch all record sets across all Route53 pages and filter out NS/SOA (which are required)
  type Route53RecordSet = NonNullable<Awaited<ReturnType<Route53Client['listResourceRecordSets']>>['ResourceRecordSets']>[number]
  const allRecordSets: Route53RecordSet[] = []
  const cursors = new Set<string>()
  let startRecordName: string | undefined
  let startRecordType: string | undefined
  let startRecordIdentifier: string | undefined

  while (true) {
    const page = await route53.listResourceRecordSets({
      HostedZoneId: hostedZone.Id,
      ...(startRecordName ? { StartRecordName: startRecordName } : {}),
      ...(startRecordType ? { StartRecordType: startRecordType } : {}),
      ...(startRecordIdentifier ? { StartRecordIdentifier: startRecordIdentifier } : {}),
    })
    if (!Array.isArray(page?.ResourceRecordSets))
      return err(new Error(`Incomplete Route53 listing for ${normalizedDomain}`))
    allRecordSets.push(...page.ResourceRecordSets)
    if (typeof page.IsTruncated !== 'boolean')
      return err(new Error(`Missing or invalid Route53 pagination status for ${normalizedDomain}`))
    if (!page.IsTruncated) {
      if (page.NextRecordName !== undefined || page.NextRecordType !== undefined || page.NextRecordIdentifier !== undefined)
        return err(new Error(`Unexpected Route53 cursor on the final page for ${normalizedDomain}`))
      break
    }
    const cursor = JSON.stringify([page.NextRecordName, page.NextRecordType, page.NextRecordIdentifier])
    if (!page.NextRecordName || !page.NextRecordType || cursors.has(cursor))
      return err(new Error(`Incomplete Route53 pagination for ${normalizedDomain}`))
    cursors.add(cursor)
    startRecordName = page.NextRecordName
    startRecordType = page.NextRecordType
    startRecordIdentifier = page.NextRecordIdentifier
  }

  if (allRecordSets.length === 0)
    return err(handleError(`No DNS records found for domain: ${normalizedDomain}`))

  const changes = allRecordSets
    .filter(rs => rs.Type !== 'NS' && rs.Type !== 'SOA')
    .map(recordSet => ({ Action: 'DELETE' as const, ResourceRecordSet: recordSet }))

  if (changes.length > 0) {
    const failures: string[] = []
    for (let i = 0; i < changes.length; i += ROUTE53_MAX_CHANGE_BATCH) {
      const batch = changes.slice(i, i + ROUTE53_MAX_CHANGE_BATCH)
      try {
        await route53.changeResourceRecordSets({
          HostedZoneId: hostedZone.Id,
          ChangeBatch: { Changes: batch },
        })
      }
      catch {
        log.warn(`Batch delete failed (${batch.length} records), falling back to individual deletion`)
        for (const change of batch) {
          try {
            await route53.changeResourceRecordSets({
              HostedZoneId: hostedZone.Id,
              ChangeBatch: { Changes: [change] },
            })
          }
          catch (individualError: unknown) {
            const message = individualError instanceof Error ? individualError.message : String(individualError)
            failures.push(`${change.ResourceRecordSet.Name} (${change.ResourceRecordSet.Type}): ${message}`)
          }
        }
      }
    }
    if (failures.length > 0) {
      return err(handleError(`Failed to delete ${failures.length} DNS record(s):\n${failures.join('\n')}`))
    }
  }

  return ok(hostedZone as { Id: string })
}

export async function deleteHostedZone(domainName: string): Promise<Result<string, Error>> {
  try {
    const route53 = new Route53Client()

    const result = await deleteRecordsForZone(route53, domainName)
    if (result.isErr) return err(handleError(`Failed to delete records for zone: ${domainName}`))

    const hostedZone = result.unwrap()

    // Delete the hosted zone itself
    await route53.deleteHostedZone({ Id: hostedZone.Id })

    log.info(`Deleted Hosted Zone for domain: ${domainName}`)

    return ok('success')
  }
  catch (error) {
    return err(handleError(`Failed to delete hosted zone for domain ${domainName}`, error))
  }
}

// sometimes it's useful to delete all records but keep the hosted zone
// for example, if you want to keep the nameservers
export async function deleteHostedZoneRecords(domainName: string): Promise<Result<string, Error>> {
  try {
    const route53 = new Route53Client()

    const result = await deleteRecordsForZone(route53, domainName)
    if (result.isErr) return err(handleError(`Failed to delete records for zone: ${domainName}`))

    log.info(`Deleted DNS records for domain: ${domainName}`)

    return ok('success')
  }
  catch (error) {
    return err(handleError(`Failed to delete DNS records for domain ${domainName}`, error))
  }
}

export async function createHostedZone(
  domainName: string,
): Promise<Result<HostedZone | CreateHostedZoneResult | string | null, Error>> {
  try {
    const normalizedDomain = normalizeDomain(domainName) ?? domainName
    const route53 = new Route53Client()

    // Check if the hosted zone already exists (prefer public hosted zone)
    const existingHostedZones = await route53.listHostedZonesByName({
      DNSName: normalizedDomain,
    })

    const matchingZones = existingHostedZones.HostedZones?.filter(zone => normalizeDomain(zone.Name) === normalizedDomain) ?? []
    const existingHostedZone = matchingZones.find(zone => !zone.Config?.PrivateZone) ?? matchingZones[0]

    // if the hosted zone already exists, then return it
    if (existingHostedZone)
      return ok(existingHostedZone as HostedZone | CreateHostedZoneResult | string | null)

    // Create the hosted zone
    const createHostedZoneOutput = await route53.createHostedZone({
      Name: normalizedDomain,
      CallerReference: `${Date.now()}`,
    })

    if (!createHostedZoneOutput.HostedZone)
      return err(handleError('Failed to create hosted zone'))

    return ok(createHostedZoneOutput as HostedZone | CreateHostedZoneResult | string | null)
  }
  catch (error) {
    return err(handleError(`Failed to create hosted zone for domain ${domainName}`, error))
  }
}

function sanitizeNameserver(ns: string): string {
  const cleaned = ns.trim().replace(/\.+$/, '')
  if (!/^[a-zA-Z0-9.-]+$/.test(cleaned)) {
    throw new Error(`Invalid nameserver value: ${ns}`)
  }
  return cleaned
}

export function writeNameserversToConfig(nameservers: string[]): void {
  try {
    const path = p.projectConfigPath('dns.ts')
    const fileContent = fs.readFileSync(path, 'utf-8')
    const modifiedContent = fileContent.replace(
      /nameservers: \[.*?\]/s,
      `nameservers: [${nameservers.map(ns => `'${sanitizeNameserver(ns)}'`).join(', ')}]`,
    )
    const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpPath, modifiedContent, 'utf-8')
    fs.renameSync(tmpPath, path)

    log.info('Nameservers have been set.')
  }
  catch (error) {
    log.error('Error updating nameservers:', error)
  }
}

export async function findHostedZone(domain: string): Promise<Result<string | null | undefined, Error>> {
  try {
    const normalizedDomain = normalizeDomain(domain) ?? domain
    const route53 = new Route53Client()
    const { HostedZones } = await route53.listHostedZonesByName({
      DNSName: normalizedDomain,
    })

    if (!HostedZones || HostedZones.length === 0)
      return err(handleError(`No hosted zones found for domain ${normalizedDomain}`))

    // Prefer public hosted zones when multiple zones share the exact domain name.
    const exactZones = HostedZones.filter(zone => normalizeDomain(zone.Name) === normalizedDomain)
    const hostedZone = exactZones.find(zone => !zone.Config?.PrivateZone) ?? exactZones[0]

    if (hostedZone)
      return ok(hostedZone.Id) as unknown as Result<string | null | undefined, Error>

    return ok(null) as unknown as Result<string | null | undefined, Error>
  }
  catch (error) {
    return err(handleError(`Failed to find hosted zone for domain ${domain}`, error))
  }
}

/**
 * Get nameservers from Route53 Domains (for domains registered via Route53)
 */
export async function getNameservers(domainName?: string): Promise<string[] | undefined> {
  log.debug('Getting nameservers for domain:', domainName)
  if (!domainName)
    return []

  try {
    const route53Domains = new Route53DomainsClient()
    const domainDetail = await route53Domains.getDomainDetail({
      DomainName: domainName,
    })

    return domainDetail?.Nameservers?.map(ns => ns.Name) || []
  }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // AWS answers "Domain example.com not found" for one registered elsewhere.
    // Anything else (no access, no network) means we do not know.
    if (/not found/i.test(reason))
      log.debug('Domain not registered via Route53 Domains:', error)
    else
      log.warn(`Could not read the nameservers of ${domainName} from Route53 Domains: ${reason}`)
    return []
  }
}

/**
 * Get nameservers from the Route53 hosted zone's delegation set
 * This works for any hosted zone, regardless of where the domain is registered
 */
export async function getHostedZoneNameservers(domainName: string): Promise<string[]> {
  const normalizedDomain = normalizeDomain(domainName) ?? domainName
  log.debug('Getting hosted zone nameservers for domain:', normalizedDomain)

  try {
    const route53 = new Route53Client()
    const hostedZones = await route53.listHostedZonesByName({
      DNSName: normalizedDomain,
    })

    const hostedZone = hostedZones.HostedZones?.find(zone => normalizeDomain(zone.Name) === normalizedDomain)

    if (!hostedZone) {
      log.debug('No hosted zone found for domain:', domainName)
      return []
    }

    const hostedZoneDetail = await route53.getHostedZone({
      Id: hostedZone.Id,
    })

    return hostedZoneDetail.DelegationSet?.NameServers || []
  }
  catch (error) {
    handleError('Error getting hosted zone nameservers', error)
    return []
  }
}

export function nameserversEqual(a: readonly string[], b: readonly string[]): boolean {
  const normalizedA = [...a].map(normalizeNameserverName).sort()
  const normalizedB = [...b].map(normalizeNameserverName).sort()
  return normalizedA.length === normalizedB.length && normalizedA.every((ns, i) => ns === normalizedB[i])
}

/**
 * Update nameservers for a domain registered via Route53 Domains
 * If the domain is not registered via Route53 (external domain), this will skip the update
 * and just write the hosted zone nameservers to config
 */
export async function updateNameservers(
  hostedZoneNameservers: readonly string[],
  domainName?: string,
  options?: {
    getCurrentNameservers?: (domain?: string) => Promise<string[] | undefined>
    updateDomainNameservers?: (params: { DomainName: string, Nameservers: Array<{ Name: string }> }) => Promise<unknown>
    writeConfig?: (nameservers: string[]) => void
  },
): Promise<boolean | undefined> {
  if (!domainName)
    domainName = config.app.url

  domainName = domainName ? normalizeDomain(domainName) : domainName

  // Clone and normalize trailing dots so we never mutate the caller's array
  const normalizedHostedZoneNameservers = hostedZoneNameservers.map(ns => ns.trim().replace(/\.+$/, ''))
  const writeConfig = options?.writeConfig ?? writeNameserversToConfig

  // Get current nameservers from Route53 Domains (returns empty for external domains)
  const domainNameservers = options?.getCurrentNameservers
    ? await options.getCurrentNameservers(domainName)
    : await getNameservers(domainName)

  // If we can't get domain nameservers, the domain is likely external (not registered via Route53)
  if (!domainNameservers || domainNameservers.length === 0) {
    log.debug('Domain is not registered via Route53 Domains - skipping automatic nameserver update')
    writeConfig(normalizedHostedZoneNameservers)
    return false
  }

  // Check if nameservers need to be updated (without mutating either array)
  if (!nameserversEqual(domainNameservers, normalizedHostedZoneNameservers)) {
    log.info('Updating your domain nameservers to match the ones in your hosted zone...')
    log.debug('Hosted zone nameservers:', normalizedHostedZoneNameservers)
    log.debug('Domain nameservers:', domainNameservers)

    try {
      const updateFn = options?.updateDomainNameservers
        ?? (async (params: { DomainName: string, Nameservers: Array<{ Name: string }> }) => {
          const route53Domains = new Route53DomainsClient()
          await route53Domains.updateDomainNameservers(params)
        })

      await updateFn({
        DomainName: domainName!,
        Nameservers: normalizedHostedZoneNameservers.map(ns => ({ Name: ns })),
      })

      writeConfig(normalizedHostedZoneNameservers)

      log.info('Nameservers updated.')
      return true
    }
    catch (error) {
      log.warn(`Could not set the nameservers of ${domainName} in Route53 Domains: ${error instanceof Error ? error.message : String(error)}`)
      writeConfig(normalizedHostedZoneNameservers)
      return false
    }
  }

  log.success('Your nameservers are up to date.')
  return true
}

// please note, this function also updates the user's nameservers if they are out of date
export async function hasUserDomainBeenAddedToCloud(domainName?: string): Promise<boolean> {
  log.debug('Checking if domain has been added to cloud...')
  if (!domainName)
    domainName = config.app.url

  // Normalize the domain (strip protocol and trailing slash)
  domainName = normalizeDomain(domainName)
  if (!domainName)
    return false

  log.debug('domainName:', domainName)

  // check if the hosted zone already exists
  const route53 = new Route53Client()
  const existingHostedZones = await route53.listHostedZonesByName({
    DNSName: domainName,
  })
  log.debug('Existing hosted zones:', existingHostedZones)

  if (!existingHostedZones || !existingHostedZones.HostedZones || existingHostedZones.HostedZones.length === 0)
    return false

  const existingHostedZone = existingHostedZones.HostedZones.find(zone => normalizeDomain(zone.Name) === domainName)

  if (existingHostedZone) {
    log.debug('Hosted zone found:', existingHostedZone)

    const hostedZoneDetail = await route53.getHostedZone({
      Id: existingHostedZone.Id,
    })
    const hostedZoneNameservers = hostedZoneDetail.DelegationSet?.NameServers || []

    await updateNameservers(hostedZoneNameservers, domainName)

    // need to return true here to indicate that the domain
    // has been added to cloud and is properly configured
    return true
  }

  return false
}

export async function addDomain(options: DeployOptions): Promise<Result<Subprocess, CommandError>> {
  return await runNamedAction<Result<Subprocess, CommandError>>(Action.DomainsAdd, options)
}
