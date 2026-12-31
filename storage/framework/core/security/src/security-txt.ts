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

function sanitizeFieldValue(raw: string): string {
  return raw.replace(/[\r\n\0]+/g, ' ').trim()
}

export function buildSecurityTxt(config: SecurityTxtConfig): string {
  const lines: string[] = []

  for (const contact of config.contacts) {
    lines.push(`Contact: ${sanitizeFieldValue(contact)}`)
  }

  lines.push(`Expires: ${sanitizeFieldValue(config.expiresIso)}`)
  if (config.encryption) lines.push(`Encryption: ${sanitizeFieldValue(config.encryption)}`)
  if (config.acknowledgments) lines.push(`Acknowledgments: ${sanitizeFieldValue(config.acknowledgments)}`)

  if (config.preferredLanguages && config.preferredLanguages.length > 0) {
    lines.push(`Preferred-Languages: ${config.preferredLanguages.map(l => sanitizeFieldValue(l)).join(', ')}`)
  }

  if (config.canonical) lines.push(`Canonical: ${sanitizeFieldValue(config.canonical)}`)
  if (config.policy) lines.push(`Policy: ${sanitizeFieldValue(config.policy)}`)
  if (config.hiring) lines.push(`Hiring: ${sanitizeFieldValue(config.hiring)}`)
  return `${lines.join('\n')}\n`
}

export function validateSecurityTxt(content: string, nowMs: number = Date.now()): SecurityTxtValidation {
  const errors: string[] = []
  const warnings: string[] = []
  const lines = content.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('#'))

  const contacts: string[] = []
  let expiresRaw: string | null = null
  let expiresCount = 0
  const canonicals: string[] = []

  for (const line of lines) {
    const idx = line.indexOf(':')

    if (idx <= 0) {
      errors.push(`Malformed RFC 9116 line: ${line}`)
      continue
    }

    const field = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (field === 'contact') contacts.push(value)
    else if (field === 'expires') {
      expiresCount += 1
      expiresRaw = value
    }
    else if (field === 'canonical') canonicals.push(value)
  }

  if (expiresCount > 1) {
    errors.push('Duplicate RFC 9116 Expires field is not allowed.')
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

  for (const canonicalRaw of canonicals) {
    if (!/^https:\/\//i.test(canonicalRaw)) {
      errors.push(`Canonical URL must use HTTPS (${canonicalRaw}).`)
    }
  }

  return {
    valid: errors.length === 0,
    daysUntilExpiry,
    errors,
    warnings,
  }
}
