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
  const n = ttl === 'auto' || ttl == null ? 600 : ttl
  return Math.max(600, n) // registrars such as Porkbun enforce a 600s minimum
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

  if (name === '@' || name === '')
    return domain

  // Trailing dot is the DNS convention for "this is already absolute".
  if (name.endsWith('.'))
    return normalizeName(name)

  const normalized = normalizeName(name)
  if (normalized === zone || normalized.endsWith(`.${zone}`))
    return normalized

  return `${name}.${domain}`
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
  return name.replace(/\.$/, '').toLowerCase()
}

// Some registrars return TXT content wrapped in quotes; compare unwrapped.
function unquote(value: string): string {
  return value.replace(/^"(.*)"$/s, '$1')
}

// Never publish a private/loopback/link-local/placeholder address to public DNS
// (guards against, e.g., the framework-default config/dns.ts 10.0.0.1 sample).
function isPublishable(record: DnsRecord): boolean {
  if (record.type === 'A')
    return !/^(?:0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(record.content)
  if (record.type === 'AAAA')
    return !/^(?:::1$|fe80:|f[cd])/i.test(record.content)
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

export interface DnsPlanItem {
  record: DnsRecord
  action: 'create' | 'keep' | 'skip'
  /** Why a skipped record cannot be published. Set only for `skip`. */
  reason?: string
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

  return null
}

export function dnsRecordInScope(name: string, zone: string): boolean {
  const host = normalizeName(name)
  const scope = normalizeName(zone)
  return host === scope || host.endsWith(`.${scope}`)
}

function equivalentDnsContent(type: DnsRecordType, value: string): string {
  return type === 'CNAME' || type === 'MX' ? normalizeName(value) : unquote(value)
}

/**
 * Build the additive reconciliation plan: which declared records are missing
 * (create), which are already satisfied (keep), and which cannot be published
 * at all (skip). Never plans a delete or an overwrite.
 */
export function planDnsSync(desired: DnsRecord[], current: DnsRecord[], options: { zone?: string } = {}): DnsPlan {
  const items: DnsPlanItem[] = desired.map((want) => {
    const reason = dnsRecordSkipReason(want, options.zone)
    if (reason)
      return { record: want, action: 'skip' as const, reason }

    const name = normalizeName(want.name)
    const sameName = current.filter(record => normalizeName(record.name) === name)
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

    return { record: want, action: 'create' as const }
  })

  return {
    items,
    create: items.filter(i => i.action === 'create').map(i => i.record),
    keep: items.filter(i => i.action === 'keep').map(i => i.record),
    skip: items.filter(i => i.action === 'skip').map(i => ({ record: i.record, reason: i.reason ?? 'not publishable' })),
  }
}

/** The `node:dns` lookups `resolveLiveRecords()` makes. A test passes its own. */
export interface DnsResolver {
  resolve4: (name: string) => Promise<string[]>
  resolve6: (name: string) => Promise<string[]>
  resolveCname: (name: string) => Promise<string[]>
  resolveTxt: (name: string) => Promise<string[][]>
  resolveMx: (name: string) => Promise<{ priority: number, exchange: string }[]>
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
  const settle = <T>(p: Promise<T[]>): Promise<T[]> => p.catch(() => [])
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
export function renderDnsConfig(domain: string, records: DnsRecord[]): string {
  const byType = (t: DnsRecordType): DnsRecord[] => records.filter(r => r.type === t)
  const safeDomainComment = domain.replace(/[\r\n]/g, '')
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

  const a = [...byType('A'), ...byType('AAAA')]
  if (a.length) {
    lines.push(`  a: [`)
    for (const r of byType('A')) lines.push(`    { name: ${str(hostOf(domain, r.name))}, address: ${str(r.content)}, ttl: 600 },`)
    lines.push(`  ],`)
    const aaaa = byType('AAAA')
    if (aaaa.length) {
      lines.push(`  aaaa: [`)
      for (const r of aaaa) lines.push(`    { name: ${str(hostOf(domain, r.name))}, address: ${str(r.content)}, ttl: 600 },`)
      lines.push(`  ],`)
    }
  }
  const cname = byType('CNAME')
  if (cname.length) {
    lines.push(`  cname: [`)
    for (const r of cname) lines.push(`    { name: ${str(hostOf(domain, r.name))}, target: ${str(r.content)}, ttl: 'auto' },`)
    lines.push(`  ],`)
  }
  const txt = byType('TXT')
  if (txt.length) {
    lines.push(`  txt: [`)
    for (const r of txt) lines.push(`    { name: ${str(hostOf(domain, r.name))}, ttl: 'auto', content: ${JSON.stringify(unquote(r.content))} },`)
    lines.push(`  ],`)
  }
  const mx = byType('MX')
  if (mx.length) {
    lines.push(`  mx: [`)
    for (const r of mx) lines.push(`    { name: ${str(hostOf(domain, r.name))}, mailServer: ${str(r.content)}, ttl: 'auto', priority: ${Number.isFinite(r.priority) ? r.priority : 10} },`)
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

export interface DnsSyncResult {
  plan: DnsPlan
  created: number
  kept: number
  failed: number
  /** One entry per failed create, with the registrar's own reason. */
  failures: DnsSyncFailure[]
  /** Declared records that could not be published at all, and why. */
  skipped: DnsSkippedRecord[]
  applied: boolean
  provider: string | null
}

/**
 * Additively reconcile a `config/dns.ts` to a domain's registrar. Current state
 * is read from the provider when credentials are available, else from public
 * DNS. With `dryRun` (or no provider) it computes the plan without writing.
 */
export async function syncDnsConfig(
  domain: string,
  cfg: DnsConfig,
  options: { dryRun?: boolean, provider?: DnsProvider | null, resolver?: DnsResolver } = {},
): Promise<DnsSyncResult> {
  const desired = desiredDnsRecords(domain, cfg)
  // Only reach for a registrar provider (credentials) when actually applying;
  // dry runs read current state from public DNS, so they need no credentials.
  const provider = options.dryRun ? null : (options.provider ?? (await dnsProviderForDomain(domain)))
  const listed = provider ? await provider.listRecords(domain) : undefined
  if (listed && !listed.success)
    throw new Error(listed.message || `Could not read the ${provider?.name} zone for ${domain}`)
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
      failures.push({ record, reason: err instanceof Error ? err.message : String(err) })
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
