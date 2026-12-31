/**
 * Deterministic Format-Preserving PII Masker for Logs, Support Consoles & CSV Exports.
 *
 * Masks email local parts, IBAN account numbers, phone numbers, and vehicle
 * license plates while keeping enough non-identifying structure for debugging.
 */

export function maskEmailAddress(email: string): string {
  const clean = email.trim()
  const at = clean.indexOf('@')
  if (at <= 0)
    return '***'

  const local = clean.slice(0, at)
  const domain = clean.slice(at + 1)
  const visible = local.length <= 2 ? local[0] ?? '*' : `${local[0]}***${local[local.length - 1]}`
  return `${visible}@${domain}`
}

export function maskIban(iban: string): string {
  const compact = iban.replace(/\s+/g, '').toUpperCase()
  if (compact.length < 8)
    return '****'

  return `${compact.slice(0, 4)}****${compact.slice(-4)}`
}

export function maskPhoneNumber(phone: string): string {
  const digits = phone.replace(/[^\d+]/g, '')
  if (digits.length < 6)
    return '***'

  return `${digits.slice(0, 3)}****${digits.slice(-2)}`
}

export function maskLicensePlate(plate: string): string {
  const clean = plate.trim().toUpperCase()
  if (clean.length < 3)
    return '***'
  // The region part when the plate has one (`M-AB 1234` keeps `M`). A plate
  // with no separator split into one part, the whole plate, so `ABC1234` came
  // back as `ABC1234-***` with nothing masked.
  const parts = clean.split(/[\s-]+/).filter(Boolean)
  const prefix = parts.length > 1 ? parts[0]! : clean.slice(0, 2)
  return `${prefix}-***`
}

export function maskPiiInText(text: string): string {
  return text
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, m => maskEmailAddress(m))
    .replace(/\b[A-Z]{2}\d{2}[A-Z0-9]{10,28}\b/gi, m => maskIban(m))
    .replace(/(?:\+\d{1,3}[\s-]?)?\(?\d{3,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,5}\b/g, m => maskPhoneNumber(m))
}
