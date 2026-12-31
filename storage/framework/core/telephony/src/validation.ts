import { TelephonyError } from './errors.ts'
import type { CallInstructions, CallStatus, NumberSearch } from './types.ts'

export function invalid(message: string): never {
  throw new TelephonyError('validation', message)
}

/**
 * Validate an E.164 phone number.
 * NANP (+1) numbers enforce standard NPA/NXX format; international numbers
 * follow ITU-T E.164 (+[2-9] followed by 6 to 14 digits, max 15 digits total).
 */
export function phone(value: string): string {
  if (typeof value !== 'string')
    invalid('Expected a valid E.164 phone number.')

  if (value.startsWith('+1')) {
    if (!/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(value))
      invalid('Expected a valid North American E.164 phone number.')
    return value
  }

  if (!/^\+[2-9]\d{6,14}$/.test(value))
    invalid('Expected a valid international E.164 phone number.')
  return value
}

export function sid(value: string, prefix: 'AC' | 'CA' | 'PN' | 'MZ' | 'BU' | 'AD'): string {
  if (typeof value !== 'string' || !new RegExp(`^${prefix}[a-f0-9]{32}$`, 'i').test(value))
    invalid('Invalid provider resource identifier.')
  return value
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4)
    return null

  const out: number[] = []

  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part))
      return null

    const n = Number(part)
    if (n < 0 || n > 255)
      return null

    out.push(n)
  }

  return [out[0]!, out[1]!, out[2]!, out[3]!]
}

function isDisallowedIpv4([a, b, c]: [number, number, number, number]): boolean {
  return a === 0 // "this" network
    || a === 10 // RFC 1918
    || (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64.0.0/10
    || a === 127 // Loopback
    || (a === 169 && b === 254) // Link-local / cloud metadata
    || (a === 172 && b >= 16 && b <= 31) // RFC 1918
    || (a === 192 && b === 0 && (c === 0 || c === 2)) // IETF protocol assignments & TEST-NET-1
    || (a === 192 && b === 88 && c === 99) // 6to4 relay anycast
    || (a === 192 && b === 168) // RFC 1918
    || (a === 198 && (b === 18 || b === 19)) // Benchmarking
    || (a === 198 && b === 51 && c === 100) // TEST-NET-2
    || (a === 203 && b === 0 && c === 113) // TEST-NET-3
    || a >= 224 // Multicast & reserved
}

function parseIpv6Groups(raw: string): number[] | null {
  const value = (raw.replace(/^\[|\]$/g, '').split('%')[0] ?? '').toLowerCase()
  const parts = value.split('::')
  if (parts.length > 2)
    return null

  const parseList = (str: string): number[] | null => {
    if (!str)
      return []

    const tokens = str.split(':')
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

  if (parts.length === 1) {
    const groups = parseList(parts[0]!)
    return groups && groups.length === 8 ? groups : null
  }

  const left = parseList(parts[0]!)
  const right = parseList(parts[1]!)
  if (!left || !right)
    return null

  const missing = 8 - (left.length + right.length)
  if (missing < 1)
    return null

  return [...left, ...Array.from<number>({ length: missing }).fill(0), ...right]
}

function embeddedIpv4FromGroups(hi: number, lo: number): [number, number, number, number] {
  return [(hi >> 8) & 0xFF, hi & 0xFF, (lo >> 8) & 0xFF, lo & 0xFF]
}

function isDisallowedHostname(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host)
    return true

  const ipv4 = parseIpv4Octets(host)
  if (ipv4)
    return isDisallowedIpv4(ipv4)

  if (host.includes(':')) {
    const groups = parseIpv6Groups(host)
    if (!groups)
      return true
    if (groups.slice(0, 6).every(g => g === 0))
      return true // ::/96 — ::, ::1, and deprecated IPv4-compatible addresses (e.g. ::127.0.0.1)
    if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xFFFF)
      return isDisallowedIpv4(embeddedIpv4FromGroups(groups[6]!, groups[7]!)) // IPv4-mapped ::ffff:0:0/96
    if (groups.slice(0, 4).every(g => g === 0) && groups[4] === 0xFFFF && groups[5] === 0)
      return true // IPv4-translated ::ffff:0:0:0/96 (SIIT, RFC 2765)
    if (groups[0] === 0x0064 && groups[1] === 0xFF9B && groups[2] === 0x0001)
      return true // Local-use NAT64 64:ff9b:1::/48 (RFC 8215)
    if (groups[0] === 0x0064 && groups[1] === 0xFF9B && groups.slice(2, 6).every(g => g === 0))
      return isDisallowedIpv4(embeddedIpv4FromGroups(groups[6]!, groups[7]!)) // Well-known NAT64 64:ff9b::/96
    if (groups[0] === 0x2002)
      return isDisallowedIpv4(embeddedIpv4FromGroups(groups[1]!, groups[2]!)) // 6to4 2002::/16
    if ((groups[0]! & 0xFFC0) === 0xFE80) // fe80::/10 link-local
      return true
    if ((groups[0]! & 0xFFC0) === 0xFEC0) // fec0::/10 deprecated site-local
      return true
    if ((groups[0]! & 0xFE00) === 0xFC00) // fc00::/7 ULA
      return true
    if ((groups[0]! & 0xFF00) === 0xFF00) // ff00::/8 multicast
      return true
    if (groups[0] === 0x2001 && groups[1] === 0x0DB8) // 2001:db8::/32 documentation
      return true
    if (groups[0] === 0x2001 && groups[1]! < 0x0200) // Teredo 2001::/32 & IETF protocol assignments
      return true
    if (groups[0] === 0x0100) // 0100::/64 discard-only
      return true

    return false
  }

  // Reject single-label hostnames (e.g. "localhost", "metadata", "redis", "internal-svc")
  // and local/internal DNS suffixes.
  if (!host.includes('.'))
    return true

  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.localdomain')
    || host.endsWith('.home.arpa')
    || host.endsWith('.internal')
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
  ) {
    return true
  }

  return false
}

export function secureUrl(value: string, protocol: 'https:' | 'wss:' = 'https:'): string {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\u0000-\u001F\u007F#]/.test(value))
    invalid('Expected a secure public callback URL without credentials or fragment.')

  try {
    const url = new URL(value)
    if (url.protocol !== protocol || url.username || url.password || url.hash)
      invalid('Expected a secure public callback URL without credentials or fragment.')
    if (isDisallowedHostname(url.hostname))
      invalid('Callback URL must target a public host (private, loopback, and metadata addresses are disallowed).')
    return value
  }
  catch (err) {
    if (err instanceof TelephonyError)
      throw err

    return invalid('Expected a secure public callback URL without credentials or fragment.')
  }
}

export function search(input: NumberSearch): number {
  if (input.country !== 'US' && input.country !== 'CA')
    invalid('Only US and Canadian number searches are supported.')
  if (input.areaCode !== undefined && !/^[2-9]\d{2}$/.test(input.areaCode))
    invalid('Invalid area code.')
  const limit = input.limit ?? 20
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    invalid('Search limit must be between 1 and 50.')
  return limit
}

export function instructions(input: CallInstructions): URLSearchParams {
  if (typeof input.twiml === 'string' && input.url === undefined && input.twiml.length > 0 && input.twiml.length <= 4000)
    return new URLSearchParams({ Twiml: input.twiml })
  if (typeof input.url === 'string' && input.twiml === undefined)
    return new URLSearchParams({ Url: secureUrl(input.url), Method: 'POST' })

  return invalid('Supply exactly one callback URL or 1 to 4000 characters of trusted TwiML.')
}

export const callStatuses: readonly CallStatus[] = ['queued', 'ringing', 'in-progress', 'completed', 'busy', 'failed', 'no-answer', 'canceled']
