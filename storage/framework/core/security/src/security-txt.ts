export interface SecurityTxtConfig {
  contacts: string[]
  expiresIso: string
  canonical?: string
  policy?: string
  encryption?: string
  acknowledgments?: string
  preferredLanguages?: string[]
  hiring?: string
}

export interface SecurityTxtValidation {
  valid: boolean
  daysUntilExpiry: number | null
  errors: string[]
  warnings: string[]
}

export function buildSecurityTxt(config: SecurityTxtConfig): string {
  const lines: string[] = []
  for (const contact of config.contacts) {
    lines.push(`Contact: ${contact.trim()}`)
  }
  lines.push(`Expires: ${config.expiresIso.trim()}`)
  if (config.encryption) lines.push(`Encryption: ${config.encryption.trim()}`)
  if (config.acknowledgments) lines.push(`Acknowledgments: ${config.acknowledgments.trim()}`)
  if (config.preferredLanguages && config.preferredLanguages.length > 0) {
    lines.push(`Preferred-Languages: ${config.preferredLanguages.map(l => l.trim()).join(', ')}`)
  }
  if (config.canonical) lines.push(`Canonical: ${config.canonical.trim()}`)
  if (config.policy) lines.push(`Policy: ${config.policy.trim()}`)
  if (config.hiring) lines.push(`Hiring: ${config.hiring.trim()}`)
  return `${lines.join('\n')}\n`
}

export function validateSecurityTxt(content: string, nowMs: number = Date.now()): SecurityTxtValidation {
  const errors: string[] = []
  const warnings: string[] = []
  const lines = content.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('#'))

  const contacts: string[] = []
  let expiresRaw: string | null = null
  let canonicalRaw: string | null = null

  for (const line of lines) {
    const idx = line.indexOf(':')
    if (idx <= 0) {
      errors.push(`Malformed RFC 9116 line: ${line}`)
      continue
    }
    const field = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (field === 'contact') contacts.push(value)
    else if (field === 'expires') expiresRaw = value
    else if (field === 'canonical') canonicalRaw = value
  }

  if (contacts.length === 0) {
    errors.push('Missing mandatory RFC 9116 Contact field.')
  }
  else {
    for (const c of contacts) {
      if (!/^(?:https:\/\/|mailto:|tel:)/i.test(c)) {
        errors.push(`Contact URI must use https://, mailto:, or tel: (${c}).`)
      }
    }
  }

  let daysUntilExpiry: number | null = null
  if (!expiresRaw) {
    errors.push('Missing mandatory RFC 9116 Expires field.')
  }
  else {
    const expMs = Date.parse(expiresRaw)
    if (!Number.isFinite(expMs)) {
      errors.push(`Invalid Expires ISO-8601 timestamp: ${expiresRaw}`)
    }
    else {
      daysUntilExpiry = Number(((expMs - nowMs) / 86_400_000).toFixed(1))
      if (daysUntilExpiry <= 0) {
        errors.push(`security.txt is expired (${expiresRaw}).`)
      }
      else if (daysUntilExpiry > 366) {
        warnings.push(`Expires is ${daysUntilExpiry} days away; RFC 9116 §2.5.5 recommends <= 365 days.`)
      }
      else if (daysUntilExpiry <= 30) {
        warnings.push(`security.txt expires in ${daysUntilExpiry} days; schedule renewal.`)
      }
    }
  }

  if (canonicalRaw && !canonicalRaw.startsWith('https://')) {
    errors.push(`Canonical URL must use HTTPS (${canonicalRaw}).`)
  }

  return {
    valid: errors.length === 0,
    daysUntilExpiry,
    errors,
    warnings,
  }
}
