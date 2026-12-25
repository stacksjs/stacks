/**
 * URL privacy & phishing-link hygiene:
 * - `stripUrlTrackingParams`: strips advertising/email click-tracking query parameters (`utm_*`, `fbclid`, `gclid`, `mc_eid`, etc.).
 * - `inspectLinkSpoof`: detects deceptive links where anchor display text pretends to be a domain different from the actual `href` host.
 */

const TRACKING_QUERY_KEYS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'mkt_tok',
  'yclid',
  'igshid',
  'ref_src',
  'ref_url',
  'vero_id',
  'hsenc',
  'hsmi',
  '_hsenc',
  '_hsmi',
  'trk',
  'trkemail',
  'si',
])

export function stripUrlTrackingParams(rawUrl: string): {
  url: string
  stripped: string[]
} {
  const trimmed = (rawUrl || '').trim()
  if (!trimmed)
    return { url: '', stripped: [] }

  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return { url: trimmed, stripped: [] }

    const stripped: string[] = []

    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase()

      if (lower.startsWith('utm_') || TRACKING_QUERY_KEYS.has(lower)) {
        parsed.searchParams.delete(key)
        stripped.push(key)
      }
    }

    return { url: parsed.toString(), stripped }
  }
  catch {
    return { url: trimmed, stripped: [] }
  }
}

export interface LinkSpoofInspection {
  suspicious: boolean
  displayDomain: string | null
  targetDomain: string | null
  reason?: string
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '').trim()
}

export function inspectLinkSpoof(displayText: string, href: string): LinkSpoofInspection {
  const cleanHref = (href || '').trim()
  let targetDomain: string | null = null

  try {
    const u = new URL(cleanHref)
    if (u.protocol === 'http:' || u.protocol === 'https:')
      targetDomain = normalizeHost(u.hostname)
    else if (u.protocol === 'javascript:' || u.protocol === 'data:')
      return { suspicious: true, displayDomain: null, targetDomain: u.protocol, reason: `Dangerous link scheme (${u.protocol})` }
  }
  catch {
    return { suspicious: false, displayDomain: null, targetDomain: null }
  }

  if (!targetDomain)
    return { suspicious: false, displayDomain: null, targetDomain: null }

  // Check if visible anchor text looks like a URL or domain name
  const textMatch = (displayText || '').trim().match(/(?:https?:\/\/)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)+)(?:[/?#]|$)/i)
  if (!textMatch?.[1])
    return { suspicious: false, displayDomain: null, targetDomain }

  const displayDomain = normalizeHost(textMatch[1])
  // Ignore obvious file names like invoice.pdf
  if (/\.(?:pdf|png|jpg|jpeg|gif|csv|xlsx|docx|zip|txt|ics)$/i.test(displayDomain))
    return { suspicious: false, displayDomain: null, targetDomain }

  const matches = targetDomain === displayDomain
    || targetDomain.endsWith(`.${displayDomain}`)
    || displayDomain.endsWith(`.${targetDomain}`)

  if (!matches) {
    return {
      suspicious: true,
      displayDomain,
      targetDomain,
      reason: `Link text shows "${displayDomain}" but destination is "${targetDomain}"`,
    }
  }

  return { suspicious: false, displayDomain, targetDomain }
}
