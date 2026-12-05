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

function isDisallowedIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127)
    return true
  if (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64.0.0/10
    return true
  if (a === 169 && b === 254) // Link-local / cloud metadata 169.254.0.0/16
    return true
  if (a === 172 && b >= 16 && b <= 31) // Private 172.16.0.0/12
    return true
  if (a === 192 && b === 168) // Private 192.168.0.0/16
    return true
  if (a >= 224) // Multicast 224.0.0.0/4 & Reserved 240.0.0.0/4
    return true
  return false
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

function isDisallowedHostname(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host)
    return true
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
  ) {
    return true
  }

  const ipv4 = parseIpv4Octets(host)
  if (ipv4)
    return isDisallowedIpv4(ipv4)

  if (host.includes(':')) {
    const groups = parseIpv6Groups(host)
    if (!groups)
      return true
    if (groups.every(g => g === 0)) // ::
      return true
    if (groups.slice(0, 7).every(g => g === 0) && groups[7] === 1) // ::1
      return true
    if ((groups[0]! & 0xFFC0) === 0xFE80) // fe80::/10 link-local
      return true
    if ((groups[0]! & 0xFE00) === 0xFC00) // fc00::/7 ULA
      return true
    if ((groups[0]! & 0xFF00) === 0xFF00) // ff00::/8 multicast
      return true
    if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xFFFF) {
      const mapped: [number, number, number, number] = [
        (groups[6]! >> 8) & 0xFF,
        groups[6]! & 0xFF,
        (groups[7]! >> 8) & 0xFF,
        groups[7]! & 0xFF,
      ]
      return isDisallowedIpv4(mapped)
    }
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
