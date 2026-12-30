import { gunzipSync } from 'node:zlib'

/**
 * Zero-dependency RFC 7489 DMARC Aggregate Report (RUA) XML parser.
 *
 * Parses raw XML or gzip-compressed XML reports sent by Gmail, Yahoo, Outlook,
 * and enterprise gateways so CommsHQ can surface live SPF/DKIM/DMARC alignment
 * visibility directly inside the dashboard without external third-party tools.
 */

export interface DmarcRuaRecord {
  sourceIp: string
  count: number
  disposition: 'none' | 'quarantine' | 'reject' | string
  dkim: 'pass' | 'fail' | string
  spf: 'pass' | 'fail' | string
  headerFrom: string
  envelopeFrom?: string
  dkimDomain?: string
  dkimSelector?: string
  spfDomain?: string
}

export interface DmarcRuaReport {
  orgName: string
  email: string
  reportId: string
  dateBegin: string
  dateEnd: string
  domain: string
  policy: {
    adkim: string
    aspf: string
    p: string
    sp: string
    pct: number
  }
  totals: {
    messages: number
    passDkim: number
    passSpf: number
    aligned: number
  }
  records: DmarcRuaRecord[]
}

function tagText(xml: string, tag: string): string {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(xml)
  return m ? decodeXmlEntities(m[1]!.trim()) : ''
}

function allTags(xml: string, tag: string): string[] {
  const out: string[] = []
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'gi')
  let m: RegExpExecArray | null

  while ((m = re.exec(xml)) !== null) {
    out.push(m[1]!)
  }

  return out
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, '\'')
    .replace(/&amp;/g, '&')
}

export function parseDmarcRuaReport(input: string | Uint8Array): DmarcRuaReport {
  let xml: string

  if (typeof input === 'string') {
    xml = input
  }
  else {
    // Gzip magic header: 0x1F 0x8B
    const isGzip = input.length >= 2 && input[0] === 0x1F && input[1] === 0x8B
    const bytes = isGzip ? gunzipSync(Buffer.from(input)) : Buffer.from(input)
    xml = bytes.toString('utf8')
  }

  const meta = tagText(xml, 'report_metadata')
  const pub = tagText(xml, 'policy_published')
  const beginSec = Number(tagText(meta, 'begin') || '0')
  const endSec = Number(tagText(meta, 'end') || '0')

  const records: DmarcRuaRecord[] = []
  let totalMessages = 0
  let passDkim = 0
  let passSpf = 0
  let aligned = 0

  for (const recXml of allTags(xml, 'record')) {
    const rowXml = tagText(recXml, 'row')
    const policyEval = tagText(rowXml, 'policy_evaluated')
    const identifiers = tagText(recXml, 'identifiers')
    const authResults = tagText(recXml, 'auth_results')
    const dkimAuth = tagText(authResults, 'dkim')
    const spfAuth = tagText(authResults, 'spf')

    const count = Math.max(0, Number(tagText(rowXml, 'count') || '0'))
    const dkim = tagText(policyEval, 'dkim').toLowerCase() || 'fail'
    const spf = tagText(policyEval, 'spf').toLowerCase() || 'fail'

    totalMessages += count
    if (dkim === 'pass') passDkim += count
    if (spf === 'pass') passSpf += count
    if (dkim === 'pass' || spf === 'pass') aligned += count

    records.push({
      sourceIp: tagText(rowXml, 'source_ip'),
      count,
      disposition: tagText(policyEval, 'disposition').toLowerCase() || 'none',
      dkim,
      spf,
      headerFrom: tagText(identifiers, 'header_from'),
      ...(tagText(identifiers, 'envelope_from') ? { envelopeFrom: tagText(identifiers, 'envelope_from') } : {}),
      ...(tagText(dkimAuth, 'domain') ? { dkimDomain: tagText(dkimAuth, 'domain') } : {}),
      ...(tagText(dkimAuth, 'selector') ? { dkimSelector: tagText(dkimAuth, 'selector') } : {}),
      ...(tagText(spfAuth, 'domain') ? { spfDomain: tagText(spfAuth, 'domain') } : {}),
    })
  }

  return {
    orgName: tagText(meta, 'org_name'),
    email: tagText(meta, 'email'),
    reportId: tagText(meta, 'report_id'),
    dateBegin: beginSec > 0 ? new Date(beginSec * 1000).toISOString() : '',
    dateEnd: endSec > 0 ? new Date(endSec * 1000).toISOString() : '',
    domain: tagText(pub, 'domain'),
    policy: {
      adkim: tagText(pub, 'adkim') || 'r',
      aspf: tagText(pub, 'aspf') || 'r',
      p: tagText(pub, 'p') || 'none',
      sp: tagText(pub, 'sp') || tagText(pub, 'p') || 'none',
      pct: Number(tagText(pub, 'pct') || '100'),
    },
    totals: {
      messages: totalMessages,
      passDkim,
      passSpf,
      aligned,
    },
    records,
  }
}
