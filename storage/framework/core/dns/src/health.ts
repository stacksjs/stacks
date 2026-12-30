import { resolve4, resolveCname, resolveMx, resolveNs, Resolver, resolveTxt } from 'node:dns/promises'

/**
 * Authoritative email DNS lookups and A+ to F Email Domain Health Grader.
 *
 * Audits MX, SPF (including recursive RFC 7208 10-DNS-lookup validation),
 * DKIM (CNAME or TXT + key strength), DMARC (policy, alignment, RUA),
 * Return-Path CNAME, BIMI, MTA-STS, TLS-RPT, and DNSBL listings.
 */

export interface DomainHealthCheck {
  id: 'mx' | 'spf' | 'dkim' | 'dmarc' | 'return_path' | 'bimi' | 'mta_sts' | 'tls_rpt' | 'dnsbl'
  label: string
  status: 'pass' | 'warn' | 'fail' | 'info'
  points: number
  maxPoints: number
  record?: string | null
  message: string
  recommendation?: string
}

export interface DomainHealthReport {
  domain: string
  score: number
  grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F'
  spfLookupCount: number
  checks: DomainHealthCheck[]
  checkedAt: string
}

export interface DomainHealthResolvers {
  resolveTxt: (host: string) => Promise<string[][]>
  resolveMx: (host: string) => Promise<Array<{ exchange: string, priority: number }>>
  resolveCname: (host: string) => Promise<string[]>
  resolve4: (host: string) => Promise<string[]>
  resolveNs?: (zone: string) => Promise<string[]>
}

/**
 * Join Bun/Node TXT character-string chunks cleanly without splitting 255-byte
 * segments of a 2048-bit DKIM record into duplicate records.
 */
export function joinDnsTxtChunks(answers: readonly (readonly string[])[]): string[] {
  const records: string[] = []
  let continues = false

  for (const chunks of answers) {
    const value = chunks.join('')
    if (continues && records.length > 0) records[records.length - 1] += value
    else records.push(value)
    continues = chunks.length === 1 && chunks[0]!.length === 255
  }

  return records
}

/**
 * Authoritative TXT lookup that bypasses negative recursive cache TTLs by
 * querying the zone's nameservers directly when reachable.
 */
export async function lookupTxtAuthoritative(
  host: string,
  timeoutMs = 3500,
): Promise<{ records: string[], failed: boolean }> {
  const noRecord = new Set(['ENOTFOUND', 'ENODATA'])
  const settle = async (fn: () => Promise<string[][]>) => {
    try {
      return { records: joinDnsTxtChunks(await fn()), failed: false }
    }
    catch (err) {
      return { records: [] as string[], failed: !noRecord.has(String((err as { code?: unknown })?.code ?? '')) }
    }
  }

  const labels = host.trim().toLowerCase().replace(/\.$/, '').split('.')
  for (let i = 1; i <= labels.length - 2; i++) {
    try {
      const nsNames = await resolveNs(labels.slice(i).join('.'))
      const ips = (await Promise.all(nsNames.slice(0, 3).map(n => resolve4(n).catch(() => [] as string[])))).flat()

      if (ips.length > 0) {
        const direct = await settle(() => {
          const r = new Resolver({ timeout: timeoutMs, tries: 1 })
          r.setServers(ips)
          return r.resolveTxt(host)
        })
        if (!direct.failed) return direct
      }
    }
    catch { /* walk up one label */ }
  }
  return settle(() => resolveTxt(host))
}

/**
 * Recursively count RFC 7208 SPF DNS-querying mechanisms (`include`, `a`, `mx`,
 * `ptr`, `exists`, `redirect`) up to a hard safety ceiling of 25 lookups.
 */
export async function countSpfDnsLookups(
  spfRecord: string,
  resolveTxtFn: (host: string) => Promise<string[][]>,
  visited: Set<string> = new Set(),
): Promise<{ count: number, cycleDetected: boolean }> {
  const terms = spfRecord.trim().split(/\s+/).slice(1)
  let count = 0
  let cycleDetected = false

  for (const raw of terms) {
    if (count >= 25) break

    const term = raw.replace(/^[+~?-]/, '').toLowerCase()

    if (term === 'a' || term.startsWith('a:') || term.startsWith('a/')
      || term === 'mx' || term.startsWith('mx:') || term.startsWith('mx/')
      || term === 'ptr' || term.startsWith('ptr:')
      || term.startsWith('exists:')) {
      count++
    }
    else if (term.startsWith('include:') || term.startsWith('redirect=')) {
      count++
      const target = term.includes(':') ? term.slice(term.indexOf(':') + 1) : term.slice(term.indexOf('=') + 1)
      if (!target) continue

      if (visited.has(target)) {
        cycleDetected = true
        continue
      }

      visited.add(target)
      const nested = joinDnsTxtChunks(await resolveTxtFn(target).catch(() => [] as string[][]))
      const nestedSpf = nested.find(r => r.toLowerCase().startsWith('v=spf1'))

      if (nestedSpf) {
        const sub = await countSpfDnsLookups(nestedSpf, resolveTxtFn, visited)
        count += sub.count
        cycleDetected ||= sub.cycleDetected
      }
    }
  }
  return { count, cycleDetected }
}

function letterGrade(score: number): DomainHealthReport['grade'] {
  if (score >= 95) return 'A+'
  if (score >= 85) return 'A'
  if (score >= 70) return 'B'
  if (score >= 55) return 'C'
  if (score >= 40) return 'D'

  return 'F'
}

export async function gradeEmailDomain(
  rawDomain: string,
  options: {
    selector?: string
    expectedReturnPath?: string
    checkDnsbl?: boolean
    resolvers?: Partial<DomainHealthResolvers>
  } = {},
): Promise<DomainHealthReport> {
  const domain = rawDomain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '')
  const selector = (options.selector || 'commshq').trim().toLowerCase()
  const r: DomainHealthResolvers = {
    resolveTxt: options.resolvers?.resolveTxt ?? (h => resolveTxt(h)),
    resolveMx: options.resolvers?.resolveMx ?? (h => resolveMx(h)),
    resolveCname: options.resolvers?.resolveCname ?? (h => resolveCname(h)),
    resolve4: options.resolvers?.resolve4 ?? (h => resolve4(h)),
  }

  const txtSafe = async (host: string): Promise<string[]> =>
    joinDnsTxtChunks(await r.resolveTxt(host).catch(() => [] as string[][]))

  const [mx, apexTxt, dmarcTxt, dkimTxt, dkimCname, rpCname, bimiTxt, mtaStsTxt, tlsRptTxt] = await Promise.all([
    r.resolveMx(domain).catch(() => [] as Array<{ exchange: string, priority: number }>),
    txtSafe(domain),
    txtSafe(`_dmarc.${domain}`),
    txtSafe(`${selector}._domainkey.${domain}`),
    r.resolveCname(`${selector}._domainkey.${domain}`).catch(() => [] as string[]),
    r.resolveCname(`rp.${domain}`).catch(() => [] as string[]),
    txtSafe(`default._bimi.${domain}`),
    txtSafe(`_mta-sts.${domain}`),
    txtSafe(`_smtp._tls.${domain}`),
  ])

  const checks: DomainHealthCheck[] = []

  // 1. MX (15 pts)
  const validMx = mx.filter(m => m.exchange && m.exchange !== '.')

  if (validMx.length > 0) {
    checks.push({
      id: 'mx',
      label: 'MX Records',
      status: 'pass',
      points: 15,
      maxPoints: 15,
      record: validMx.sort((a, b) => a.priority - b.priority).map(m => `${m.priority} ${m.exchange}`).join(', '),
      message: `${validMx.length} mail exchanger${validMx.length === 1 ? '' : 's'} published.`,
    })
  }
  else {
    checks.push({
      id: 'mx',
      label: 'MX Records',
      status: 'warn',
      points: 5,
      maxPoints: 15,
      record: null,
      message: 'No MX records found on this host (fine for send-only subdomains, required to receive replies).',
      recommendation: `Publish an MX record on ${domain} or inbound.${domain} to receive replies.`,
    })
  }

  // 2. SPF (25 pts)
  const spfRecords = apexTxt.filter(t => t.toLowerCase().startsWith('v=spf1'))
  let spfLookupCount = 0

  if (spfRecords.length === 0) {
    checks.push({
      id: 'spf',
      label: 'SPF Record',
      status: 'fail',
      points: 0,
      maxPoints: 25,
      record: null,
      message: 'No SPF TXT record found.',
      recommendation: `Add a TXT record at ${domain}: v=spf1 include:_spf.commshq.org ~all`,
    })
  }
  else if (spfRecords.length > 1) {
    checks.push({
      id: 'spf',
      label: 'SPF Record',
      status: 'fail',
      points: 5,
      maxPoints: 25,
      record: spfRecords.join(' | '),
      message: `${spfRecords.length} SPF records found; RFC 7208 PermError requires exactly one.`,
      recommendation: 'Merge all SPF mechanisms into a single v=spf1 TXT record.',
    })
  }
  else {
    const spf = spfRecords[0]!
    const { count, cycleDetected } = await countSpfDnsLookups(spf, r.resolveTxt, new Set([domain]))
    spfLookupCount = count

    if (/\+all\b/i.test(spf)) {
      checks.push({
        id: 'spf',
        label: 'SPF Record',
        status: 'fail',
        points: 0,
        maxPoints: 25,
        record: spf,
        message: 'SPF uses +all, which allows any server on the internet to spoof this domain.',
        recommendation: 'Replace +all with ~all or -all immediately.',
      })
    }
    else if (count > 10 || cycleDetected) {
      checks.push({
        id: 'spf',
        label: 'SPF Record',
        status: 'fail',
        points: 10,
        maxPoints: 25,
        record: spf,
        message: cycleDetected
          ? 'SPF includes form a circular reference.'
          : `SPF triggers ${count} DNS lookups (exceeds RFC 7208 limit of 10).`,
        recommendation: 'Flatten or prune unused SPF include: entries so total lookups stay at or below 10.',
      })
    }
    else {
      checks.push({
        id: 'spf',
        label: 'SPF Record',
        status: 'pass',
        points: 25,
        maxPoints: 25,
        record: spf,
        message: `Valid SPF record using ${count}/10 DNS lookups.`,
      })
    }
  }

  // 3. DKIM (25 pts)
  const dkimRecord = dkimTxt.find(t => /v=dkim1|p=/i.test(t)) ?? null

  if (dkimRecord || dkimCname.length > 0) {
    const pMatch = /(?:^|;)\s*p=([^;]+)/i.exec(dkimRecord ?? '')
    const keyBytes = pMatch ? Buffer.from(pMatch[1]!.replace(/\s+/g, ''), 'base64').byteLength : 0
    const isEd = /k=ed25519/i.test(dkimRecord ?? '')
    const weakRsa = dkimRecord && !isEd && keyBytes > 0 && keyBytes < 200
    checks.push({
      id: 'dkim',
      label: `DKIM (${selector})`,
      status: weakRsa ? 'warn' : 'pass',
      points: weakRsa ? 18 : 25,
      maxPoints: 25,
      record: dkimCname[0] ? `CNAME -> ${dkimCname[0]}` : dkimRecord,
      message: weakRsa
        ? `DKIM key at ${selector}._domainkey.${domain} appears weaker than 2048-bit RSA.`
        : `DKIM record active at ${selector}._domainkey.${domain}.`,
      ...(weakRsa ? { recommendation: 'Rotate to a 2048-bit RSA or Ed25519 DKIM key.' } : {}),
    })
  }
  else {
    checks.push({
      id: 'dkim',
      label: `DKIM (${selector})`,
      status: 'warn',
      points: 0,
      maxPoints: 25,
      record: null,
      message: `No DKIM key found at ${selector}._domainkey.${domain}.`,
      recommendation: `Publish a DKIM CNAME or TXT record at ${selector}._domainkey.${domain}.`,
    })
  }

  // 4. DMARC (25 pts)
  const dmarcRecords = dmarcTxt.filter(t => t.toLowerCase().startsWith('v=dmarc1'))

  if (dmarcRecords.length === 0) {
    checks.push({
      id: 'dmarc',
      label: 'DMARC Policy',
      status: 'fail',
      points: 0,
      maxPoints: 25,
      record: null,
      message: `No DMARC record found at _dmarc.${domain}.`,
      recommendation: `Publish TXT at _dmarc.${domain}: v=DMARC1; p=quarantine; rua=mailto:dmarc+${domain}@inbound.commshq.org`,
    })
  }
  else if (dmarcRecords.length > 1) {
    checks.push({
      id: 'dmarc',
      label: 'DMARC Policy',
      status: 'fail',
      points: 5,
      maxPoints: 25,
      record: dmarcRecords.join(' | '),
      message: 'Multiple DMARC records found; receivers ignore DMARC when more than one exists.',
      recommendation: 'Keep only one v=DMARC1 TXT record at _dmarc.',
    })
  }
  else {
    const rec = dmarcRecords[0]!
    const policy = /(?:^|;)\s*p\s*=\s*([a-z]+)/i.exec(rec)?.[1]?.toLowerCase() ?? 'none'
    const hasRua = /(?:^|;)\s*rua\s*=/i.test(rec)
    const enforced = policy === 'quarantine' || policy === 'reject'
    const pts = enforced ? (hasRua ? 25 : 22) : (hasRua ? 17 : 14)
    checks.push({
      id: 'dmarc',
      label: 'DMARC Policy',
      status: enforced ? 'pass' : 'warn',
      points: pts,
      maxPoints: 25,
      record: rec,
      message: enforced
        ? `DMARC enforced with p=${policy}${hasRua ? ' and RUA reporting' : ''}.`
        : `DMARC is in monitor-only mode (p=none)${hasRua ? '' : ' with no RUA reporting'}.`,
      ...(!enforced ? { recommendation: 'Review DMARC RUA alignment reports and advance to p=quarantine or p=reject.' } : {}),
    })
  }

  // 5. Return-Path CNAME (5 pts)
  const rpTarget = rpCname[0] ?? null
  checks.push({
    id: 'return_path',
    label: 'Custom Return-Path',
    status: rpTarget ? 'pass' : 'info',
    points: rpTarget ? 5 : 0,
    maxPoints: 5,
    record: rpTarget ? `CNAME -> ${rpTarget}` : null,
    message: rpTarget
      ? `Custom return-path CNAME published at rp.${domain}.`
      : `No custom return-path CNAME at rp.${domain} (optional, improves SPF alignment).`,
    ...(!rpTarget ? { recommendation: `Add CNAME rp.${domain} -> ${options.expectedReturnPath || 'rp.commshq.org'}` } : {}),
  })

  // 6. MTA-STS + TLS-RPT + BIMI (5 pts bonus)
  const hasMtaSts = mtaStsTxt.some(t => /^v=stsv1/i.test(t))
  const hasTlsRpt = tlsRptTxt.some(t => /^v=tlsrptv1/i.test(t))
  const hasBimi = bimiTxt.some(t => /^v=bimi1/i.test(t))

  checks.push({
    id: 'mta_sts',
    label: 'MTA-STS',
    status: hasMtaSts ? 'pass' : 'info',
    points: hasMtaSts ? 2 : 0,
    maxPoints: 2,
    record: mtaStsTxt.find(t => /^v=stsv1/i.test(t)) ?? null,
    message: hasMtaSts ? 'MTA-STS policy published for enforced inbound TLS.' : 'MTA-STS not configured.',
  })
  checks.push({
    id: 'tls_rpt',
    label: 'TLS-RPT',
    status: hasTlsRpt ? 'pass' : 'info',
    points: hasTlsRpt ? 2 : 0,
    maxPoints: 2,
    record: tlsRptTxt.find(t => /^v=tlsrptv1/i.test(t)) ?? null,
    message: hasTlsRpt ? 'SMTP TLS reporting enabled.' : 'TLS-RPT not configured.',
  })
  checks.push({
    id: 'bimi',
    label: 'BIMI Brand Logo',
    status: hasBimi ? 'pass' : 'info',
    points: hasBimi ? 1 : 0,
    maxPoints: 1,
    record: bimiTxt.find(t => /^v=bimi1/i.test(t)) ?? null,
    message: hasBimi ? 'BIMI record published for inbox brand logos.' : 'BIMI not configured.',
  })

  // 7. Optional Spamhaus DBL check
  if (options.checkDnsbl) {
    const dblHits = await r.resolve4(`${domain}.dbl.spamhaus.org`).catch(() => [] as string[])
    const listed = dblHits.some(ip => ip.startsWith('127.0.1.') && ip !== '127.0.1.255')
    checks.push({
      id: 'dnsbl',
      label: 'Domain Blocklist (DBL)',
      status: listed ? 'fail' : 'pass',
      points: 0,
      maxPoints: 0,
      record: listed ? dblHits.join(', ') : null,
      message: listed ? `${domain} is listed on Spamhaus DBL.` : `${domain} is not listed on Spamhaus DBL.`,
      ...(listed ? { recommendation: 'Resolve the Spamhaus DBL listing before sending mail from this domain.' } : {}),
    })
  }

  const totalScore = Math.max(0, Math.min(100, checks.reduce((sum, c) => sum + c.points, 0)))
  const penalizedScore = checks.some(c => c.id === 'dnsbl' && c.status === 'fail') ? Math.min(totalScore, 25) : totalScore

  return {
    domain,
    score: penalizedScore,
    grade: letterGrade(penalizedScore),
    spfLookupCount,
    checks,
    checkedAt: new Date().toISOString(),
  }
}
