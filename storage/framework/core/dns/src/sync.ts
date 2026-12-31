import type { DnsConfig } from '@stacksjs/types'
import type { DnsProvider, DnsRecord, DnsRecordType } from '@stacksjs/ts-cloud'
import { promises as resolver } from 'node:dns'
import { DnsProviderFactory, policyTag } from '@stacksjs/ts-cloud'

/**
 * Declarative DNS reconciliation for a Stacks app's `config/dns.ts`.
 *
 * Two halves, both provider-agnostic (Route53 / Porkbun / GoDaddy / Cloudflare
 * via ts-cloud's `DnsProvider`):
 *   - `pull`  — read a zone's live records (public resolver, no credentials) and
 *               render them as a `config/dns.ts` source block.
 *   - `sync`  — reconcile `config/dns.ts` to the registrar, strictly ADDITIVELY:
 *               only ever CREATE a declared record that is missing; never delete
 *               a record and never overwrite an existing one. Single-valued
 *               records (A/AAAA/CNAME) are left as-is when present (so an
 *               apex A the deploy manages is never clobbered); multi-valued
 *               records (TXT/MX) are added only when an identical one is absent.
 */

// A/AAAA/CNAME hold a single value per name; TXT/MX can coexist.
const SINGLE_VALUED: ReadonlySet<string> = new Set<string>(['A', 'AAAA', 'CNAME'])

function ttlNumber(ttl: number | 'auto' | undefined): number {
  if (ttl === 'auto' || ttl == null || typeof ttl !== 'number' || !Number.isFinite(ttl))
    return 600

  return Math.min(2_147_483_647, Math.max(600, Math.floor(ttl))) // registrars such as Porkbun enforce a 600s minimum
}

/**
 * Resolve a `config/dns.ts` record name to the FQDN it names inside `domain`.
 *
 * `@` and `''` are the apex, which is the documented way to write it. Two
 * other spellings reach here from real configs and used to be treated as
 * relative labels, which silently doubled the zone: the framework's own
 * scaffold wrote `name: env.APP_DOMAIN`, and `stacksjs.com` under zone
 * `stacksjs.com` became `stacksjs.com.stacksjs.com`. A name already inside the
 * zone, or written absolute with a trailing dot, is taken as-is.
 */
function toFqdn(domain: string, name: string): string {
  const zone = normalizeName(domain)
  const trimmed = name.trim()

  if (trimmed === '@' || trimmed === '')
    return zone

  // Trailing dot is the DNS convention for "this is already absolute".
  if (trimmed.endsWith('.'))
    return normalizeName(trimmed)

  const normalized = normalizeName(trimmed)
  if (normalized === zone || normalized.endsWith(`.${zone}`))
    return normalized

  return `${normalized}.${zone}`
}

/** Public hostnames this project deploys, excluding redirect-only aliases. */
export function applicationDnsHosts(sites: Readonly<Record<string, unknown>>): string[] {
  return [...new Set(Object.values(sites).flatMap((site) => {
    if (!site || typeof site !== 'object' || ('redirect' in site && site.redirect) || !('domain' in site))
      return []

    const domains = Array.isArray(site.domain) ? site.domain : [site.domain]
    return domains.flatMap((domain) => {
      const host = typeof domain === 'string' ? publicDnsHostname(domain) : undefined
      return host ? [host] : []
    })
  }))]
}

/** Hostname boundaries for relative declarations in config/dns.ts. */
export function configDnsDomains(sites: Readonly<Record<string, unknown>>, fallback?: string): string[] {
  const domains = [...new Set(applicationDnsHosts(sites).map(domain => domain.replace(/^www\./, '')))]

  if (!domains.length && fallback) {
    const domain = publicDnsHostname(fallback)
    if (domain)
      domains.push(domain.replace(/^www\./, ''))
  }

  return domains.filter(domain => !domains.some(other => other !== domain && domain.endsWith(`.${other}`)))
}

function publicDnsHostname(value: string): string | undefined {
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`)
    const host = normalizeName(url.hostname)

    if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(host)
      && !/\.(?:localhost|local|internal)$/.test(host))
      return host
  }
  catch {}
}

function normalizeName(name: string): string {
  return name.trim().replace(/\.+$/, '').toLowerCase()
}

// Some registrars return TXT content wrapped in quotes; compare unwrapped.
function unquote(value: string): string {
  return value.replace(/^"(.*)"$/s, '$1')
}

function parseIpv4Octets(value: string): [number, number, number, number] | null {
  const parts = value.trim().split('.')
  if (parts.length !== 4)
    return null

  const octets: number[] = []

  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part))
      return null

    const n = Number(part)
    if (n < 0 || n > 255)
      return null

    octets.push(n)
  }

  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function isPublicIpv4Octets([a, b]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127)
    return false
  if (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64.0.0/10
    return false
  if (a === 169 && b === 254) // Link-local / metadata 169.254.0.0/16
    return false
  if (a === 172 && b >= 16 && b <= 31) // Private 172.16.0.0/12
    return false
  if (a === 192 && b === 168) // Private 192.168.0.0/16
    return false
  if (a >= 224) // Multicast 224.0.0.0/4 & Reserved/Broadcast 240.0.0.0/4
    return false

  return true
}

function parseIpv6Groups(raw: string): number[] | null {
  const value = (raw.trim().split('%')[0] ?? '').toLowerCase()
  if (!value)
    return null

  const doubleColonParts = value.split('::')
  if (doubleColonParts.length > 2)
    return null

  const parseSegmentList = (segmentStr: string): number[] | null => {
    if (!segmentStr)
      return []

    const tokens = segmentStr.split(':')
    const groups: number[] = []

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!

      if (i === tokens.length - 1 && token.includes('.')) {
        const octets = parseIpv4Octets(token)
        if (!octets)
          return null

        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      }
      else {
        if (!/^[0-9a-f]{1,4}$/.test(token))
          return null

        groups.push(Number.parseInt(token, 16))
      }
    }

    return groups
  }

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]!)
    return groups && groups.length === 8 ? groups : null
  }

  const left = parseSegmentList(doubleColonParts[0]!)
  const right = parseSegmentList(doubleColonParts[1]!)
  if (!left || !right)
    return null

  const missing = 8 - (left.length + right.length)
  if (missing < 1)
    return null

  return [...left, ...Array.from<number>({ length: missing }).fill(0), ...right]
}

// Never publish a private/loopback/link-local/CGNAT/multicast/IPv4-mapped/placeholder address to public DNS
// (guards against, e.g., the framework-default config/dns.ts 10.0.0.1 sample).
export function isPublishable(record: DnsRecord): boolean {
  if (record.type === 'A') {
    const octets = parseIpv4Octets(record.content)
    if (!octets)
      return false

    return isPublicIpv4Octets(octets)
  }

  if (record.type === 'AAAA') {
    const groups = parseIpv6Groups(record.content)
    if (!groups)
      return false

    const allZero = groups.every(g => g === 0)
    if (allZero) // Unspecified ::
      return false

    const isLoopback = groups.slice(0, 7).every(g => g === 0) && groups[7] === 1
    if (isLoopback) // Loopback ::1
      return false
    if ((groups[0]! & 0xFFC0) === 0xFE80) // Link-local fe80::/10
      return false
    if ((groups[0]! & 0xFE00) === 0xFC00) // Unique local fc00::/7
      return false
    if ((groups[0]! & 0xFF00) === 0xFF00) // Multicast ff00::/8
      return false
    if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xFFFF) // IPv4-mapped ::ffff:0:0/96
      return false
    if (groups[0] === 0x2001 && groups[1] === 0x0DB8) // Documentation 2001:db8::/32
      return false
    if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) // Discard-Only 0100::/64
      return false

    return true
  }

  return true
}

/**
 * The address `@` copies: the apex A (or AAAA) declared in the same config.
 *
 * `{ name: 'www', address: '@' }` means "www points where the apex points",
 * which is how registrar UIs spell it and how the framework scaffold shipped
 * it. It is NOT valid record content: sent verbatim, a registrar API rejects
 * `@` as an address, which is exactly what happened on every deploy of an app
 * that kept the scaffold. Resolve it here, or leave it in place for the
 * planner to skip with a reason.
 */
function apexAddress(domain: string, cfg: DnsConfig, type: 'A' | 'AAAA'): string | null {
  const entries = (type === 'A' ? cfg.a : cfg.aaaa) ?? []

  for (const entry of entries) {
    if (toFqdn(domain, entry.name) !== normalizeName(domain))
      continue
    if (!entry.address || entry.address === '@')
      continue

    return entry.address
  }

  return null
}

/**
 * Flatten a `config/dns.ts` `DnsConfig` into the provider's record shape.
 * `nameservers` are delegation, not zone records, so they are not included.
 */
export function desiredDnsRecords(domain: string, cfg: DnsConfig): DnsRecord[] {
  const out: DnsRecord[] = []
  const address = (value: string, type: 'A' | 'AAAA'): string =>
    value === '@' ? (apexAddress(domain, cfg, type) ?? '@') : value

  for (const r of cfg.txt ?? [])
    out.push({ name: toFqdn(domain, r.name), type: 'TXT', content: r.content, ttl: ttlNumber(r.ttl) })
  for (const r of cfg.a ?? [])
    out.push({ name: toFqdn(domain, r.name), type: 'A', content: address(r.address, 'A'), ttl: ttlNumber(r.ttl) })
  for (const r of cfg.aaaa ?? [])
    out.push({ name: toFqdn(domain, r.name), type: 'AAAA', content: address(r.address, 'AAAA'), ttl: ttlNumber(r.ttl) })
  for (const r of cfg.cname ?? [])
    // A CNAME to `@` is an alias to the apex, and the apex is a name, so this
    // one resolves without needing an address to copy.
    out.push({ name: toFqdn(domain, r.name), type: 'CNAME', content: r.target === '@' ? domain : r.target, ttl: ttlNumber(r.ttl) })
  for (const r of cfg.mx ?? [])
    out.push({ name: toFqdn(domain, r.name), type: 'MX', content: r.mailServer, ttl: ttlNumber(r.ttl), priority: r.priority })
  return out
}

export type DnsPlanAction = 'create' | 'keep' | 'skip'

export type DnsPlanItem
  = | {
      record: DnsRecord
      action: 'create' | 'keep'
      reason?: undefined
    }
    | {
      record: DnsRecord
      action: 'skip'
      /** Why a skipped record cannot be published. */
      reason: string
    }

export interface DnsSkippedRecord {
  record: DnsRecord
  reason: string
}

export interface DnsPlan {
  items: DnsPlanItem[]
  create: DnsRecord[]
  keep: DnsRecord[]
  /** Declared records that cannot be published, each with the reason why. */
  skip: DnsSkippedRecord[]
}

export interface PlanDnsSyncOptions {
  zone?: string
}

/**
 * Why a declared record cannot be published, or null when it can.
 *
 * These used to be folded into `keep`, which reads as "already present" and is
 * how a placeholder address and a genuinely-satisfied record became
 * indistinguishable in the summary line. A record nobody can publish is its own
 * outcome and says so.
 */
export function dnsRecordSkipReason(record: DnsRecord, zone?: string): string | null {
  if ((record.type === 'A' || record.type === 'AAAA') && record.content === '@')
    return `address "@" copies the apex ${record.type} record, and config/dns.ts declares none`

  if (!isPublishable(record))
    return `${record.content} is a private, loopback or placeholder address and is never published`

  if (zone && !dnsRecordInScope(record.name, zone))
    return `${record.name} is outside the ${zone} zone`

  if (record.type === 'CNAME' && zone && normalizeName(record.name) === normalizeName(zone))
    return `CNAME record cannot be placed at zone apex (${zone})`

  return null
}

export function dnsRecordInScope(name: string, zone: string): boolean {
  const host = normalizeName(name)
  const scope = normalizeName(zone)
  return host === scope || host.endsWith(`.${scope}`)
}

function equivalentDnsContent(type: DnsRecordType, value: string): string {
  if (type === 'CNAME' || type === 'MX')
    return normalizeName(value)

  if (type === 'AAAA') {
    const groups = parseIpv6Groups(value)
    if (groups)
      return groups.map(g => g.toString(16).padStart(4, '0')).join(':')
  }

  return unquote(value)
}

/**
 * Build the additive reconciliation plan: which declared records are missing
 * (create), which are already satisfied (keep), and which cannot be published
 * at all (skip). Never plans a delete or an overwrite.
 */
export function planDnsSync(desired: readonly DnsRecord[], current: readonly DnsRecord[], options: PlanDnsSyncOptions = {}): DnsPlan {
  const effective: DnsRecord[] = [...current]
  const items: DnsPlanItem[] = desired.map((want) => {
    const reason = dnsRecordSkipReason(want, options.zone)
    if (reason)
      return { record: want, action: 'skip' as const, reason }

    const name = normalizeName(want.name)
    const sameName = effective.filter(record => normalizeName(record.name) === name)
    const present = sameName.some(record => record.type === want.type
      && equivalentDnsContent(want.type, record.content) === equivalentDnsContent(want.type, want.content)
      && (want.type !== 'MX' || record.priority === want.priority))
    if (present)
      return { record: want, action: 'keep' as const }

    const policy = want.type === 'TXT' ? policyTag(unquote(want.content)) : undefined
    const conflict = sameName.some(record => (record.type === want.type && SINGLE_VALUED.has(want.type))
      || want.type === 'CNAME' || record.type === 'CNAME'
      || (policy && record.type === 'TXT' && policyTag(unquote(record.content)) === policy))
    if (conflict)
      return { record: want, action: 'skip' as const, reason: 'A conflicting record already exists at this name' }

    effective.push(want)
    return { record: want, action: 'create' as const }
  })

  return {
    items,
    create: items.filter(i => i.action === 'create').map(i => i.record),
    keep: items.filter(i => i.action === 'keep').map(i => i.record),
    skip: items
      .filter((i): i is Extract<DnsPlanItem, { action: 'skip' }> => i.action === 'skip')
      .map(i => ({ record: i.record, reason: i.reason })),
  }
}

export interface DnsMxRecord {
  priority: number
  exchange: string
}

/** The `node:dns` lookups `resolveLiveRecords()` makes. A test passes its own. */
export interface DnsResolver {
  resolve4: (name: string) => Promise<string[]>
  resolve6: (name: string) => Promise<string[]>
  resolveCname: (name: string) => Promise<string[]>
  resolveTxt: (name: string) => Promise<string[][]>
  resolveMx: (name: string) => Promise<DnsMxRecord[]>
  resolveNs: (name: string) => Promise<string[]>
}

/**
 * Read a zone's live records over public DNS (no registrar credentials). Used by
 * `pull`, and by `sync`/`diff` as a fallback when no provider is configured.
 *
 * The apex and `www` are always read, and so is every name in `names`. Only
 * those two used to be, so a declared `_dmarc` TXT, a DKIM key or a `www` CNAME
 * was never looked up and `dns:diff` listed it as missing however long it had
 * been live (stacksjs/stacks#3153).
 */
export async function resolveLiveRecords(domain: string, names: Iterable<string> = [], lookup: DnsResolver = resolver): Promise<DnsRecord[]> {
  const settle = <T>(p: Promise<T[]>): Promise<T[]> => p.catch((error: unknown) => {
    // Only negative DNS answers establish absence. A failed CNAME lookup
    // could otherwise cause a pull to save the alias target's addresses.
    const code = (error as { code?: string } | null)?.code
    if (code === 'ENODATA' || code === 'ENOTFOUND')
      return []

    throw error
  })
  const zone = normalizeName(domain)
  const inZone = [...names].map(normalizeName).filter(name => name === zone || name.endsWith(`.${zone}`))
  const lookups = [...new Set([zone, `www.${zone}`, ...inZone])]

  const perName = await Promise.all(lookups.map(async (name): Promise<DnsRecord[]> => {
    // A name with a CNAME holds nothing else, and an address lookup follows
    // it: `www` aliased to a CDN read as A records for the CDN's current
    // addresses, which `pull` then wrote into config/dns.ts.
    const cnames = name === zone ? [] : await settle(lookup.resolveCname(name))
    if (cnames.length)
      return cnames.map(target => ({ name, type: 'CNAME' as const, content: normalizeName(target), ttl: 600 }))

    const [v4, v6, txt, mx] = await Promise.all([
      settle(lookup.resolve4(name)),
      settle(lookup.resolve6(name)),
      settle(lookup.resolveTxt(name)),
      settle(lookup.resolveMx(name)),
    ])
    return [
      ...v4.map(ip => ({ name, type: 'A' as const, content: ip, ttl: 600 })),
      ...v6.map(ip => ({ name, type: 'AAAA' as const, content: ip, ttl: 600 })),
      ...txt.map(chunks => ({ name, type: 'TXT' as const, content: chunks.join(''), ttl: 600 })),
      ...mx.map(record => ({ name, type: 'MX' as const, content: record.exchange, ttl: 600, priority: record.priority })),
    ]
  }))

  const ns = await settle(lookup.resolveNs(zone))
  return [...perName.flat(), ...ns.map(server => ({ name: zone, type: 'NS' as const, content: server, ttl: 600 }))]
}

/**
 * Resolve a registrar provider for a domain from environment credentials
 * (`PORKBUN_API_KEY`/`PORKBUN_SECRET_KEY`, AWS, GoDaddy, Cloudflare). Returns
 * null when no configured provider can manage the domain.
 */
export async function dnsProviderForDomain(domain: string): Promise<DnsProvider | null> {
  try {
    return await new DnsProviderFactory().loadFromEnv().getProviderForDomain(domain)
  }
  catch {
    // A misconfigured provider (e.g. invalid AWS creds) must not crash the
    // command — treat "can't determine a provider" as none configured.
    return null
  }
}

function hostOf(domain: string, fqdn: string): string {
  const normalizedDomain = normalizeName(domain)
  const name = normalizeName(fqdn)
  if (name === normalizedDomain) return '@'

  return name.endsWith(`.${normalizedDomain}`) ? name.slice(0, -(normalizedDomain.length + 1)) : name
}

/**
 * Render a set of records as a `config/dns.ts` source block (used by `pull`).
 */
export function renderDnsConfig(domain: string, records: readonly DnsRecord[]): string {
  const zone = normalizeName(domain.split(/[\r\n\u2028\u2029]/, 1)[0] ?? '')
  const byType = (t: DnsRecordType): DnsRecord[] => records.filter(r =>
    r.type === t && (t === 'NS' ? normalizeName(r.name) === zone : dnsRecordInScope(r.name, zone)))
  const safeDomainComment = domain.replace(/[\r\n\u2028\u2029]/g, '')
  const str = (value: string): string => `'${value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, '\\\'')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')}'`
  const lines: string[] = [
    `import type { DnsConfig } from '@stacksjs/types'`,
    ``,
    `// Records for ${safeDomainComment}, pulled from live DNS via \`buddy dns:pull\`.`,
    `const dns: DnsConfig = {`,
  ]

  const aRecords = byType('A')

  if (aRecords.length) {
    lines.push(`  a: [`)
    for (const r of aRecords) lines.push(`    { name: ${str(hostOf(zone, r.name))}, address: ${str(r.content)}, ttl: 600 },`)
    lines.push(`  ],`)
  }

  const aaaaRecords = byType('AAAA')

  if (aaaaRecords.length) {
    lines.push(`  aaaa: [`)
    for (const r of aaaaRecords) lines.push(`    { name: ${str(hostOf(zone, r.name))}, address: ${str(r.content)}, ttl: 600 },`)
    lines.push(`  ],`)
  }

  const cname = byType('CNAME')

  if (cname.length) {
    lines.push(`  cname: [`)
    for (const r of cname) lines.push(`    { name: ${str(hostOf(zone, r.name))}, target: ${str(r.content)}, ttl: 'auto' },`)
    lines.push(`  ],`)
  }

  const txt = byType('TXT')

  if (txt.length) {
    lines.push(`  txt: [`)
    for (const r of txt) lines.push(`    { name: ${str(hostOf(zone, r.name))}, ttl: 'auto', content: ${JSON.stringify(unquote(r.content))} },`)
    lines.push(`  ],`)
  }

  const mx = byType('MX')

  if (mx.length) {
    lines.push(`  mx: [`)
    for (const r of mx) lines.push(`    { name: ${str(hostOf(zone, r.name))}, mailServer: ${str(r.content)}, ttl: 'auto', priority: ${Number.isFinite(r.priority) ? r.priority : 10} },`)
    lines.push(`  ],`)
  }

  const ns = byType('NS')
  if (ns.length)
    lines.push(`  nameservers: [${ns.map(r => str(normalizeName(r.content))).join(', ')}],`)

  lines.push(`}`, ``, `export default dns`, ``)
  return lines.join('\n')
}

export interface DnsSyncFailure {
  record: DnsRecord
  /** What the registrar said, or the thrown error. Never empty. */
  reason: string
}

export interface SyncDnsConfigOptions {
  dryRun?: boolean
  provider?: DnsProvider | null
  resolver?: DnsResolver
}

export type DnsSyncResult
  = | {
      plan: DnsPlan
      created: 0
      kept: number
      failed: 0
      /** One entry per failed create, with the registrar's own reason. */
      failures: DnsSyncFailure[]
      /** Declared records that could not be published at all, and why. */
      skipped: DnsSkippedRecord[]
      applied: false
      provider: string | null
    }
    | {
      plan: DnsPlan
      created: number
      kept: number
      failed: number
      /** One entry per failed create, with the registrar's own reason. */
      failures: DnsSyncFailure[]
      /** Declared records that could not be published at all, and why. */
      skipped: DnsSkippedRecord[]
      applied: true
      provider: string
    }

/**
 * Additively reconcile a `config/dns.ts` to a domain's registrar. Current state
 * is read from the provider when credentials are available, else from public
 * DNS. With `dryRun` (or no provider) it computes the plan without writing.
 */
export async function syncDnsConfig(
  domain: string,
  cfg: DnsConfig,
  options: SyncDnsConfigOptions = {},
): Promise<DnsSyncResult> {
  const desired = desiredDnsRecords(domain, cfg)
  // Only reach for a registrar provider (credentials) when actually applying;
  // dry runs read current state from public DNS, so they need no credentials.
  const provider = options.dryRun ? null : (options.provider ?? (await dnsProviderForDomain(domain)))
  const listed = provider ? await provider.listRecords(domain) : undefined
  if (provider && (!listed?.success || !Array.isArray(listed.records)))
    throw new Error(listed?.message?.trim() || `Could not read the ${provider?.name} zone for ${domain}`)

  const current = listed?.records ?? await resolveLiveRecords(domain, desired.map(record => record.name), options.resolver)
  const plan = planDnsSync(desired, current, { zone: domain })

  if (options.dryRun || !provider) {
    return {
      plan,
      created: 0,
      kept: plan.keep.length,
      failed: 0,
      failures: [],
      skipped: plan.skip,
      applied: false,
      provider: provider?.name ?? null,
    }
  }

  let created = 0
  // A count alone cannot be acted on. This used to be `catch { failed += 1 }`,
  // so a deploy could only ever say "1 failed" - not which record, not why -
  // and the one thing needed to fix it was the thing being discarded.
  const failures: DnsSyncFailure[] = []

  for (const record of plan.create) {
    try {
      const result = await provider.createRecord(domain, record)
      if (result.success)
        created += 1
      else
        failures.push({ record, reason: result.message?.trim() || `${provider.name} rejected the record without a message` })
    }
    catch (err) {
      const reason = (err instanceof Error ? err.message : String(err ?? '')).trim()
      failures.push({ record, reason: reason || `${provider.name} failed to create the record without a message` })
    }
  }

  return {
    plan,
    created,
    kept: plan.keep.length,
    failed: failures.length,
    failures,
    skipped: plan.skip,
    applied: true,
    provider: provider.name,
  }
}
