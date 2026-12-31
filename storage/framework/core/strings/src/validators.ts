/**
 * Native validation utilities
 * Replaces validator package with native TypeScript implementations
 */

import type { HashAlgorithm } from '@stacksjs/types/hashing'

/**
 * Email validation
 */
export function isEmail(email: string): boolean {
  if (email.length === 0 || email.length > 254) return false
  if (/[\s\u0000-\u001F\u007F]/.test(email)) return false

  const at = email.indexOf('@')
  if (at <= 0 || at !== email.lastIndexOf('@')) return false

  const local = email.slice(0, at)
  const domain = email.slice(at + 1)
  if (!local || local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)) return false
  if (!domain || domain.length > 253) return false

  const labels = domain.split('.')
  if (labels.length < 2) return false

  const labelPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
  if (!labels.every(label => labelPattern.test(label))) return false

  const tld = labels[labels.length - 1]!
  return /^[A-Za-z]+$/.test(tld) || /^xn--[A-Za-z0-9-]{2,59}(?<!-)$/i.test(tld)
}

/**
 * Strong password validation
 * Must contain: min 8 chars, uppercase, lowercase, number, symbol
 *
 * A symbol is any character that is not a letter or a number. The list this
 * used to be left out `~`, a backtick, a space and `£`, so `Password1~` was
 * weak; and only A to Z counted as letters, so `É` was not an uppercase one.
 */
export function isStrongPassword(password: string): boolean {
  if (password.length < 8) return false

  const hasUpperCase = /\p{Lu}/u.test(password)
  const hasLowerCase = /\p{Ll}/u.test(password)
  const hasNumber = /\p{N}/u.test(password)
  const hasSymbol = /[^\p{L}\p{N}]/u.test(password)

  return hasUpperCase && hasLowerCase && hasNumber && hasSymbol
}

/**
 * Alphanumeric validation (letters and numbers only)
 */
export function isAlphanumeric(str: string): boolean {
  return /^[a-zA-Z0-9]+$/.test(str)
}

/**
 * URL validation
 */
export function isURL(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Mobile phone validation (international format)
 */
export function isMobilePhone(phoneNumber: string): boolean {
  // Basic international phone number validation
  // Accepts formats like: +1234567890, +12 345 678 900, etc.
  // Minimum 7 digits required
  const phoneRegex = /^\+?[1-9]\d{6,14}$/
  const cleaned = phoneNumber.replace(/[\s()-]/g, '')
  return phoneRegex.test(cleaned)
}

/**
 * Alphabetic characters only
 */
export function isAlpha(str: string): boolean {
  return /^[a-zA-Z]+$/.test(str)
}

/**
 * Postal code validation (supports multiple formats)
 */
export function isPostalCode(zipCode: string): boolean {
  // US ZIP: 12345 or 12345-6789
  const usZip = /^\d{5}(?:-\d{4})?$/
  // UK postcode: SW1A 1AA
  const ukPostcode = /^[A-Z]{1,2}\d{1,2}[A-Z]?\s?\d[A-Z]{2}$/i
  // Canada: K1A 0B1
  const canadaPostcode = /^[A-Z]\d[A-Z]\s?\d[A-Z]\d$/i
  // Generic: any 3-10 alphanumeric
  const generic = /^[a-zA-Z0-9]{3,10}$/

  return usZip.test(zipCode) || ukPostcode.test(zipCode) || canadaPostcode.test(zipCode) || generic.test(zipCode)
}

/**
 * Numeric string validation
 */
export function isNumeric(str: string): boolean {
  return /^\d+$/.test(str)
}

/**
 * Hex color validation
 */
export function isHexColor(color: string): boolean {
  return /^#(?:[A-Fa-f0-9]{6}|[A-Fa-f0-9]{3})$/.test(color)
}

/**
 * Hexadecimal validation
 */
export function isHexadecimal(hex: string): boolean {
  return /^[A-Fa-f0-9]+$/.test(hex)
}

/**
 * Base64 validation
 */
export function isBase64(base64: string): boolean {
  try {
    return btoa(atob(base64)) === base64
  } catch {
    return false
  }
}

/**
 * UUID validation: versions 1 to 8 (RFC 9562), and the nil and max UUIDs.
 *
 * Versions 6 to 8 used to fail, and v7 is what `Bun.randomUUIDv7()` gives the
 * commerce stores' rows.
 */
export function isUUID(uuid: string): boolean {
  const uuidRegex = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|0{8}-0{4}-0{4}-0{4}-0{12}|f{8}-f{4}-f{4}-f{4}-f{12})$/i
  return uuidRegex.test(uuid)
}

/**
 * JSON validation
 */
export function isJSON(json: string): boolean {
  try {
    JSON.parse(json)
    return true
  } catch {
    return false
  }
}

/**
 * Credit card validation (Luhn algorithm)
 */
export function isCreditCard(creditCard: string): boolean {
  const cleaned = creditCard.replace(/[\s-]/g, '')

  if (!/^\d{13,19}$/.test(cleaned)) return false

  // Luhn algorithm
  let sum = 0
  let isEven = false

  for (let i = cleaned.length - 1; i >= 0; i--) {
    let digit = parseInt(cleaned.charAt(i), 10)

    if (isEven) {
      digit *= 2
      if (digit > 9) digit -= 9
    }

    sum += digit
    isEven = !isEven
  }

  return sum % 10 === 0
}

/**
 * ISBN validation (ISBN-10 and ISBN-13)
 */
export function isISBN(isbn: string): boolean {
  const cleaned = isbn.replace(/[\s-]/g, '')

  // ISBN-10
  if (cleaned.length === 10) {
    let sum = 0

    for (let i = 0; i < 9; i++) {
      const digit = parseInt(cleaned.charAt(i), 10)
      if (isNaN(digit)) return false

      sum += digit * (10 - i)
    }

    const checkChar = cleaned.charAt(9).toUpperCase()
    const checkDigit = checkChar === 'X' ? 10 : parseInt(checkChar, 10)
    if (isNaN(checkDigit) && checkChar !== 'X') return false

    sum += checkDigit
    return sum % 11 === 0
  }

  // ISBN-13
  if (cleaned.length === 13) {
    let sum = 0

    for (let i = 0; i < 12; i++) {
      const digit = parseInt(cleaned.charAt(i), 10)
      if (isNaN(digit)) return false

      sum += digit * (i % 2 === 0 ? 1 : 3)
    }

    const checkDigit = parseInt(cleaned.charAt(12), 10)
    if (isNaN(checkDigit)) return false

    return (10 - (sum % 10)) % 10 === checkDigit
  }

  return false
}

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]\\d|\\d)'
const IPV4_REGEX = new RegExp(`^${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}$`)
const IPV6_REGEX = new RegExp(
  `^(?:(?:[0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,5}(?::[0-9a-fA-F]{1,4}){1,2}|(?:[0-9a-fA-F]{1,4}:){1,4}(?::[0-9a-fA-F]{1,4}){1,3}|(?:[0-9a-fA-F]{1,4}:){1,3}(?::[0-9a-fA-F]{1,4}){1,4}|(?:[0-9a-fA-F]{1,4}:){1,2}(?::[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:(?:(?::[0-9a-fA-F]{1,4}){1,6})|:(?:(?::[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(?::[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(?:ffff(?::0{1,4}){0,1}:){0,1}(?:${IPV4_OCTET}\\.){3,3}${IPV4_OCTET}|(?:[0-9a-fA-F]{1,4}:){1,4}:(?:${IPV4_OCTET}\\.){3,3}${IPV4_OCTET})$`,
)
const MAC_ADDRESS_REGEX = /^(?:[0-9A-Fa-f]{2}[:-]){5}(?:[0-9A-Fa-f]{2})$/
const CURRENCY_REGEX = /^(?:-[$£€¥]?|[$£€¥]-?)?(?:(?:\d{1,3}(?:,\d{3})+)|\d+)(?:\.\d{2})?$/
const DATA_URI_TOKEN = '[a-z0-9!#$&^_.+-]+'
const DATA_URI_MEDIA_TYPE_REGEX = new RegExp(`^${DATA_URI_TOKEN}/${DATA_URI_TOKEN}$`, 'i')
const DATA_URI_ATTR_REGEX = new RegExp(`^${DATA_URI_TOKEN}=[^;,]*$`, 'i')
const MIME_TYPE_REGEX = /^[a-z]+\/[a-z0-9\-+.]+$/i
const FQDN_REGEX = /^(?=.{1,253}$)(?:(?!-)[A-Za-z0-9-]{1,63}(?<!-)\.)+(?:[A-Za-z]{2,}|xn--[A-Za-z0-9-]{2,59}(?<!-))$/i
const SHARED_TEXT_ENCODER = new TextEncoder()

/**
 * IP address validation (IPv4 and IPv6)
 */
export function isIP(ip: string): boolean {
  if (IPV4_REGEX.test(ip)) return true

  return IPV6_REGEX.test(ip)
}

/**
 * IP range validation (CIDR notation)
 */
export function isIPRange(ip: string): boolean {
  const parts = ip.split('/')
  if (parts.length !== 2) return false

  const [address, cidr] = parts
  if (address === undefined || cidr === undefined) return false
  // Digits only: `parseInt` read the prefix of `24abc`, `24.5` and ` 8`, and
  // took `-0` for 0.
  if (!/^\d{1,3}$/.test(cidr)) return false

  const cidrNum = Number(cidr)

  if (!isIP(address)) return false

  // IPv4: 0-32, IPv6: 0-128
  if (address.includes(':')) {
    return cidrNum >= 0 && cidrNum <= 128
  } else {
    return cidrNum >= 0 && cidrNum <= 32
  }
}

/**
 * MAC address validation
 */
export function isMACAddress(macAddress: string): boolean {
  return MAC_ADDRESS_REGEX.test(macAddress)
}

/**
 * A coordinate: a plain decimal number, surrounding spaces aside, within
 * `limit` of zero.
 *
 * `parseFloat` reads as far as it can and drops the rest, so `45abc`,
 * `12.3.4`, `45 degrees` and `0x10` (as 0) all passed for numbers.
 */
function isCoordinate(value: string, limit: number): boolean {
  const text = value.trim()
  return /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text) && Math.abs(Number(text)) <= limit
}

/**
 * Latitude/Longitude validation
 */
export function isLatLong(latlong: string): boolean {
  const parts = latlong.split(',')
  if (parts.length !== 2) return false

  return isCoordinate(parts[0] ?? '', 90) && isCoordinate(parts[1] ?? '', 180)
}

/**
 * Currency validation
 */
export function isCurrency(currency: string): boolean {
  return CURRENCY_REGEX.test(currency.trim())
}

/**
 * Data URI validation (RFC 2397): `data:[<mediatype>][;base64],<data>`.
 *
 * Both the media type and `;base64` are optional. Only base64 URIs and a bare
 * `data:,` used to pass, so `data:text/plain,hello` failed; and nothing was
 * checked past the first base64 character. The characters allowed in the data
 * are validator.js's, which this replaced.
 */
export function isDataURI(dataURI: string): boolean {
  const match = /^data:([^,]*),(.*)$/is.exec(dataURI)
  if (!match) return false

  const params = (match[1] ?? '').split(';')
  const base64 = params.length > 1 && params[params.length - 1]!.toLowerCase() === 'base64'
  if (base64) params.pop()

  const [mediaType = '', ...attributes] = params
  if (mediaType !== '' && !DATA_URI_MEDIA_TYPE_REGEX.test(mediaType)) return false
  if (!attributes.every(attribute => DATA_URI_ATTR_REGEX.test(attribute))) return false

  const data = match[2] ?? ''
  return base64
    ? /^[a-z0-9+/]*={0,2}$/i.test(data)
    : /^[\w!$&'()*+,;=\-.~:@/?%\s]*$/.test(data)
}

/**
 * MIME type validation
 */
export function isMimeType(mimeType: string): boolean {
  return MIME_TYPE_REGEX.test(mimeType)
}

/**
 * JWT validation
 */
export function isJWT(jwt: string): boolean {
  const parts = jwt.split('.')
  if (parts.length !== 3) return false
  if (parts.some(part => !part || !/^[A-Za-z0-9_-]+$/.test(part))) return false

  try {
    const header: unknown = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'))
    const payload: unknown = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'))
    return typeof header === 'object' && header !== null && !Array.isArray(header)
      && typeof payload === 'object' && payload !== null && !Array.isArray(payload)
  } catch {
    return false
  }
}

/**
 * ASCII validation
 */
export function isAscii(ascii: string): boolean {
  return /^[\x00-\x7F]*$/.test(ascii)
}

/**
 * Base32 validation (RFC 4648 length and padding rules)
 */
export function isBase32(base32: string): boolean {
  if (!base32 || base32.length % 8 !== 0) return false

  return /^(?:[A-Z2-7]{8})*(?:[A-Z2-7]{2}={6}|[A-Z2-7]{4}={4}|[A-Z2-7]{5}={3}|[A-Z2-7]{7}=|[A-Z2-7]{8})$/.test(base32.toUpperCase())
}

/**
 * Byte length validation
 */
export function isByteLength(str: string, options?: { min?: number, max?: number }): boolean {
  const min = options?.min ?? 0
  const max = options?.max ?? Infinity
  const byteLength = SHARED_TEXT_ENCODER.encode(str).length
  return byteLength >= min && byteLength <= max
}

/**
 * FQDN validation (Fully Qualified Domain Name)
 */
export function isFQDN(fqdn: string): boolean {
  return FQDN_REGEX.test(fqdn)
}

/**
 * Full width character validation
 */
export function isFullWidth(fullWidth: string): boolean {
  return /^[\uFF00-\uFFEF]+$/.test(fullWidth)
}

/**
 * Half width character validation
 */
export function isHalfWidth(halfWidth: string): boolean {
  return /^[\u0020-\u007E\uFF61-\uFF9F]+$/.test(halfWidth)
}

/**
 * Hash validation for various algorithms
 */
export function isHash(hash: string, algorithm: HashAlgorithm): boolean {
  // `Partial`: this covers the five algorithms whose hex length is checked, and
  // `HashAlgorithm` names about a dozen - crc32, md4, ripemd128 and the rest.
  // The `if (!expectedLength) return false` below is what handles the gaps, and
  // an `as any` on the literal is what let the table claim to be complete.
  const hashLengths: Partial<Record<HashAlgorithm, number>> = {
    'md5': 32,
    'sha1': 40,
    'sha256': 64,
    'sha384': 96,
    'sha512': 128,
  }

  const expectedLength = hashLengths[algorithm]
  if (!expectedLength) return false

  return hash.length === expectedLength && /^[a-f0-9]+$/i.test(hash)
}

/**
 * HSL color validation: `hsl(120, 100%, 50%)`.
 *
 * A lint autofix once turned `hsl\(\s*(\d+)` into `hsl\(?:\s*(?:\d+)`, reading
 * the escaped paren as a group: the paren became optional and a colon became
 * required, so every real colour failed and `hsl:120, 100%, 50%)` passed.
 */
export function isHSL(hsl: string): boolean {
  const match = /^hsl\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)%\s*,\s*(\d+(?:\.\d+)?)%\s*\)$/i.exec(hsl)
  if (!match) return false

  const hue = Number(match[1])
  const saturation = Number(match[2])
  const lightness = Number(match[3])
  return hue >= 0 && hue <= 360 && saturation >= 0 && saturation <= 100 && lightness >= 0 && lightness <= 100
}

/**
 * IBAN validation
 */
export function isIBAN(iban: string): boolean {
  const cleaned = iban.replace(/\s/g, '').toUpperCase()
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(cleaned)) return false
  if (cleaned.length < 15 || cleaned.length > 34) return false

  // Move first 4 chars to end
  const rearranged = cleaned.slice(4) + cleaned.slice(0, 4)

  // Convert letters to numbers (A=10, B=11, etc.)
  const digits = rearranged.split('').map(char => {
    const code = char.charCodeAt(0)
    return code >= 65 && code <= 90 ? (code - 55).toString() : char
  }).join('')

  // Mod 97 check
  let remainder = digits.slice(0, 2)

  for (let i = 2; i < digits.length; i += 7) {
    remainder = (parseInt(remainder + digits.slice(i, i + 7), 10) % 97).toString()
  }

  return parseInt(remainder, 10) === 1
}

/**
 * Identity card validation
 */
export function isIdentityCard(identityCard: string): boolean {
  // Generic validation for common ID card formats
  const cleaned = identityCard.replace(/[\s-]/g, '')
  return /^[A-Z0-9]{5,20}$/i.test(cleaned)
}

/**
 * ISIN validation
 */
export function isISIN(isin: string): boolean {
  if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(isin)) return false

  // Convert to digits
  const digits = isin.split('').map(char => {
    const code = char.charCodeAt(0)
    return code >= 65 && code <= 90 ? (code - 55).toString() : char
  }).join('')

  // Luhn algorithm. The check digit is not doubled, the one before it is: this
  // started at `true`, which rejected every real ISIN (Apple's US0378331005)
  // and took US0378331004.
  let sum = 0
  let isEven = false

  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = parseInt(digits.charAt(i), 10)

    if (isEven) {
      digit *= 2
      if (digit > 9) digit -= 9
    }

    sum += digit
    isEven = !isEven
  }

  return sum % 10 === 0
}

/**
 * ISO 8601 date validation
 */
export function isISO8601(iso8601: string): boolean {
  // Any number of fraction digits: ISO 8601 sets no limit, and Postgres and
  // Python give microseconds (`.123456`), which used to fail.
  const iso8601Regex = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/
  if (!iso8601Regex.test(iso8601)) return false

  // `new Date()` rolls a day past the end of its month into the next one, so
  // it took 2026-02-30 for 2 March: the day is checked against its month.
  const [year, month, day] = iso8601.slice(0, 10).split('-').map(Number) as [number, number, number]
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return false

  try {
    const date = new Date(iso8601)
    return !isNaN(date.getTime())
  } catch {
    return false
  }
}

/**
 * ISRC validation
 */
export function isISRC(isrc: string): boolean {
  return /^[A-Z]{2}[A-Z0-9]{3}\d{2}\d{5}$/.test(isrc.replace(/-/g, ''))
}

/**
 * ISSN validation
 */
export function isISSN(issn: string): boolean {
  const cleaned = issn.replace(/[\s-]/g, '')
  if (!/^\d{7}[\dX]$/.test(cleaned)) return false

  let sum = 0

  for (let i = 0; i < 7; i++) {
    sum += parseInt(cleaned.charAt(i), 10) * (8 - i)
  }

  const checkChar = cleaned.charAt(7)
  const checkDigit = checkChar === 'X' ? 10 : parseInt(checkChar, 10)
  sum += checkDigit

  return sum % 11 === 0
}

/**
 * ISO 3166-1 alpha-2 country code validation
 */
export function isISO31661Alpha2(iso31661Alpha2: string): boolean {
  return /^[A-Z]{2}$/.test(iso31661Alpha2)
}

/**
 * ISO 3166-1 alpha-3 country code validation
 */
export function isISO31661Alpha3(iso31661Alpha3: string): boolean {
  return /^[A-Z]{3}$/.test(iso31661Alpha3)
}

/**
 * Username validation
 */
export function validateUsername(username: string): boolean {
  return isAlphanumeric(username)
}

/**
 * Latitude validation
 */
export function isLatitude(latitude: string): boolean {
  return isCoordinate(latitude, 90)
}

/**
 * Longitude validation
 */
export function isLongitude(longitude: string): boolean {
  return isCoordinate(longitude, 180)
}

/** The days in a month of the proleptic Gregorian calendar. */
function daysInMonth(year: number, month: number): number {
  if (month === 2)
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28

  return [4, 6, 9, 11].includes(month) ? 30 : 31
}
